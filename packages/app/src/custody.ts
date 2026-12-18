import {
    asset,
    buildOffchainTx,
    decodeTapscript,
    Extension,
    MultisigTapscript,
    Transaction,
    VtxoScript,
    verifyTapscriptSignatures,
    type ArkTxInput,
    type CSVMultisigTapscript,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToNumberBE } from "@noble/curves/utils.js";
import { assessSolvency, type CustodySolvency, type Outpoint } from "@arkade-taxi/core";
import {
    sealCustodyGraph,
    type JointGraph,
    deriveJointInputs,
    JointGraphDerivationError,
} from "@arkade-taxi/client";
import {
    CustodyError,
    CustodyReleaseInputConflictError,
    CustodySweptError,
    type CustodyRecord,
} from "@arkade-taxi/db";
import type { CustodyLiabilities, CustodyRepository } from "@arkade-taxi/db";
import { base64, hex } from "@scure/base";
import { randomUUID } from "node:crypto";
import { assertOwnerServerLeaf } from "./arkade/lockupBuilder";
import { withinVtxoMaxAmount } from "./arkade/providers";
import { holdings, swapAssetId } from "./proceeds";

const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset;

export type CustodyReleaseCode =
    | "custody_change_below_dust"
    | "custody_fare_exceeds_owed"
    | "custody_graph_mismatch"
    | "custody_owner_coin_invalid"
    | "custody_owner_unsigned"
    | "custody_release_stale"
    | "custody_release_unconfirmed";

export class CustodyReleaseError extends Error {
    constructor(
        readonly code: CustodyReleaseCode,
        detail: string,
    ) {
        super(`${code}: ${detail}`);
        this.name = "CustodyReleaseError";
    }
}

/**
 * Too few spendable coins to fund the release right now. Retryable, and
 * deliberately raised before the row is claimed: a liquidity dip must not
 * consume a liability the Taxi still owes.
 */
export class CustodyAwaitingLiquidityError extends Error {
    readonly code = "custody_release_awaiting_liquidity";

    constructor(
        readonly advanceId: string,
        readonly requiredSats: bigint,
    ) {
        super(`custody_release_awaiting_liquidity: ${advanceId} needs ${requiredSats} sats`);
        this.name = "CustodyAwaitingLiquidityError";
    }
}

export interface CustodyReleasePlan {
    /** What the Taxi's own inputs must cover: the net owed plus a dust change
     * floor, so a change output always exists to host any asset remainder. */
    fundingSats: bigint;
    /** Net sats the owner receives beside their own input; negative when they pay a sats fare from it. */
    netSats: bigint;
    /** Units the owner receives. */
    netUnits: bigint;
    /** Units the Taxi keeps as the covenant's committed fare. */
    assetFare: bigint;
    ownerScript: Uint8Array;
    /** The owner's output, given what their own coin brings. */
    ownerAmount: bigint;
    /** Sats the owner's coin must bring for `ownerAmount` to clear the floor. */
    neededSats: bigint;
}

const SIGHASH_DEFAULT = 0;

/**
 * The solvency view for one pass. `lendableSats` and `coins` must come from the
 * same runtime snapshot: two readers disagreeing about "now" is the bug this
 * single call exists to prevent.
 */
export function custodySolvencyView(args: {
    liabilities: CustodyLiabilities;
    coins: readonly VirtualCoin[];
    lendableSats: bigint;
    receivableSats: bigint;
}): CustodySolvency {
    const held = new Map(holdings(args.coins).map((h) => [h.assetId, BigInt(h.amount)]));
    return assessSolvency({
        owed: { owedSats: args.liabilities.owedSats, assets: args.liabilities.assets },
        lendableSats: args.lendableSats,
        heldUnits: args.liabilities.assets.map(({ assetId }) => ({
            assetId,
            units: held.get(swapAssetId(assetId)) ?? 0n,
        })),
        receivableSats: args.receivableSats,
    });
}

