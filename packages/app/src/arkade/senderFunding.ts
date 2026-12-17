import { VtxoScript, canSpendOffchain, type IndexerProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { senderExpiryFloorSeconds, type ExpiryDeadline } from "@arkade-taxi/core";
import type { FundingInputValue } from "@arkade-taxi/protocol";
import type { RuntimeConfig } from "../config";
import type { RuntimeSafety } from "./types";
import { normalizeExpiry } from "./providers";
import { inputAssets, toArkInput } from "./lockupBuilder";
import { sanitizeOperationalError, ServiceError } from "../errors";

/** The least life a coin the Taxi does not own may have. A height expiry keeps the
 * inventory headroom: the keeper never renews one, so nothing would shorten the wait. */
export const senderExpiryFloor = (
    config: Pick<
        RuntimeConfig,
        "minExpiryHeadroomBlocks" | "senderMinExpirySeconds" | "renewalCriticalSeconds"
    >,
    kind: ExpiryDeadline["kind"],
): bigint =>
    kind === "height"
        ? config.minExpiryHeadroomBlocks
        : senderExpiryFloorSeconds(config.senderMinExpirySeconds, {
              criticalSeconds: config.renewalCriticalSeconds,
          });

export async function verifySenderFunding(
    inputs: FundingInputValue[],
    owner: Uint8Array,
    server: Uint8Array,
    indexer: Pick<IndexerProvider, "getVtxos">,
    safety: RuntimeSafety,
    config: RuntimeConfig,
): Promise<void> {
    let response;
    try {
        response = await indexer.getVtxos({
            outpoints: inputs.map(({ txid, vout }) => ({ txid, vout })),
        });
    } catch (cause) {
        throw new ServiceError("runtime_unsafe", 503, "sender funding verification unavailable", {
            cause,
        });
    }
    try {
        if (response.vtxos.length !== inputs.length)
            throw new Error("sender funding missing or duplicated");
        for (const [index, input] of inputs.entries()) {
            const reason = (text: string) => new Error(`input ${index} ${text}`);
            toArkInput(input, owner, server);
            const matches = response.vtxos.filter(
                (coin) => coin.txid === input.txid && coin.vout === input.vout,
            );
            if (matches.length !== 1) throw reason("outpoint missing or duplicated");
            const coin = matches[0];
            const expiry = normalizeExpiry(coin);
            const clock = expiry.kind === "height" ? safety.chainHeight : safety.chainTime;
            const headroom = senderExpiryFloor(config, expiry.kind);
            if (!Number.isSafeInteger(coin.value) || BigInt(coin.value) !== input.value)
                throw reason("value differs from the indexer");
            if (coin.script !== hex.encode(VtxoScript.decode(input.tapTree).pkScript))
                throw reason("script differs from the indexer");
            if (expiry.kind !== input.expiry.kind || expiry.value !== input.expiry.value)
                throw reason("expiry differs from the indexer");
            if (clock === null) throw new Error("chain clock unavailable");
            if (expiry.value - clock < headroom)
                throw reason(
                    `expires within the ${headroom}-${expiry.kind === "height" ? "block" : "second"} headroom`,
                );
            if (
                !canSpendOffchain(coin, {
                    height: Number(safety.chainHeight),
                    timestamp: new Date(Number(safety.chainTime) * 1000),
                })
            )
                throw reason("is spent, swept or expired");
            const actual = new Map((coin.assets ?? []).map((a) => [a.assetId, a.amount]));
            const claimed = inputAssets(input);
            if (
                actual.size !== (coin.assets ?? []).length ||
                actual.size !== claimed.size ||
                [...actual].some(([id, amount]) => amount !== claimed.get(id))
            )
                throw reason("assets differ from the indexer");
        }
    } catch (cause) {
        throw new ServiceError(
            "invalid_request",
            400,
            `sender funding could not be verified: ${sanitizeOperationalError(cause)}`,
            { cause },
        );
    }
}
