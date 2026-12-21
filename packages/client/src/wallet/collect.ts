import {
    ArkAddress,
    type ExtendedVirtualCoin,
    getArkPsbtFields,
    type Identity,
    MultisigTapscript,
    OperatorKeyTweak,
    Transaction,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import type { HeldWire } from "@arkade-taxi/protocol";
import type { TaxiClient } from "../client";
import { ClientErrorCode, TaxiError } from "../errors";
import { fundingInputsFromVtxos } from "../funding";
import {
    deriveJointInputs,
    deriveJointOutputs,
    sealCustodyGraph,
    signCustodyGraph,
} from "../joint/index";
import { assetId as sdkAssetId } from "../lockup";

const refuse = (detail: string): never => {
    throw new TaxiError(ClientErrorCode.CollectRefused, `taxi: not collecting: ${detail}`);
};

// Raised before the Taxi commits the signed release, or once it proves the release cannot land.
// Not `database_busy`: the Taxi can raise it after the commit too.
const NOT_LANDING = new Set([
    "invalid_custody_request",
    "custody_not_found",
    "custody_swept",
    "custody_released",
    "custody_release_in_progress",
    "custody_release_stale",
    "custody_graph_mismatch",
    "custody_owner_unsigned",
    "custody_release_input_conflict",
    "custody_release_unavailable",
    "not_ready",
    "runtime_unsafe",
    "shutting_down",
]);

/**
 * Sending the signed release failed. `mayHaveSubmitted` is false only when nothing this call did
 * can still land, which says nothing of an earlier call: the entry's state decides the coin.
 */
export class CollectSent extends Error {
    readonly mayHaveSubmitted: boolean;

    constructor(readonly reason: unknown) {
        super(reason instanceof Error ? reason.message : String(reason), { cause: reason });
        this.name = "CollectSent";
        this.mayHaveSubmitted = !(reason instanceof TaxiError && NOT_LANDING.has(reason.code));
    }
}

export const heldAssetId = (entry: HeldWire): string | undefined => {
    try {
        return (
            entry.asset &&
            sdkAssetId({
                txid: hex.decode(entry.asset.assetId.txid),
                groupIndex: entry.asset.assetId.groupIndex,
            })
        );
    } catch {
        return undefined;
    }
};

/** Free to its owner: no sats fare, and any asset fare is zero. */
export const isFreeHeld = (held: HeldWire): boolean =>
    held.fareSats === "0" && (held.asset?.fareUnits ?? "0") === "0";

/**
 * The smallest coin that can carry `held` out: at the receiver's address for a
 * receiver row, on a leaf naming `senderKey` for a sender row. A coin with
 * operator key tweaks, such as an Executor renewal coin, qualifies the same way:
 * the release carries its tweaks on the owner input.
 */
export const heldCoin = <C extends ExtendedVirtualCoin>(
    held: HeldWire,
    coins: readonly C[],
    senderKey: string,
): C | undefined => {
    const script =
        held.owner === "receiver" && held.receiverAddress
            ? hex.encode(ArkAddress.decode(held.receiverAddress).pkScript)
            : undefined;
    return coins
        .filter((coin) => {
            if (BigInt(coin.value) < BigInt(held.neededSats)) return false;
            let input, keys;
            try {
                [input] = fundingInputsFromVtxos([coin]);
                keys = MultisigTapscript.decode(input!.spendLeaf).params.pubkeys.map(hex.encode);
            } catch {
                return false;
            }
            // The Taxi takes no leaf but the owner and the Arkade Service alone.
            if (keys.length !== 2) return false;
            return script
                ? coin.script === script
                : held.owner === "sender" &&
                      held.ownerKey === senderKey &&
                      keys.includes(senderKey);
        })
        .reduce<C | undefined>(
            (smallest, coin) => (smallest && smallest.value <= coin.value ? smallest : coin),
            undefined,
        );
};

/**
 * Pays out funds a Taxi holds for this wallet in one transaction that also
 * spends `coin`; returns its txid. The owner signs only after checking that
 * the payout returns the coin's own sats and units, plus what `held` says is
 * owed net of its fare, to the coin's own script.
 */
export async function collectHeld(args: {
    client: Pick<TaxiClient, "prepareCollect" | "completeCollect">;
    held: HeldWire;
    coin: ExtendedVirtualCoin;
    identity: Identity;
    beforeSubmit?: (txid: string) => void;
}): Promise<string> {
    const { client, held, coin, identity } = args;
    if (!held.collectable) refuse(`transfer ${held.transferId} is not collectable`);
    const [input] = fundingInputsFromVtxos([coin]);
    const graph = await client.prepareCollect(held.transferId, input!);
    const sealed = sealCustodyGraph(graph);
    if (graph.transferId !== held.transferId || sealed.graphId !== graph.graphId)
        refuse("the graph is not the release it names");
    const inputs = deriveJointInputs(sealed);
    const last = inputs.length - 1;
    if (inputs.findIndex(({ txid, vout }) => txid === coin.txid && vout === coin.vout) !== last)
        refuse("the coin is not the last input");
    // Without its tweaks arkd will not co-sign; any other set is not a release the Taxi builds.
    const ark = Transaction.fromPSBT(base64.decode(sealed.arkTx));
    for (let i = 0; i < ark.inputsLength; i++) {
        const tweaks = (() => {
            try {
                return getArkPsbtFields(ark, i, OperatorKeyTweak).flat().map(hex.encode).join();
            } catch {
                return refuse(`input ${i} carries a malformed operator key tweak`);
            }
        })();
        if (tweaks !== (i === last ? (input!.operatorKeyTweaks ?? []).map(hex.encode).join() : ""))
            refuse(`input ${i} does not carry exactly its coin's operator key tweaks`);
    }
    const payout = deriveJointOutputs(sealed).find(({ vout }) => vout === 1);
    if (!payout || hex.encode(payout.script) !== coin.script)
        refuse("vout 1 does not pay the coin's own script");
    const sats = BigInt(coin.value) + BigInt(held.owedSats) - BigInt(held.fareSats);
    if (payout!.sats < sats || payout!.sats.toString() !== graph.payoutSats)
        refuse(`vout 1 pays ${payout!.sats} sats, owed ${sats}`);
    const units = new Map<string, bigint>();
    const owe = (id: string, amount: bigint) => units.set(id, (units.get(id) ?? 0n) + amount);
    for (const { assetId, amount } of coin.assets ?? []) owe(assetId, BigInt(amount));
    if (held.asset)
        owe(
            sdkAssetId({
                txid: hex.decode(held.asset.assetId.txid),
                groupIndex: held.asset.assetId.groupIndex,
            }),
            BigInt(held.asset.owedUnits) - BigInt(held.asset.fareUnits),
        );
    for (const [id, owed] of units) {
        const paid = payout!.assets
            .filter(({ assetId }) => assetId === id)
            .reduce((sum, { units }) => sum + units, 0n);
        if (paid < owed) refuse(`vout 1 carries ${paid} of ${owed} units of ${id}`);
    }
    const signed = await signCustodyGraph({
        owner: "owner",
        expected: sealed,
        bindings: [{ inputIndex: last, identity }],
    });
    args.beforeSubmit?.(ark.id);
    try {
        const { txid } = await client.completeCollect(held.transferId, graph.graphId, signed);
        if (txid !== ark.id) refuse("the receipt does not name the signed release");
        return txid;
    } catch (error) {
        throw new CollectSent(error);
    }
}