/**
 * Spec 5.3 under commingled custody: the Taxi funds from its own inventory, so
 * what the row fixes is the amount, not a coin. The loan was already repaid by
 * the reclaim, and the fare is the one the covenant committed to — read off the
 * row, never re-quoted.
 */
/** What a row pays its owner, whatever coin they bring. */
export function custodyTerms(row: CustodyRecord, limits: { dust: bigint; vtxoMinAmount: bigint }) {
    const satsFare = row.fare?.currency === "sats" ? row.fare.units : 0n;
    const assetFare = row.fare?.currency === "asset" ? row.fare.units : 0n;
    const netSats = row.owedSats - satsFare;
    const netUnits = (row.assetUnits ?? 0n) - assetFare;
    const floor = limits.vtxoMinAmount > limits.dust ? limits.vtxoMinAmount : limits.dust;
    return {
        satsFare,
        assetFare,
        netSats,
        netUnits,
        floor,
        neededSats: floor > netSats ? floor - netSats : 0n,
        // A receiver-paid sats fare on an asset row is paid from the owner's own coin (spec 4).
        payable: netUnits >= 0n && (netUnits > 0n || netSats > 0n),
    };
}

export function planCustodyRelease(args: {
    row: CustodyRecord;
    ownerCoinSats: bigint;
    ownerScript: Uint8Array;
    dust: bigint;
    vtxoMinAmount: bigint;
}): CustodyReleasePlan {
    const { row, ownerCoinSats, ownerScript, dust, vtxoMinAmount } = args;
    const { assetFare, netSats, netUnits, floor, neededSats, payable } = custodyTerms(row, {
        dust,
        vtxoMinAmount,
    });
    if (!payable)
        throw new CustodyReleaseError(
            "custody_fare_exceeds_owed",
            `fare leaves ${netSats} sats and ${netUnits} units owed`,
        );
    const ownerAmount = ownerCoinSats + netSats;
    if (ownerAmount < floor)
        throw new CustodyReleaseError(
            "custody_change_below_dust",
            `owner output ${ownerAmount} is below ${floor}; bring ${neededSats} sats`,
        );
    return {
        // Funding the net plus dust guarantees a change output, which hosts the
        // asset remainder and keeps the selection's own change floor satisfiable.
        fundingSats: (netSats > 0n ? netSats : 0n) + dust,
        netSats,
        netUnits,
        assetFare,
        ownerScript,
        ownerAmount,
        neededSats,
    };
}

const decode = (psbt: string, label: string): Transaction => {
    try {
        return Transaction.fromPSBT(base64.decode(psbt));
    } catch {
        throw new CustodyReleaseError("custody_graph_mismatch", `${label} is not a parsable PSBT`);
    }
};

