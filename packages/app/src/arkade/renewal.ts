import { arkade, isVtxoSpent, type IndexerProvider, type VirtualCoin } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { DustCovenantScript, dustCovenantArgs, dustCovenantProgram } from "@arkade-taxi/covenant";
import { covenantParamsOf, renewalDue, type Advance, type RenewalWindows } from "@arkade-taxi/core";
import type { RuntimeConfig } from "../config";
import type { ObservedCovenant } from "../watcher";

const FEE_REFUSAL = /charges (\d+) sats, which a covenant renewal cannot pay/;

/** The SDK's renewal: arkd's signer runs `renew` on the proof, so no key of ours signs. */
export async function renewCovenant(
    client: arkade.Arkade,
    covenant: DustCovenantScript,
    coin: VirtualCoin,
    opts: { signal?: AbortSignal } = {},
): Promise<{ commitmentTxid: string; intentId: string }> {
    const outpoint = `${coin.txid}:${coin.vout}`;
    if (coin.script !== hex.encode(covenant.pkScript))
        throw new Error(`coin ${outpoint} is not locked by its covenant`);
    const contract = client.contract(
        dustCovenantProgram(),
        dustCovenantArgs(covenant.options.params),
    );
    if (hex.encode(contract.pkScript) !== coin.script)
        throw new Error(`the SDK derives another covenant than ${outpoint}'s`);
    try {
        return await arkade.renewProgramContractOutputs(client, [{ contract, coin }], opts);
    } catch (cause) {
        const fee = cause instanceof Error ? FEE_REFUSAL.exec(cause.message) : null;
        if (!fee) throw cause;
        throw new Error(
            `arkd charges ${fee[1]} sats per renewal and a covenant renewal cannot pay a fee: set arkd's intent fees to zero, or covenants expire unrenewed`,
            { cause },
        );
    }
}

/** The sweeper's renewal hook: on its own, or behind an Executor until its handover. */
export function covenantKeeper(deps: {
    client(): Promise<arkade.Arkade>;
    indexer: Pick<IndexerProvider, "getVtxos">;
    config: Pick<RuntimeConfig, "serverPubkey" | "vtxoMinAmount" | "recoveryBroadcastSeconds">;
    /** `renewalWindows`: while an Executor renews, due only once its handover has passed. */
    windows: Pick<RenewalWindows, "dueSeconds">;
    now(): number;
    signal: AbortSignal;
    onRenewed(advanceId: string, commitmentTxid: string): void;
}): (advance: Advance, seen: ObservedCovenant | undefined) => Promise<void> | undefined {
    const { config } = deps;
    const window = {
        beforeExpirySeconds: deps.windows.dueSeconds,
        guardSeconds: config.recoveryBroadcastSeconds,
    };
    return (advance, seen) => {
        const outpoint = advance.outpoint;
        const now = BigInt(deps.now());
        if (!outpoint || !renewalDue(advance, seen, now, window)) return undefined;
        return (async () => {
            const { vtxos } = await deps.indexer.getVtxos({ outpoints: [outpoint] });
            const coin = vtxos.find((v) => v.txid === outpoint.txid && v.vout === outpoint.vout);
            // A spent coin is the watcher's to classify, a renewal it has yet to adopt included.
            if (!coin || isVtxoSpent(coin)) return;
            const covenant = new DustCovenantScript({
                serverKey: config.serverPubkey,
                vtxoMinAmount: config.vtxoMinAmount,
                params: covenantParamsOf(advance),
            });
            // As long as the guard allows, within Node's 2^31-1 ms timer: an abandoned intent
            // cannot be withdrawn, and arkd convicts the script of one whose cosigner has gone.
            const bound = AbortSignal.timeout(
                Math.min(Number(window.guardSeconds) * 1000, 2 ** 31 - 1),
            );
            const { commitmentTxid } = await renewCovenant(await deps.client(), covenant, coin, {
                signal: AbortSignal.any([deps.signal, bound]),
            });
            deps.onRenewed(advance.id, commitmentTxid);
        })();
    };
}
