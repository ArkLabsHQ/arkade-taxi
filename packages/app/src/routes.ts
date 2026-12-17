import { Hono, type Context, type Env } from "hono";
import { TERMINAL_STATES } from "@arkade-taxi/core";
import type { CustodyRepository } from "@arkade-taxi/db";
import {
    bytesToHex,
    PROTOCOL_VERSION,
    satsToWire,
    type ClaimsChangedEvent,
    type InfoResponse,
    type LockupRequestBody,
} from "@arkade-taxi/protocol";
import { ErrorCode, sanitizeOperationalError, ServiceError, toErrorResponse } from "./errors";
import { assetRuleToWire } from "./rulesWire";
import {
    createQuote,
    getTransfer,
    parseTransferIds,
    submitLockup,
    toTransferStatus,
    type QuoteDeps,
} from "./quotes";
import { createReceiveQuote, getReceiveQuote, type ReceiveQuoteDeps } from "./receiveQuotes";
import { createSponsoredQuote, type SponsoredLockupBuilder } from "./sponsoredQuotes";
import { getFill, submitFill, type FillDeps } from "./fills";
import type { DelegateeClient, DelegateeRegistration } from "./delegatee";
import type { Sweeper } from "./sweeper";
import type { RecoveryDeadline, SweeperStatus } from "./sweeper";
import type { LockupReconciler } from "./reconciler";
import type { WatcherBlocker } from "./watcher";
import type { FillReconciler } from "./fillReconciler";
import { ACTIVE_CLAIM_STATES, listHeld, listReceiverClaims, parseClaimOwners } from "./claims";
import {
    HeldFeed,
    ReceiverClaimFeed,
    TransferFeed,
    type ClaimFeedLogger,
    type HeldKey,
} from "./claimFeed";
import { eventStream, MAX_OPEN_STREAMS, type StreamSlots } from "./sse";
import { admissionOnlyBlockers } from "./arkade/operatorWallet";
import { completeCollect, prepareCollect, type CollectDeps } from "./collect";
import type { ProceedsStatus } from "./proceeds";
import { DOCS_HTML, openApiDocument } from "./openapi";

export interface RouteDeps extends QuoteDeps {
    receiveQuotes: ReceiveQuoteDeps["receiveQuotes"];
    sponsoredBuilder: SponsoredLockupBuilder;
    /** The server holds the whole client: the admin view reads the renewal
     * history the quote path has no use for. */
    delegatee?: {
        registration: DelegateeRegistration;
        client: Pick<DelegateeClient, "delegate" | "getDelegation">;
    };
    fill: FillDeps;
    providerLimits?: () => Promise<{ vtxoMaxAmount: bigint }>;
    claimFeed?: Pick<ReceiverClaimFeed, "subscribe">;
    transferFeed?: Pick<TransferFeed, "subscribe">;
    heldFeed?: Pick<HeldFeed, "subscribe">;
    custody?: Pick<CustodyRepository, "byOwners">;
    claimFeedLogger?: ClaimFeedLogger;
    /** Open event streams across both feeds; defaults to `MAX_OPEN_STREAMS`. */
    maxOpenStreams?: number;
    sweeper: Pick<Sweeper, "status">;
    reconciler: Pick<LockupReconciler, "status">;
    fillReconciler?: Pick<FillReconciler, "status">;
    /** Seconds since the last completed tick after which /health reports
     * degraded. */
    sweeperStaleAfterSeconds: number;
    startup?: () => StartupStatus;
    proceeds?: () => ProceedsStatus;
    collect?: CollectDeps;
}

export interface StartupStatus {
    phase: string;
    complete: boolean;
    blocker: string | null;
}