const unsignedBytes = (tx: Transaction): Uint8Array => {
    const stripped = tx.clone();
    for (let i = 0; i < stripped.inputsLength; i++)
        stripped.updateInput(i, { tapScriptSig: undefined });
    return stripped.toPSBT();
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
    a.length === b.length && a.every((byte, i) => byte === b[i]);

const unitsOf = (coin: CustodyCoin): Map<string, bigint> => {
    const units = new Map<string, bigint>();
    for (const { assetId, amount } of coin.assets)
        units.set(assetId, (units.get(assetId) ?? 0n) + amount);
    return units;
};

/**
 * Spec 5.3's release: the Taxi's coins first and the owner's coin last, the
 * Taxi's change at vout 0 and the owner's payout at vout 1 (D6). Every unit
 * goes back to whoever brought it, except the row's `netUnits`, which the owner
 * receives (D5, D7).
 */
export function buildCustodyReleaseGraph(args: {
    plan: CustodyReleasePlan;
    assetId: string | undefined;
    taxiCoins: readonly CustodyCoin[];
    ownerCoin: CustodyCoin;
    taxiSignerKey: Uint8Array;
    ownerSignerKey: Uint8Array;
    serverKey: Uint8Array;
    unroll: CSVMultisigTapscript.Type;
    dust: bigint;
    vtxoMaxAmount: bigint;
}): JointGraph {
    const { plan, taxiCoins, ownerCoin } = args;
    const invalid = (detail: string): never => {
        throw new Error(`custody release graph: ${detail}`);
    };
    if (!taxiCoins.length) invalid("no Taxi coin funds it");
    const change = taxiCoins.reduce((sum, coin) => sum + coin.value, 0n) - plan.netSats;
    if (change < args.dust) invalid(`the Taxi's change ${change} is below dust`);
    for (const amount of [change, plan.ownerAmount])
        if (!withinVtxoMaxAmount(amount, args.vtxoMaxAmount))
            invalid(`output ${amount} exceeds vtxoMaxAmount ${args.vtxoMaxAmount}`);
    const held = [...taxiCoins, ownerCoin].map(unitsOf);
    const toOwner = unitsOf(ownerCoin);
    if (plan.netUnits > 0n) {
        const id = args.assetId ?? invalid("units are owed without an asset id");
        toOwner.set(id, (toOwner.get(id) ?? 0n) + plan.netUnits);
    }
    const totals = new Map<string, bigint>();
    for (const units of held)
        for (const [id, amount] of units) totals.set(id, (totals.get(id) ?? 0n) + amount);
    for (const id of toOwner.keys()) if (!totals.has(id)) invalid(`no input carries ${id}`);
    const groups = [...totals]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, total]) => {
            const owner = toOwner.get(id) ?? 0n;
            const taxi = total - owner;
            if (taxi < 0n) invalid(`the Taxi's coins carry too few units of ${id}`);
            return AssetGroup.create(
                AssetId.fromString(id),
                null,
                held.flatMap((units, vin) =>
                    units.has(id) ? [AssetInput.create(vin, units.get(id)!)] : [],
                ),
                [
                    ...(taxi ? [AssetOutput.create(0, taxi)] : []),
                    ...(owner ? [AssetOutput.create(1, owner)] : []),
                ],
                [],
            );
        });
    const outputs = [
        { amount: change, script: VtxoScript.decode(taxiCoins[0]!.tapTree).pkScript },
        { amount: plan.ownerAmount, script: plan.ownerScript },
    ];
    if (sameBytes(outputs[0]!.script, outputs[1]!.script))
        invalid("the owner's script is the Taxi's");
    if (groups.length) outputs.push(Extension.create([Packet.create(groups)]).txOut());
    const input = (coin: CustodyCoin, signer: Uint8Array): ArkTxInput => {
        assertOwnerServerLeaf(coin.spendLeaf, signer, args.serverKey);
        return {
            txid: coin.txid,
            vout: coin.vout,
            value: Number(coin.value),
            tapTree: coin.tapTree,
            tapLeafScript: VtxoScript.decode(coin.tapTree).findLeaf(hex.encode(coin.spendLeaf)),
        };
    };
    const { arkTx, checkpoints } = buildOffchainTx(
        [
            ...taxiCoins.map((coin) => input(coin, args.taxiSignerKey)),
            {
                ...input(ownerCoin, args.ownerSignerKey),
                ...(ownerCoin.operatorKeyTweaks?.length
                    ? { operatorKeyTweaks: [...ownerCoin.operatorKeyTweaks] }
                    : {}),
            },
        ],
        outputs,
        args.unroll,
    );
    return sealCustodyGraph({
        arkTx: base64.encode(arkTx.toPSBT()),
        checkpoints: checkpoints.map((checkpoint) => base64.encode(checkpoint.toPSBT())),
    });
}

/** arkd's `ComputeArkadeScriptPublicKey`, from the Arkade Script hash a coin declares. */
const tweakedKey = (key: Uint8Array, hash: Uint8Array): Uint8Array =>
    schnorr.utils.pointToBytes(
        schnorr.utils
            .lift_x(bytesToNumberBE(key))
            .add(secp256k1.Point.BASE.multiply(bytesToNumberBE(hash) % secp256k1.Point.CURVE().n)),
    );

