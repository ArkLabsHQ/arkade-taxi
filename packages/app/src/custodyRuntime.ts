import {
    scriptFromTapLeafScript,
    type ArkProvider,
    type CSVMultisigTapscript,
    type ExtendedVirtualCoin,
    type Identity,
    type IndexerProvider,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { observeSubmission, prepareCustodySubmission, signCustodyGraph } from "@arkade-taxi/client";
import type { Outpoint } from "@arkade-taxi/core";
import type { CustodyRecord } from "@arkade-taxi/db";
import { selectOperatorFunding } from "./arkade/inventory";
import { admissionOnlyBlockers } from "./arkade/operatorWallet";
import type { RuntimeSafety } from "./arkade/types";
import type { RuntimeConfig } from "./config";
import {
    buildCustodyReleaseGraph,
    CustodyReleaseError,
    type CustodyCoin,
    type CustodyReleasePlan,
    type CustodyReleaserDeps,
} from "./custody";
import { ServiceError } from "./errors";
import { swapAssetId } from "./proceeds";

export interface CustodyRuntimeDeps {
    config: Pick<
        RuntimeConfig,
        | "reconcileIntervalMs"
        | "minExpiryHeadroomBlocks"
        | "minExpiryHeadroomSeconds"
        | "vtxoRenewalThresholdSeconds"
        | "operatorSignerKey"
        | "serverPubkey"
        | "dust"
    >;
    safety(): RuntimeSafety;
    nowMs(): number;
    inventory: {
        getSpendableVtxos(): Promise<ExtendedVirtualCoin[]>;
        getLockedVtxoOutpoints(): Promise<Outpoint[]>;
    };
    /** The database reservations every other flow's selection excludes. */
    reserved(): readonly Outpoint[];
    identity(): Identity;
    getServerUnroll(): CSVMultisigTapscript.Type;
    providerLimits(): Promise<{ vtxoMaxAmount: bigint }>;
    arkProvider: Pick<ArkProvider, "submitTx">;
    indexer: Pick<IndexerProvider, "getVtxos">;
}

const key = (o: Outpoint) => `${o.txid}:${o.vout}`;

const custodyCoin = (coin: ExtendedVirtualCoin): CustodyCoin => ({
    txid: coin.txid,
    vout: coin.vout,
    value: BigInt(coin.value),
    tapTree: coin.tapTree,
    spendLeaf: scriptFromTapLeafScript(coin.forfeitTapLeafScript),
    assets: coin.assets ?? [],
});

/** The releaser's runtime half: the Taxi's coins, keys and arkd. */
export function custodyRuntime(
    deps: CustodyRuntimeDeps,
): Pick<
    CustodyReleaserDeps,
    "selectFunding" | "build" | "recheck" | "sign" | "submit" | "observe"
> {
    const { config } = deps;
    const select = async (row: CustodyRecord, plan: CustodyReleasePlan, only?: Set<string>) => {
        let spendable: ExtendedVirtualCoin[];
        let locks: Outpoint[];
        try {
            [spendable, locks] = await Promise.all([
                deps.inventory.getSpendableVtxos(),
                deps.inventory.getLockedVtxoOutpoints(),
            ]);
        } catch (cause) {
            throw new ServiceError(
                "runtime_unsafe",
                503,
                "wallet inventory or intent locks unavailable",
                { cause },
            );
        }
        const safety = deps.safety();
        return selectOperatorFunding({
            // A tweaked operator key needs a PSBT field the release graph does not carry.
            spendable: spendable.filter(
                (coin) => !coin.operatorKeyTweaks?.length && (!only || only.has(key(coin))),
            ),
            reserved: [...deps.reserved(), ...locks],
            requiredSats: plan.fundingSats,
            // D2: a payout the Taxi owes waits for nothing that only gates new business.
            safety: {
                ...safety,
                blockers: safety.blockers.filter((code) => !admissionOnlyBlockers.has(code)),
            },
            nowMs: deps.nowMs(),
            maxSnapshotAgeMs: config.reconcileIntervalMs,
            minExpiryHeadroomBlocks: config.minExpiryHeadroomBlocks,
            minExpiryHeadroomSeconds: config.minExpiryHeadroomSeconds,
            renewalThresholdSeconds: config.vtxoRenewalThresholdSeconds,
            // Spec 5.4: the reserve protects lending, and paying what is owed is not lending.
            // No dustSats: fundingSats already carries the change floor.
            minReserveSats: 0n,
            ...(plan.netUnits > 0n && row.assetId
                ? { asset: { assetId: swapAssetId(row.assetId), units: plan.netUnits } }
                : {}),
        }).inputs.map(custodyCoin);
    };

    return {
        selectFunding: ({ row, plan }) => select(row, plan),

        // Selection is deterministic, so the same coins come back only if every one is still usable.
        async recheck({ row, plan, inputs }) {
            const wanted = new Set(inputs.map(key));
            const again = await select(row, plan, wanted).catch((cause: unknown) => {
                if ((cause as { code?: unknown }).code === "operator_inventory_insufficient")
                    return [];
                throw cause;
            });
            if (again.length !== wanted.size || again.some((coin) => !wanted.has(key(coin))))
                throw new CustodyReleaseError(
                    "custody_release_stale",
                    "a Taxi coin in this graph can no longer be spent; request a new graph",
                );
        },

        build: async ({ row, plan, taxiCoins, ownerCoin, signerKey }) =>
            buildCustodyReleaseGraph({
                plan,
                assetId: row.assetId && swapAssetId(row.assetId),
                taxiCoins,
                ownerCoin,
                taxiSignerKey: config.operatorSignerKey,
                ownerSignerKey: signerKey,
                serverKey: config.serverPubkey,
                unroll: deps.getServerUnroll(),
                dust: config.dust,
                vtxoMaxAmount: (await deps.providerLimits()).vtxoMaxAmount,
            }),

        async sign({ trusted, signed, signerKey }) {
            const identity = deps.identity();
            const partial = await signCustodyGraph({
                owner: "taxi",
                expected: trusted,
                partial: signed,
                bindings: trusted.inputOwners.flatMap((owner, inputIndex) =>
                    owner === "taxi" ? [{ inputIndex, identity }] : [],
                ),
            });
            const prepared = prepareCustodySubmission({
                expected: trusted,
                partial,
                ownerKeys: {
                    taxi: [hex.encode(config.operatorSignerKey)],
                    owner: [hex.encode(signerKey)],
                },
            });
            return { ...trusted, arkTx: prepared.arkTx, checkpoints: [...prepared.checkpointTxs] };
        },

        async submit(graph) {
            await deps.arkProvider.submitTx(graph.arkTx, [...graph.checkpoints]);
        },

        observe: (release) => observeSubmission(deps.indexer, release),
    };
}