export interface HealthResponse {
    proceeds?: ProceedsStatus;
    runtime?: {
        checkedAt: number;
        chainHeight: string | null;
        chainTime: string | null;
        walletSynced: boolean;
        providerIdentityOk: boolean;
        blockers: string[];
        provider?: {
            network: string | null;
            identityOk: boolean;
            serverPubkey: string;
            version: string | null;
        };
        inventory?: {
            usableSats: string;
            reservedSats: string;
            usableVtxos: number;
            reservedVtxos: number;
        };
    };
    status: "ok" | "degraded";
    paused: boolean;
    now: number;
    startup?: StartupStatus;
    blockers: string[];
    sweeper: {
        lastTickAt: number | null;
        lastTickHeight: string | null;
        lastTickMedianTime: string | null;
        recoverySubmittedTotal: number;
        failedTotal: number;
        lastError: string | null;
        lastRecoveryError: SweeperStatus["lastRecoveryError"];
        lockedCount: number;
        recoveringCount: number;
        lastSuccessfulObservationAt: number | null;
        lastSuccessfulRecoveryAt: number | null;
        nearestDeadline: {
            height: SerializedRecoveryDeadline | null;
            time: SerializedRecoveryDeadline | null;
        };
        oldestUnsweptLocktime: { height: string | null; time: string | null };
        blockers: SerializedRecoveryDeadline[];
    };
    reconciler: {
        lastTickAt: number | null;
        locking: number;
        blockers: string[];
        lastWatcherScanAt: number | null;
        watching: number;
        activelyScanned: number;
        fills?: {
            lastTickAt: number | null;
            submitting: number;
            blockers: string[];
        };
    };
    reason?: string;
}

export interface OperationalSnapshot {
    ready: boolean;
    body: HealthResponse;
    /** Admin-only: never in `body`, so they neither gate readiness nor reach /health. */
    warnings: WatcherBlocker[];
}

type SerializedRecoveryDeadline = Omit<
    RecoveryDeadline,
    "locktime" | "batchExpiry" | "remaining"
> & {
    locktime: string;
    batchExpiry: string;
    remaining: string | null;
};

const serializeDeadline = (deadline: RecoveryDeadline): SerializedRecoveryDeadline => ({
    advanceId: deadline.advanceId,
    kind: deadline.kind,
    locktime: deadline.locktime.toString(),
    batchExpiry: (deadline.batchExpiry ?? deadline.locktime).toString(),
    remaining: deadline.remaining?.toString() ?? null,
    severity: deadline.severity,
    code: safeCode(deadline.code, "recovery_blocked"),
});

const safeCode = (value: string, fallback: string): string =>
    /^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(value) ? value : fallback;