// `TapscriptType` is a declared enum the SDK ships no value for.
const FORFEIT_LEAVES: ReadonlySet<string> = new Set([
    "multisig",
    "cltv-multisig",
    "condition-multisig",
]);

/**
 * The key that signs for the row's owner, and the script their payout returns to.
 * A receiver row names the receiver's address key, so the coin must sit at that
 * address; a sender row names the sender's signing identity, so the coin's leaf
 * must name it. Either way the payout goes to the coin's own script (spec 3.1).
 * Each collaborative leaf must name the Arkade Service, at most once plain and
 * at most once under a declared tweak (arkd's `Validate`), and every tweak must
 * be used, so a missing or wrong tweak is refused before anything commits.
 */
export function entitleCustodyOwner(args: {
    row: Pick<CustodyRecord, "owner" | "ownerKey">;
    coin: Pick<CustodyCoin, "tapTree" | "spendLeaf" | "operatorKeyTweaks">;
    serverKey: Uint8Array;
}): { signerKey: Uint8Array; ownerScript: Uint8Array } {
    const { row, coin, serverKey } = args;
    const invalid = (detail: string): never => {
        throw new CustodyReleaseError("custody_owner_coin_invalid", detail);
    };
    const leaf = (() => {
        try {
            const tree = VtxoScript.decode(coin.tapTree);
            tree.findLeaf(hex.encode(coin.spendLeaf));
            return { tree, keys: MultisigTapscript.decode(coin.spendLeaf).params.pubkeys };
        } catch {
            return invalid("the spend leaf is not a collaborative leaf of the coin's tree");
        }
    })();
    const others = leaf.keys.filter((key) => !sameBytes(key, serverKey));
    if (leaf.keys.length !== 2 || others.length !== 1)
        invalid("the spend leaf must require exactly its owner and the Arkade Service");
    const signerKey = others[0]!;
    const entitled =
        row.owner === "receiver"
            ? sameBytes(leaf.tree.pkScript, new Uint8Array([0x51, 0x20, ...row.ownerKey]))
            : sameBytes(signerKey, row.ownerKey);
    if (!entitled) invalid(`the coin does not belong to this row's ${row.owner}`);
    const tweaks = coin.operatorKeyTweaks ?? [];
    const tweaked = (() => {
        try {
            return tweaks.map((hash) => tweakedKey(serverKey, hash));
        } catch {
            return invalid("an operator key tweak is not a valid scalar");
        }
    })();
    const used = new Set<number>();
    for (const script of leaf.tree.scripts) {
        const tapscript = (() => {
            try {
                return decodeTapscript(script);
            } catch {
                return invalid("a leaf of the coin's tree is not one arkd can read");
            }
        })();
        if (!FORFEIT_LEAVES.has(tapscript.type)) continue;
        let plain = 0;
        let named = 0;
        for (const key of tapscript.params.pubkeys as Uint8Array[]) {
            const at = tweaked.findIndex((candidate) => sameBytes(candidate, key));
            if (sameBytes(key, serverKey)) plain++;
            else if (at >= 0) {
                named++;
                used.add(at);
            }
        }
        if (plain > 1 || named > 1 || plain + named === 0)
            invalid("a collaborative leaf names the Arkade Service twice, or not at all");
    }
    if (used.size !== tweaks.length)
        invalid("the coin declares an operator key tweak no leaf of its tree uses");
    return { signerKey, ownerScript: leaf.tree.pkScript };
}

const sigKeys = (tx: Transaction, index: number): string[] =>
    (tx.getInput(index).tapScriptSig ?? []).map(([meta]) => hex.encode(meta.pubKey).toLowerCase());

/**
 * Spec 5.2: the owner has to sign their own input regardless, so that signature
 * is the proof of key possession and there is no challenge protocol to build.
 * The owner's input is the last one; every input before it is the Taxi's and
 * must carry no client signature. `signerKey` comes from `entitleCustodyOwner`.
 */
