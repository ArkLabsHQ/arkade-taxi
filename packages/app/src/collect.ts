import { canSpendOffchain, VtxoScript, type IndexerProvider } from "@arkade-os/sdk";
import { sealCustodyGraph, type JointGraph } from "@arkade-taxi/client";
import { CustodyError, CustodyReleaseInputConflictError, CustodySweptError } from "@arkade-taxi/db";
import {
    operatorKeyTweaksFromWire,
    type CollectCompletedResponse,
    type CollectGraphResponse,
} from "@arkade-taxi/protocol";
import { hex } from "@scure/base";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { normalizeExpiry } from "./arkade/providers";
import { senderExpiryFloor } from "./arkade/senderFunding";
import type { RuntimeSafety } from "./arkade/types";
import {
    CustodyAwaitingLiquidityError,
    CustodyReleaseError,
    type CustodyCoin,
    type CustodyReleaser,
} from "./custody";
import { ServiceError } from "./errors";

export interface CollectDeps {
    releaser: Pick<CustodyReleaser, "prepare" | "complete">;
    indexer: Pick<IndexerProvider, "getVtxos">;
    safety(): Pick<RuntimeSafety, "chainHeight" | "chainTime">;
    config: Parameters<typeof senderExpiryFloor>[0];
}

const STATUS: Record<string, ContentfulStatusCode> = {
    custody_not_found: 404,
    custody_released: 409,
    custody_swept: 409,
    custody_release_in_progress: 409,
    custody_release_stale: 409,
    custody_release_input_conflict: 409,
    custody_fare_exceeds_owed: 409,
    custody_change_below_dust: 409,
    custody_graph_mismatch: 400,
    custody_owner_coin_invalid: 400,
    custody_owner_unsigned: 400,
    custody_release_unconfirmed: 503,
    custody_release_awaiting_liquidity: 503,
};

const invalid = (detail: string): never => {
    throw new ServiceError("invalid_custody_request", 400, detail);
};

const TXID = /^[0-9a-f]{64}$/;
const MAX_INPUTS = 256;
const HEX = /^(?:[0-9a-f]{2})+$/;

const record = (value: unknown, what: string): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : invalid(`${what} must be an object`);

function readOwnerCoin(body: unknown) {
    const coin = record(record(body, "body").ownerCoin, "ownerCoin");
    const { txid, vout, tapTree, spendLeaf, operatorKeyTweaks } = coin;
    if (typeof txid !== "string" || !TXID.test(txid))
        invalid("ownerCoin.txid must be lowercase hex");
    if (typeof vout !== "number" || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffff_ffff)
        invalid("ownerCoin.vout must be an output index");
    for (const [name, value] of [
        ["tapTree", tapTree],
        ["spendLeaf", spendLeaf],
    ] as const)
        if (typeof value !== "string" || !HEX.test(value))
            invalid(`ownerCoin.${name} must be lowercase hex`);
    const tweaks = (() => {
        try {
            return operatorKeyTweaks === undefined
                ? {}
                : { operatorKeyTweaks: operatorKeyTweaksFromWire(operatorKeyTweaks, "ownerCoin") };
        } catch (cause) {
            return invalid((cause as Error).message);
        }
    })();
    return {
        txid: txid as string,
        vout: vout as number,
        tapTree: hex.decode(tapTree as string),
        spendLeaf: hex.decode(spendLeaf as string),
        ...tweaks,
    };
}

const refuseCoin = (detail: string): never => {
    throw new CustodyReleaseError("custody_owner_coin_invalid", detail);
};

/** D5: what the coin holds and whether it can still be spent come from the ledger, never the caller. */
async function ownerCoinFromLedger(
    deps: CollectDeps,
    request: ReturnType<typeof readOwnerCoin>,
): Promise<CustodyCoin> {
    const { txid, vout } = request;
    const { chainHeight, chainTime } = deps.safety();
    if (chainHeight === null || chainTime === null)
        throw new ServiceError("runtime_unsafe", 503, "the chain clock is unavailable");
    let found;
    try {
        found = (await deps.indexer.getVtxos({ outpoints: [{ txid, vout }] })).vtxos.find(
            (coin) => coin.txid === txid && coin.vout === vout,
        );
    } catch (cause) {
        throw new ServiceError("runtime_unsafe", 503, "the indexer is unavailable", { cause });
    }
    const coin = found ?? refuseCoin("the owner coin is not on the ledger");
    const clock = { height: Number(chainHeight), timestamp: new Date(Number(chainTime) * 1000) };
    if (!canSpendOffchain(coin, clock)) refuseCoin("the owner coin is spent, swept or expired");
    let expiry;
    try {
        expiry = normalizeExpiry(coin);
    } catch {
        return refuseCoin("the owner coin's expiry is unknown");
    }
    const now = expiry.kind === "height" ? chainHeight : chainTime;
    if (expiry.value - now < senderExpiryFloor(deps.config, expiry.kind))
        refuseCoin("the owner coin expires too soon");
    let script: Uint8Array;
    try {
        script = VtxoScript.decode(request.tapTree).pkScript;
    } catch {
        return refuseCoin("the owner coin's tapTree does not decode");
    }
    if (hex.encode(script) !== coin.script.toLowerCase())
        refuseCoin("the tapTree does not build the owner coin's script");
    return {
        ...request,
        value: BigInt(coin.value),
        assets: coin.assets ?? [],
    };
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (cause) {
        if (
            cause instanceof CustodyError ||
            cause instanceof CustodySweptError ||
            cause instanceof CustodyReleaseError ||
            cause instanceof CustodyAwaitingLiquidityError ||
            cause instanceof CustodyReleaseInputConflictError
        ) {
            const status = STATUS[cause.code];
            if (status) throw new ServiceError(cause.code, status, cause.message, { cause });
        }
        throw cause;
    }
}

export async function prepareCollect(
    deps: CollectDeps,
    transferId: string,
    body: unknown,
): Promise<CollectGraphResponse> {
    const request = readOwnerCoin(body);
    return guarded(async () => {
        const ownerCoin = await ownerCoinFromLedger(deps, request);
        const { plan, trusted } = await deps.releaser.prepare({ advanceId: transferId, ownerCoin });
        return {
            transferId,
            graphId: trusted.graphId,
            arkTx: trusted.arkTx,
            checkpoints: [...trusted.checkpoints],
            payoutSats: plan.ownerAmount.toString(),
            ...(plan.netUnits > 0n ? { units: plan.netUnits.toString() } : {}),
        };
    });
}

export async function completeCollect(
    deps: CollectDeps,
    transferId: string,
    graphId: string,
    body: unknown,
): Promise<CollectCompletedResponse> {
    if (!TXID.test(graphId)) invalid("graphId must be lowercase hex");
    const { arkTx, checkpoints } = record(body, "body");
    if (typeof arkTx !== "string" || arkTx === "") invalid("arkTx must be a base64 PSBT");
    if (
        !Array.isArray(checkpoints) ||
        checkpoints.length < 2 ||
        checkpoints.length > MAX_INPUTS ||
        checkpoints.some((checkpoint) => typeof checkpoint !== "string" || checkpoint === "")
    )
        invalid("checkpoints must list one base64 PSBT per input");
    let signed: JointGraph;
    try {
        signed = sealCustodyGraph({ arkTx: arkTx as string, checkpoints: checkpoints as string[] });
    } catch (cause) {
        throw new ServiceError("invalid_custody_request", 400, "the signed graph does not parse", {
            cause,
        });
    }
    return guarded(() => deps.releaser.complete({ advanceId: transferId, graphId, signed }));
}