export function operationalSnapshot(
    deps: Pick<
        RouteDeps,
        | "now"
        | "policy"
        | "runtime"
        | "sweeper"
        | "reconciler"
        | "fillReconciler"
        | "sweeperStaleAfterSeconds"
        | "startup"
        | "proceeds"
    >,
    options: { ignoreManualPause?: boolean; allowQuarantinedFills?: boolean } = {},
): OperationalSnapshot {
    const s = deps.sweeper.status();
    const now = deps.now();
    const age = s.lastTickAt === null ? null : now - s.lastTickAt;
    const runtime = deps.runtime?.safety();
    const reconciler = deps.reconciler.status();
    const fills = deps.fillReconciler?.status();
    const quarantined =
        options.allowQuarantinedFills &&
        fills !== undefined &&
        fills.submitting > 0 &&
        fills.quarantined === fills.submitting;
    const paused = deps.policy.get().paused;
    const startup = deps.startup?.();
    const proceeds = deps.proceeds?.();
    const blockers = [
        ...(proceeds?.blocker ? [safeCode(proceeds.blocker, "proceeds_blocked")] : []),
        ...(!options.ignoreManualPause && paused ? ["manual_pause"] : []),
        ...(startup && !startup.complete
            ? [safeCode(startup.blocker ?? `startup_${startup.phase}`, "startup_blocked")]
            : []),
        ...(runtime?.blockers.map((code) => safeCode(code, "runtime_blocked")) ?? []),
        ...(runtime?.chainHeight === null ? ["chain_height_unavailable"] : []),
        ...(runtime?.chainTime === null ? ["chain_time_unavailable"] : []),
        ...s.blockers.map(({ code }) => safeCode(code, "recovery_blocked")),
        ...reconciler.blockers.map((code) => safeCode(code, "reconciler_blocked")),
        ...(reconciler.lastTickAt === null ? ["reconciler_not_started"] : []),
        ...(fills?.blockers ?? [])
            .filter((code) => !quarantined || code !== "fill_liability_unresolved")
            .map((code) => safeCode(code, "reconciler_blocked")),
        ...(fills && fills.lastTickAt === null ? ["fill_reconciler_not_started"] : []),
        ...(age === null
            ? ["sweeper_not_started"]
            : age > deps.sweeperStaleAfterSeconds
              ? ["sweeper_stale"]
              : []),
    ];
    const uniqueBlockers = [...new Set(blockers)];
    const ready = uniqueBlockers.length === 0;
    const lastRecoveryError = s.lastRecoveryError
        ? {
              advanceId: s.lastRecoveryError.advanceId,
              code: safeCode(s.lastRecoveryError.code, "recovery_failed"),
              at: s.lastRecoveryError.at,
              message: sanitizeOperationalError(
                  new Error(s.lastRecoveryError.message),
                  "recovery failed",
              ),
          }
        : null;

    const reason =
        uniqueBlockers[0] === "reconciler_not_started"
            ? "the lockup reconciler has not completed a tick"
            : uniqueBlockers[0] === "fill_reconciler_not_started"
              ? "the fill reconciler has not completed a tick"
              : uniqueBlockers[0] === "sweeper_not_started"
                ? "the sweeper has not completed a tick"
                : uniqueBlockers[0] === "chain_height_unavailable"
                  ? "verified chain height is unavailable"
                  : uniqueBlockers[0] === "chain_time_unavailable"
                    ? "verified chain median time is unavailable"
                    : uniqueBlockers[0];
    return {
        ready,
        body: {
            ...(proceeds ? { proceeds } : {}),
            status: ready ? "ok" : "degraded",
            paused,
            now,
            ...(startup
                ? {
                      startup: {
                          phase: safeCode(startup.phase, "unknown"),
                          complete: startup.complete,
                          blocker: startup.blocker
                              ? safeCode(startup.blocker, "startup_blocked")
                              : null,
                      },
                  }
                : {}),
            blockers: uniqueBlockers,
            // Signed coverage, and deliberately not a blocker: lending into the
            // liability is a choice the operator made, not a reason to stop.
            ...(reconciler.custody
                ? {
                      custody: {
                          coverageSats: reconciler.custody.coverageSats.toString(),
                          owedSats: reconciler.custody.owedSats.toString(),
                          rows: reconciler.custody.rows,
                          shortfall: reconciler.custody.shortfall,
                          coverageAssets: reconciler.custody.coverageAssets.map(
                              ({ assetId, units }) => ({
                                  assetId: {
                                      txid: bytesToHex(assetId.txid),
                                      groupIndex: assetId.groupIndex,
                                  },
                                  units: units.toString(),
                              }),
                          ),
                          oldestWaitingSince: reconciler.custody.oldestWaiting?.since ?? null,
                      },
                  }
                : {}),
            ...(runtime
                ? {
                      runtime: {
                          checkedAt: runtime.checkedAt,
                          chainHeight: runtime.chainHeight?.toString() ?? null,
                          chainTime: runtime.chainTime?.toString() ?? null,
                          walletSynced: runtime.walletSynced,
                          providerIdentityOk: runtime.providerIdentityOk,
                          ...(runtime.provider
                              ? {
                                    provider: {
                                        network: runtime.provider.network
                                            ? safeCode(runtime.provider.network, "unknown")
                                            : null,
                                        identityOk: runtime.provider.identityOk,
                                        serverPubkey: runtime.provider.serverPubkey,
                                        version: runtime.provider.version,
                                    },
                                }
                              : {}),
                          blockers: runtime.blockers.map((code) =>
                              safeCode(code, "runtime_blocked"),
                          ),
                          ...(runtime.inventory
                              ? {
                                    inventory: {
                                        ...runtime.inventory,
                                        usableSats: runtime.inventory.usableSats.toString(),
                                        reservedSats: runtime.inventory.reservedSats.toString(),
                                    },
                                }
                              : {}),
                      },
                  }
                : {}),
            sweeper: {
                lastTickAt: s.lastTickAt,
                lastTickHeight: s.lastTickHeight === null ? null : satsToWire(s.lastTickHeight),
                lastTickMedianTime:
                    s.lastTickMedianTime === null ? null : s.lastTickMedianTime.toString(),
                recoverySubmittedTotal: s.recoverySubmittedTotal,
                failedTotal: s.failedTotal,
                lastError: s.lastError
                    ? sanitizeOperationalError(new Error(s.lastError), "sweeper failed")
                    : null,
                lastRecoveryError,
                lockedCount: s.lockedCount,
                recoveringCount: s.recoveringCount,
                lastSuccessfulObservationAt: s.lastSuccessfulObservationAt,
                lastSuccessfulRecoveryAt: s.lastSuccessfulRecoveryAt,
                nearestDeadline: {
                    height: s.nearestDeadline.height
                        ? serializeDeadline(s.nearestDeadline.height)
                        : null,
                    time: s.nearestDeadline.time ? serializeDeadline(s.nearestDeadline.time) : null,
                },
                oldestUnsweptLocktime: {
                    height: s.oldestUnsweptLocktime.height?.toString() ?? null,
                    time: s.oldestUnsweptLocktime.time?.toString() ?? null,
                },
                blockers: s.blockers.map(serializeDeadline),
            },
            reconciler: {
                lastTickAt: reconciler.lastTickAt,
                locking: reconciler.locking,
                blockers: reconciler.blockers.map((code) => safeCode(code, "reconciler_blocked")),
                lastWatcherScanAt: reconciler.lastWatcherScanAt ?? null,
                watching: reconciler.watching ?? 0,
                activelyScanned: reconciler.activelyScanned ?? 0,
                ...(fills
                    ? {
                          fills: {
                              lastTickAt: fills.lastTickAt,
                              submitting: fills.submitting,
                              blockers: fills.blockers.map((code) =>
                                  safeCode(code, "reconciler_blocked"),
                              ),
                          },
                      }
                    : {}),
            },
            ...(ready ? {} : { reason }),
        },
        warnings: reconciler.warnings ?? [],
    };
}

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;