export function assertCustodyReleaseAuthorised(args: {
    signed: JointGraph;
    trusted: JointGraph;
    signerKey: Uint8Array;
}): void {
    const { signed, trusted } = args;
    const owner = hex.encode(args.signerKey).toLowerCase();
    const mismatch = (detail: string): never => {
        throw new CustodyReleaseError("custody_graph_mismatch", detail);
    };
    const ownerIndex = trusted.inputOwners.length - 1;
    if (ownerIndex < 1) mismatch("the release graph must have a Taxi input and an owner input");
    if (
        signed.inputOwners.length !== trusted.inputOwners.length ||
        signed.checkpoints.length !== trusted.checkpoints.length ||
        signed.inputOwners.some((o, i) => o !== trusted.inputOwners[i])
    )
        mismatch("signed graph shape differs from the graph the Taxi built");
    try {
        const inputs = deriveJointInputs(trusted);
        const claimed = deriveJointInputs(signed);
        if (claimed.some((o, i) => o.txid !== inputs[i]!.txid || o.vout !== inputs[i]!.vout))
            mismatch("signed graph spends different coins");
    } catch (cause) {
        if (cause instanceof JointGraphDerivationError) mismatch(cause.message);
        throw cause;
    }
    const signedArk = decode(signed.arkTx, "signed arkTx");
    if (!sameBytes(unsignedBytes(signedArk), unsignedBytes(decode(trusted.arkTx, "trusted arkTx"))))
        mismatch("signed arkTx differs from the graph the Taxi built");
    signed.checkpoints.forEach((checkpoint, index) => {
        if (
            !sameBytes(
                unsignedBytes(decode(checkpoint, `signed checkpoint ${index}`)),
                unsignedBytes(decode(trusted.checkpoints[index]!, `trusted checkpoint ${index}`)),
            )
        )
            mismatch(`signed checkpoint ${index} differs from the graph the Taxi built`);
    });

    for (let i = 0; i < ownerIndex; i++)
        if (sigKeys(signedArk, i).length)
            mismatch(`signed graph carries a signature on the Taxi's input ${i}`);
    const signedCheckpoint = decode(signed.checkpoints[ownerIndex]!, "signed owner checkpoint");
    for (const [tx, index, what] of [
        [signedArk, ownerIndex, `arkTx input ${ownerIndex}`],
        [signedCheckpoint, 0, `checkpoint ${ownerIndex}`],
    ] as const) {
        const keys = sigKeys(tx, index);
        if (!keys.length || keys.some((key) => key !== owner))
            throw new CustodyReleaseError(
                "custody_owner_unsigned",
                `${what} carries no signature from the entitled owner`,
            );
        try {
            verifyTapscriptSignatures(tx, index, [owner], [], [SIGHASH_DEFAULT]);
        } catch {
            throw new CustodyReleaseError(
                "custody_owner_unsigned",
                `${what} carries an invalid owner signature`,
            );
        }
    }
}

export interface CustodyPrepared {
    plan: CustodyReleasePlan;
    trusted: JointGraph;
    inputs: readonly Outpoint[];
    signerKey: Uint8Array;
}

/** A coin as a release spends it: the ledger's value and units, and the leaf it spends under. */
export interface CustodyCoin {
    txid: string;
    vout: number;
    value: bigint;
    tapTree: Uint8Array;
    spendLeaf: Uint8Array;
    assets: readonly { assetId: string; amount: bigint }[];
    /** Arkade Script hashes spending the coin reveals; only an owner coin carries any. */
    operatorKeyTweaks?: readonly Uint8Array[];
}

/** What the ledger says about a submitted release (`observeSubmission`). */
export type CustodyOutcome = "finalized" | "absent" | "pending" | "conflict";

/** Spec 5.3: the Taxi's change at vout 0, the owner's payout at vout 1. */
export const CUSTODY_OWNER_VOUT = 1;

interface CustodySubmitDeps {
    /** One-shot `submitTx`: every checkpoint carries its owner's signature, so arkd accepts and
     * finalizes in one step and `pending` is projection lag. The ledger decides the outcome. */
    submit(graph: JointGraph): Promise<void>;
    observe(release: {
        txid: string;
        vout: number;
        inputs: readonly Outpoint[];
    }): Promise<CustodyOutcome>;
    now(): number;
    workerId: string;
    leaseSeconds: number;
}

export interface CustodyReleaserDeps extends CustodySubmitDeps {
    custody: Pick<CustodyRepository, "get" | "beginRelease" | "recordReleased" | "abandonRelease">;
    dust: bigint;
    vtxoMinAmount: bigint;
    serverKey: Uint8Array;
    /** Selects Taxi coins for the plan (D8). Only `operator_inventory_insufficient` reads as
     * awaiting liquidity (D10); any other failure is the caller's to see. */
    selectFunding(request: {
        row: CustodyRecord;
        plan: CustodyReleasePlan;
    }): Promise<readonly CustodyCoin[]>;
    /** Builds the Taxi's own trusted graph from the coins just selected. */
    build(args: {
        row: CustodyRecord;
        plan: CustodyReleasePlan;
        taxiCoins: readonly CustodyCoin[];
        ownerCoin: CustodyCoin;
        signerKey: Uint8Array;
    }): Promise<JointGraph>;
    /** Throws when a selected Taxi coin can no longer be spent (D9). Runs after signing;
     * `beginRelease` fences database reservations again in its own transaction. */
    recheck(request: {
        row: CustodyRecord;
        plan: CustodyReleasePlan;
        inputs: readonly Outpoint[];
    }): Promise<void>;
    /** Adds the Taxi's signatures and checks every input is signed by its owner. */
    sign(args: {
        trusted: JointGraph;
        signed: JointGraph;
        signerKey: Uint8Array;
    }): Promise<JointGraph>;
    maxPrepared?: number;
    preparedTtlSeconds?: number;
}

export interface CustodyReleaser {
    /** Writes nothing: an abandoned request parks no coin and no row. */
    prepare(request: { advanceId: string; ownerCoin: CustodyCoin }): Promise<CustodyPrepared>;
    /** Only the owner's signatures come from the caller; the graph and signer are the Taxi's own. */
    complete(request: {
        advanceId: string;
        graphId: string;
        signed: JointGraph;
    }): Promise<{ txid: string }>;
    /** Rows whose release is waiting on liquidity, and since when. */
    waiting(): { advanceId: string; since: number }[];
}

const MAX_PREPARED = 1_024;
const PREPARED_TTL_SECONDS = 600;

const releaseInputs = (graph: JointGraph): Outpoint[] =>
    deriveJointInputs(graph).map(({ txid, vout }) => ({ txid, vout }));

/**
 * The payout path. `prepare` builds the graph and keeps it in memory, keyed by
 * row and graphId: the owner coin is public, so a key without the graphId would
 * let anyone replace the owner's graph. `complete` verifies the owner's signature
 * against that graph and commits the row, its coins and the fully signed bytes in
 * one transaction before it submits, so a crash leaves bytes the reconciler can
 * resubmit unchanged.
 */