async function readJson(c: Context): Promise<unknown> {
    try {
        const tooLarge = () =>
            new ServiceError("request_body_too_large", 413, "request body exceeds 4 MiB");
        const declared = c.req.header("content-length");
        if (declared !== undefined) {
            const length = Number(declared);
            if (
                !/^\d+$/.test(declared) ||
                !Number.isSafeInteger(length) ||
                length > MAX_JSON_BODY_BYTES
            )
                throw tooLarge();
        }
        const reader = c.req.raw.body?.getReader();
        let bytes = new Uint8Array(0);
        let length = 0;
        if (reader) {
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const nextLength = length + value.byteLength;
                    if (nextLength > MAX_JSON_BODY_BYTES) {
                        void reader.cancel().catch(() => {});
                        throw tooLarge();
                    }
                    if (nextLength > bytes.length) {
                        const grown = new Uint8Array(
                            Math.min(MAX_JSON_BODY_BYTES, Math.max(nextLength, bytes.length * 2)),
                        );
                        grown.set(bytes.subarray(0, length));
                        bytes = grown;
                    }
                    bytes.set(value, length);
                    length = nextLength;
                }
            } finally {
                reader.releaseLock();
            }
        }
        return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    } catch (cause) {
        if (cause instanceof ServiceError) throw cause;
        throw new ServiceError(ErrorCode.InvalidRequest, 400, "request body is not valid JSON", {
            cause,
        });
    }
}

const signedTxOf = (body: unknown): string => {
    const tx = (body as LockupRequestBody | null)?.signedLockupTx;
    if (typeof tx !== "string" || tx === "") {
        throw new ServiceError(
            ErrorCode.InvalidRequest,
            400,
            "signedLockupTx must be a non-empty base64 PSBT",
        );
    }
    return tx;
};

const assertFinancialMutationReady = (deps: RouteDeps): void => {
    const state = operationalSnapshot(deps, {
        ignoreManualPause: true,
        allowQuarantinedFills: true,
    });
    if (!state.ready)
        throw new ServiceError("not_ready", 503, state.body.reason ?? "service is not ready");
};