export function createCustodyReleaser(deps: CustodyReleaserDeps): CustodyReleaser {
    const waitingSince = new Map<string, number>();
    const prepared = new Map<
        string,
        {
            advanceId: string;
            trusted: JointGraph;
            signerKey: Uint8Array;
            plan: CustodyReleasePlan;
            inputs: readonly Outpoint[];
            until: number;
        }
    >();
    const ttl = deps.preparedTtlSeconds ?? PREPARED_TTL_SECONDS;
    const cap = deps.maxPrepared ?? MAX_PREPARED;
    const fund = async (
        row: CustodyRecord,
        plan: CustodyReleasePlan,
    ): Promise<readonly CustodyCoin[]> => {
        try {
            const coins = await deps.selectFunding({ row, plan });
            waitingSince.delete(row.advanceId);
            return coins;
        } catch (cause) {
            if ((cause as { code?: unknown }).code !== "operator_inventory_insufficient")
                throw cause;
            if (!waitingSince.has(row.advanceId)) waitingSince.set(row.advanceId, deps.now());
            throw new CustodyAwaitingLiquidityError(row.advanceId, plan.fundingSats);
        }
    };
    const active = (advanceId: string): CustodyRecord => {
        const row = deps.custody.get(advanceId);
        if (!row) throw new CustodyError("custody_not_found", advanceId);
        if (row.sweptAt !== undefined)
            throw new CustodySweptError(advanceId, row.sweptActor!, row.sweptAt);
        if (row.state === "released") throw new CustodyError("custody_released", advanceId);
        return row;
    };
    const hold = (graphId: string, entry: Parameters<typeof prepared.set>[1]): void => {
        const now = deps.now();
        for (const [id, held] of prepared) if (held.until <= now) prepared.delete(id);
        prepared.delete(graphId);
        while (prepared.size >= cap) prepared.delete(prepared.keys().next().value!);
        prepared.set(graphId, entry);
    };

    return {
        async prepare({ advanceId, ownerCoin }) {
            const row = active(advanceId);
            if (row.state !== "held")
                throw new CustodyError("custody_release_in_progress", advanceId);
            const { signerKey, ownerScript } = entitleCustodyOwner({
                row,
                coin: ownerCoin,
                serverKey: deps.serverKey,
            });
            const plan = planCustodyRelease({
                row,
                ownerCoinSats: ownerCoin.value,
                ownerScript,
                dust: deps.dust,
                vtxoMinAmount: deps.vtxoMinAmount,
            });
            const taxiCoins = await fund(row, plan);
            const inputs = taxiCoins.map(({ txid, vout }) => ({ txid, vout }));
            const trusted = await deps.build({ row, plan, taxiCoins, ownerCoin, signerKey });
            hold(`${advanceId}:${trusted.graphId}`, {
                advanceId,
                trusted,
                signerKey,
                plan,
                inputs,
                until: deps.now() + ttl,
            });
            return { plan, trusted, inputs, signerKey };
        },

        async complete({ advanceId, graphId, signed }) {
            const held = prepared.get(`${advanceId}:${graphId}`);
            const stale = () =>
                new CustodyReleaseError(
                    "custody_release_stale",
                    `no live release graph ${graphId} for ${advanceId}; request a new one`,
                );
            if (!held || held.until <= deps.now()) throw stale();
            const row = active(advanceId);
            const { trusted, signerKey, plan, inputs } = held;
            assertCustodyReleaseAuthorised({ signed, trusted, signerKey });
            const full = await deps.sign({ trusted, signed, signerKey });
            const txid = decode(full.arkTx, "signed arkTx").id;
            await deps.recheck({ row, plan, inputs });
            const now = deps.now();
            // Signing and the re-check take time: nothing commits past the graph's TTL.
            if (held.until <= now) throw stale();
            const token = randomUUID();
            deps.custody.beginRelease(
                advanceId,
                deps.workerId,
                token,
                now + deps.leaseSeconds,
                { inputs, txid, graph: JSON.stringify(full) },
                now,
            );
            prepared.delete(`${advanceId}:${graphId}`);
            const outcome = await submitAndObserve(deps, full, txid);
            if (outcome === "finalized") {
                if (!deps.custody.recordReleased(advanceId, deps.workerId, token, txid, deps.now()))
                    throw new CustodyReleaseError(
                        "custody_release_unconfirmed",
                        `release ${txid} landed but the lease was lost before it was recorded`,
                    );
                return { txid };
            }
            if (outcome === "conflict" && (await neverLands(deps, full, txid))) {
                deps.custody.abandonRelease(advanceId, deps.workerId, token, deps.now());
                throw new CustodyReleaseInputConflictError();
            }
            throw new CustodyReleaseError(
                "custody_release_unconfirmed",
                `release ${txid} is ${outcome ?? "unobserved"}; the Taxi finishes it`,
            );
        },

        waiting: () =>
            [...waitingSince]
                .map(([advanceId, since]) => ({ advanceId, since }))
                .sort((a, b) => a.since - b.since || (a.advanceId < b.advanceId ? -1 : 1)),
    };
}

/** Submits, then reads the outcome back from the ledger; `undefined` when it cannot be read. */
async function submitAndObserve(
    deps: CustodySubmitDeps,
    graph: JointGraph,
    txid: string,
): Promise<CustodyOutcome | undefined> {
    try {
        await deps.submit(graph);
    } catch {
        // No error decides anything; the ledger does.
    }
    try {
        return await deps.observe({
            txid,
            vout: CUSTODY_OWNER_VOUT,
            inputs: releaseInputs(graph),
        });
    } catch {
        return undefined;
    }
}

/**
 * A `conflict` alone does not free the row: only an input still unspent proves
 * the graph can never land, since an Ark tx spends all of its inputs or none.
 */
async function neverLands(
    deps: CustodySubmitDeps,
    graph: JointGraph,
    txid: string,
): Promise<boolean> {
    try {
        for (const input of releaseInputs(graph))
            if (
                (await deps.observe({ txid, vout: CUSTODY_OWNER_VOUT, inputs: [input] })) ===
                "absent"
            )
                return true;
    } catch {
        // An unreadable ledger proves nothing.
    }
    return false;
}

export interface CustodyReconciler {
    tick(): Promise<void>;
}

/**
 * Finishes releases a crash or a lost lease left `releasing`, from the stored
 * bytes alone. It never abandons a release the ledger has not shown can no
 * longer land: abandoning on `absent` would let a late submit and a second
 * collect pay twice. `onUnresolved` hears of a `pending` or an unproven
 * `conflict`, which only the ledger can end.
 */
export function createCustodyReconciler(
    deps: CustodySubmitDeps & {
        custody: Pick<
            CustodyRepository,
            | "lapsedReleases"
            | "renewReleaseLease"
            | "releaseGraph"
            | "recordReleased"
            | "abandonRelease"
        >;
        onUnresolved?(advanceId: string, txid: string, outcome: CustodyOutcome): void;
    },
): CustodyReconciler {
    let pending: Promise<void> | undefined;
    const reconcile = async (row: CustodyRecord): Promise<void> => {
        const token = randomUUID();
        const now = deps.now();
        if (
            !deps.custody.renewReleaseLease(
                row.advanceId,
                deps.workerId,
                token,
                now + deps.leaseSeconds,
                now,
            )
        )
            return;
        const stored = deps.custody.releaseGraph(row.advanceId);
        const txid = row.releaseExpectedTxid;
        if (stored === undefined || txid === undefined) return;
        const graph = JSON.parse(stored) as JointGraph;
        let outcome: CustodyOutcome;
        try {
            outcome = await deps.observe({
                txid,
                vout: CUSTODY_OWNER_VOUT,
                inputs: releaseInputs(graph),
            });
        } catch {
            return;
        }
        if (outcome === "absent") outcome = (await submitAndObserve(deps, graph, txid)) ?? "absent";
        if (outcome === "finalized")
            deps.custody.recordReleased(row.advanceId, deps.workerId, token, txid, deps.now());
        else if (outcome === "conflict" && (await neverLands(deps, graph, txid)))
            deps.custody.abandonRelease(row.advanceId, deps.workerId, token, deps.now());
        else if (outcome !== "absent") deps.onUnresolved?.(row.advanceId, txid, outcome);
    };
    return {
        tick() {
            pending ??= (async () => {
                for (const row of deps.custody.lapsedReleases(deps.now())) {
                    try {
                        await reconcile(row);
                    } catch {
                        continue;
                    }
                }
            })().finally(() => {
                pending = undefined;
            });
            return pending;
        },
    };
}