/** D2: a payout the Taxi owes waits for nothing that only gates new business. */
const assertCustodyReady = (deps: RouteDeps): void => {
    const { body } = operationalSnapshot(deps, {
        ignoreManualPause: true,
        allowQuarantinedFills: true,
    });
    const blockers = body.blockers.filter((code) => !admissionOnlyBlockers.has(code));
    if (blockers.length) throw new ServiceError("not_ready", 503, blockers.join(", "));
};

export function createRoutes(deps: RouteDeps): Hono {
    const app = new Hono();
    const claimFeed = deps.claimFeed ?? new ReceiverClaimFeed(deps);
    const transferFeed = deps.transferFeed ?? new TransferFeed(deps);
    const streams: StreamSlots = { open: 0, max: deps.maxOpenStreams ?? MAX_OPEN_STREAMS };
    const heldFeed =
        deps.heldFeed ?? (deps.custody && new HeldFeed({ ...deps, custody: deps.custody }));

    const handle = async (c: Context, fn: () => unknown | Promise<unknown>) => {
        try {
            return c.json(await fn());
        } catch (e) {
            const err = ServiceError.from(e);
            return c.json(toErrorResponse(err), err.status);
        }
    };

    app.get("/v1/info", (c) =>
        handle(c, () => {
            const p = deps.policy.get();
            const cfg = deps.config;
            const body: InfoResponse = {
                protocolVersion: PROTOCOL_VERSION,
                operatorKey: bytesToHex(cfg.operatorKey),
                serverKey: bytesToHex(cfg.serverPubkey),
                arkdUrl: cfg.publicArkdUrl ?? cfg.arkdUrl,
                dust: satsToWire(cfg.dust),
                vtxoMinAmount: satsToWire(cfg.vtxoMinAmount),
                assetRules: p.assetRules.map(assetRuleToWire),
                maxPerPaymentTopupSats: satsToWire(p.maxPerPaymentTopupSats),
                paused: p.paused,
                ...(deps.collect ? { features: ["custody-release/1"] } : {}),
            };
            return body;
        }),
    );

    app.post("/v1/transfers", (c) =>
        handle(c, async () => {
            return createQuote(deps, await readJson(c), () => assertFinancialMutationReady(deps));
        }),
    );

    const lockup = async (c: Context<Env, "/:id">) => {
        try {
            const id = c.req.param("id");
            const body = await submitLockup(deps, id, signedTxOf(await readJson(c)), () =>
                assertFinancialMutationReady(deps),
            );
            return c.json(body, deps.advances.get(id)?.state === "locked" ? 200 : 202);
        } catch (e) {
            const err = ServiceError.from(e);
            return c.json(toErrorResponse(err), err.status);
        }
    };

    app.post("/v1/transfers/:id/lockup", lockup);

    // Registered before /v1/transfers/:id, which would otherwise take "events" as an id.
    app.get("/v1/transfers/events", (c) => {
        try {
            const ids = parseTransferIds(new URL(c.req.url).searchParams.getAll("transfer"));
            const snapshot = deps.advances.byIds(ids).map(toTransferStatus);
            return eventStream(
                c,
                streams,
                { event: "transfers-snapshot", data: { transfers: snapshot } },
                (send, stop) =>
                    transferFeed.subscribe(
                        ids,
                        { onChanged: (event) => send("transfers-changed", event), onError: stop },
                        snapshot,
                    ),
            );
        } catch (error) {
            const err = ServiceError.from(error);
            return c.json(toErrorResponse(err), err.status);
        }
    });

    app.get("/v1/transfers/:id", (c) => handle(c, () => getTransfer(deps, c.req.param("id"))));

    app.post("/v1/receive-quotes", (c) =>
        handle(c, async () => {
            return createReceiveQuote(deps, await readJson(c), () =>
                assertFinancialMutationReady(deps),
            );
        }),
    );

    app.get("/v1/receive-quotes/:id", (c) =>
        handle(c, () => getReceiveQuote(deps, c.req.param("id"))),
    );

    app.post("/v1/sponsored-transfers", (c) =>
        handle(c, async () => {
            return createSponsoredQuote(deps, await readJson(c), () =>
                assertFinancialMutationReady(deps),
            );
        }),
    );

    app.post("/v1/sponsored-transfers/:id/lockup", lockup);

    app.get("/v1/sponsored-transfers/:id", (c) =>
        handle(c, () => getTransfer(deps, c.req.param("id"))),
    );

    app.post("/v1/fills", async (c) => {
        try {
            const body = await submitFill(deps.fill, await readJson(c), () =>
                assertFinancialMutationReady(deps),
            );
            return c.json(body, 202);
        } catch (e) {
            const err = ServiceError.from(e);
            return c.json(toErrorResponse(err), err.status);
        }
    });

    app.get("/v1/fills/:id", (c) => handle(c, () => getFill(deps.fill, c.req.param("id"))));

    app.get("/v1/claims", (c) =>
        handle(c, () => {
            const owners = parseClaimOwners(new URL(c.req.url).searchParams, deps.config);
            return {
                claims: listReceiverClaims(deps, owners, ACTIVE_CLAIM_STATES),
                ...(owners.senderKeys
                    ? { held: listHeld(deps, { ...owners, senderKeys: owners.senderKeys }) }
                    : {}),
            };
        }),
    );

    const collect = (): CollectDeps => {
        if (!deps.collect)
            throw new ServiceError(
                "custody_release_unavailable",
                503,
                "this Taxi does not release held funds",
            );
        assertCustodyReady(deps);
        return deps.collect;
    };

    app.post("/v1/claims/:id/collect", (c) =>
        handle(c, async () => prepareCollect(collect(), c.req.param("id"), await readJson(c))),
    );

    app.post("/v1/claims/:id/collect/:graphId", (c) =>
        handle(c, async () =>
            completeCollect(
                collect(),
                c.req.param("id"),
                c.req.param("graphId"),
                await readJson(c),
            ),
        ),
    );

    app.get("/v1/claims/events", (c) => {
        try {
            const owners = parseClaimOwners(new URL(c.req.url).searchParams, deps.config);
            const baseline = listReceiverClaims(deps, owners, [
                ...ACTIVE_CLAIM_STATES,
                ...TERMINAL_STATES,
            ]);
            const snapshot = baseline.filter((claim) =>
                ACTIVE_CLAIM_STATES.some((state) => state === claim.state),
            );
            const held =
                owners.senderKeys && listHeld(deps, { ...owners, senderKeys: owners.senderKeys });
            const heldKeys: HeldKey[] = [
                ...owners.receiverKeys.map((key) => ({ owner: "receiver" as const, key })),
                ...(owners.senderKeys ?? []).map((key) => ({ owner: "sender" as const, key })),
            ];
            return eventStream(
                c,
                streams,
                { event: "claims-snapshot", data: { claims: snapshot, ...(held ? { held } : {}) } },
                (send, stop) => {
                    const listener = {
                        onChanged: (event: ClaimsChangedEvent) => send("claims-changed", event),
                        onError: stop,
                    };
                    const offs: (() => void)[] = [];
                    const off = () => offs.forEach((unsubscribe) => unsubscribe());
                    try {
                        if (owners.receiverKeys.length)
                            offs.push(claimFeed.subscribe(owners.receiverKeys, listener, baseline));
                        if (held && heldFeed)
                            offs.push(heldFeed.subscribe(heldKeys, listener, held));
                    } catch (error) {
                        off();
                        throw error;
                    }
                    return off;
                },
            );
        } catch (error) {
            const err = ServiceError.from(error);
            return c.json(toErrorResponse(err), err.status);
        }
    });

    // Liveness, not readiness: 200 whenever the process can serve. A stale
    // sweeper means arkd is unreachable, and restarting the container cannot
    // make it reachable — an orchestrator treating that as liveness would churn
    // forever while hiding the cause. Staleness is reported in the body and
    // gates /ready instead.
    app.get("/health", (c) => c.json(operationalSnapshot(deps).body, 200));

    app.get("/ready", (c) => {
        const { body, ready } = operationalSnapshot(deps);
        return c.json(body, ready ? 200 : 503);
    });

    app.get("/openapi.json", (c) => c.json(openApiDocument));
    app.get("/", (c) => c.html(DOCS_HTML));

    return app;
}
