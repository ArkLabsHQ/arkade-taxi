import { AsyncLocalStorage } from "node:async_hooks";
import {
    SingleKey,
    ArkAddress,
    Wallet,
    EsploraProvider,
    Transaction,
    Proof,
    canSpendOffchain,
    collectBatchRegistrations,
    isSubdust,
    isVtxoSpent,
    isArkError,
    ArkErrorName,
    type WalletConfig,
    type ArkadeInfo,
    type BatchRegistrationState,
    type ArkProvider,
    type ExtendedVirtualCoin,
    type OnchainProvider,
} from "@arkade-os/sdk";
import type { SQLExecutor } from "@arkade-os/sdk/repositories/sqlite";
import { base64, hex } from "@scure/base";
import type { Outpoint } from "@arkade-taxi/core";
import { bytesToHex } from "@arkade-taxi/protocol";
import type { RuntimeConfig } from "../config";
import { ServiceError } from "../errors";
import { createProviders, verifyProviders, normalizeExpiry, renewing } from "./providers";
import { createOperatorStorage } from "./sqlExecutor";
import type { RuntimeSafety } from "./types";

export const admissionOnlyBlockers: ReadonlySet<string> = new Set([
    "vtxo_expiry_headroom",
    "vtxo_expiry_unknown",
    "operator_reserve_low",
    "renewal_threshold_exceeds_vtxo_lifetime",
    "operator_intent_stale",
]);
const WAITING: BatchRegistrationState[] = [
    "waiting_to_submit",
    "waiting_for_batch",
    "batch_in_progress",
];
const STALE_INTENT_MS = 3_600_000;

type SettlementGuard = (
    intent: Parameters<ArkProvider["registerIntent"]>[0],
) => Promise<() => void>;

/** Set inside the SDK's own background settlement (VtxoManager): its poll timers
 * inherit it from wallet creation, and its event-driven renewal is wrapped in it. */
const sdkBackground = new AsyncLocalStorage<true>();
const outpointKey = (o: Outpoint) => `${o.txid}:${o.vout}`;

/** The coins an intent spends: its proof's inputs after input 0, the BIP-322 toSpend reference. */
export function proofInputs(intent: { proof: string }): string[] {
    const proof = Transaction.fromPSBT(base64.decode(intent.proof));
    const coins: string[] = [];
    for (let i = 1; i < proof.inputsLength; i++) {
        const { txid, index } = proof.getInput(i);
        coins.push(`${hex.encode(txid!)}:${index}`);
    }
    return coins;
}
/** How long past the renewal threshold a coin must live, or the SDK renews it soon after birth. */
const RENEWAL_MARGIN_SECONDS = 43_200n;

export interface OperatorRuntimeOptions {
    now?: () => number;
    providers?: Parameters<typeof verifyProviders>[1];
    walletFactory?: (config: WalletConfig) => Promise<Wallet>;
    onchainProvider?: OnchainProvider;
    reservedOutpoints?: () => readonly Outpoint[] | Promise<readonly Outpoint[]>;
    /** Coins the SDK's background settlement must never spend. Without it, it spends none. */
    heldOutpoints: () => readonly Outpoint[] | Promise<readonly Outpoint[]>;
    phaseLogger?: {
        debug(
            fields: { phase: string; elapsedMs: number; outcome: "start" | "ok" | "error" },
            message: string,
        ): void;
    };
}

export function createOperatorRuntime(
    config: RuntimeConfig,
    executor: SQLExecutor,
    options: OperatorRuntimeOptions,
) {
    const now = options.now ?? Date.now;
    const timed = <T>(phase: string, work: () => Promise<T>): Promise<T> => {
        if (!options.phaseLogger) return work();
        const started = performance.now();
        const emit = (outcome: "start" | "ok" | "error") => {
            try {
                options.phaseLogger!.debug(
                    { phase, elapsedMs: performance.now() - started, outcome },
                    "operational phase",
                );
            } catch {}
        };
        emit("start");
        try {
            const result = work();
            void result.then(
                () => emit("ok"),
                () => emit("error"),
            );
            return result;
        } catch (error) {
            emit("error");
            throw error;
        }
    };
    const providers = createProviders(config);
    const onchainProvider = options.onchainProvider ?? new EsploraProvider(config.esploraUrl);
    const storage = createOperatorStorage(executor);
    let wallet: Wallet | undefined;
    let pending: Promise<RuntimeSafety> | undefined;
    let admission: Promise<void> | undefined;
    let activeAdmission: Promise<void> | undefined;
    let queuedRefresh: Promise<RuntimeSafety> | undefined;
    let settlement: Promise<void> | undefined;
    let settlementGuard: SettlementGuard | undefined;
    let backgroundSettling = false;
    // The current wallet's token. A retired wallet may not register intents.
    let live: object | undefined;
    let retire = () => {};
    let turns: Promise<unknown> = Promise.resolve();
    // One settlement at a time, the proceeds worker's or the SDK's, in arrival order.
    const oneSettlement = <T>(work: () => Promise<T>): Promise<T> => {
        const turn = turns.then(work);
        turns = turn.catch(() => {});
        return turn;
    };
    const held = async () => new Set((await options.heldOutpoints()).map(outpointKey));
    // An absent filter is the SDK's one `withRecoverable: true` default, so
    // naming the window has to restate it or this read silently stops seeing
    // swept coins and the headroom blockers they raise.
    const inventoryRead = {
        withRecoverable: true,
        withUnrolled: false,
        maxSyncAgeMs: Math.max(0, Math.min(config.vtxoReadMaxAgeMs, config.reconcileIntervalMs)),
    };
    const tooShort = (lifetime: bigint) =>
        lifetime - config.vtxoRenewalThresholdSeconds < RENEWAL_MARGIN_SECONDS;
    // arkd advertises no VTXO lifetime; a batch output's own span is it. Below 512 it counts blocks.
    const shortLived = (coin: ExtendedVirtualCoin) => {
        if (coin.isPreconfirmed !== false || coin.expiresAt === undefined) return false;
        const born = new Date(coin.createdAt).getTime();
        const span = Math.floor((new Date(coin.expiresAt).getTime() - born) / 1000);
        return Number.isSafeInteger(span) && tooShort(BigInt(span));
    };
    // A joint output inherits the earliest input expiry, so a short sender coin buys the
    // Taxi a coin that never had the headroom. An unreadable birth is not one of these.
    const bornShortSpan = (coin: ExtendedVirtualCoin): bigint | undefined => {
        if (coin.expiresAt === undefined) return undefined;
        const born = new Date(coin.createdAt).getTime();
        const span = Math.floor((new Date(coin.expiresAt).getTime() - born) / 1000);
        if (!Number.isSafeInteger(span) || span <= 0) return undefined;
        return BigInt(span) < config.minExpiryHeadroomSeconds ? BigInt(span) : undefined;
    };
    const advertisesShortLife = (info?: ArkadeInfo) =>
        info?.vtxoTreeExpiry !== undefined &&
        info.vtxoTreeExpiry >= 512n &&
        tooShort(info.vtxoTreeExpiry);
    const startedAt = now();
    // Earlier-process intents the startup pass has cancelled, or left because their batch went through.
    const handled = new Set<string>();
    let earlierIntentsHandled = false;
    // Quiet time permits a deletion attempt; only terminal evidence releases the locks.
    const handleEarlierIntents = async (info: ArkadeInfo) => {
        const taken = await timed("runtime.earlier.held", held);
        const quiet = Math.max(60_000, 3 * Number(info.sessionDuration) * 1000);
        const earlier = (
            await timed("runtime.earlier.storage", () =>
                collectBatchRegistrations(storage.intentRepository, {
                    states: WAITING,
                }),
            )
        ).filter((i) => i.createdAt < startedAt && !handled.has(i.proofTxId));
        const due = earlier.filter(
            (i) =>
                now() - i.updatedAt >= quiet &&
                !i.proofInputs.some((o) => taken.has(outpointKey(o))),
        );
        if (due.length) {
            const { vtxos } = await timed("runtime.earlier.coins", () =>
                providers.indexerProvider.getVtxos({
                    outpoints: due.flatMap((i) => i.proofInputs),
                }),
            );
            const known = new Map(vtxos.map((v) => [outpointKey(v), v]));
            for (const intent of due) {
                const currentHolds = await held();
                if (intent.proofInputs.some((o) => currentHolds.has(outpointKey(o)))) continue;
                const settled =
                    intent.proofInputs.length > 0 &&
                    intent.proofInputs.every((o) => {
                        const coin = known.get(outpointKey(o));
                        return coin !== undefined && isVtxoSpent(coin);
                    });
                if (!settled) {
                    try {
                        await timed("runtime.earlier.delete", () =>
                            providers.arkProvider.deleteIntent({
                                proof: intent.deleteProof,
                                message: JSON.parse(intent.deleteProofMessage),
                            }),
                        );
                    } catch (error) {
                        if (
                            !isArkError(error, ArkErrorName.INVALID_INTENT_PROOF) ||
                            !error.message.includes("no matching intents found")
                        )
                            continue;
                    }
                }
                const [fresh] = await collectBatchRegistrations(storage.intentRepository, {
                    proofTxIds: [intent.proofTxId],
                });
                if (!fresh || fresh.state !== intent.state) continue;
                const finalHolds = await held();
                if (fresh.proofInputs.some((o) => finalHolds.has(outpointKey(o)))) continue;
                await timed("runtime.earlier.save", () =>
                    storage.intentRepository.saveBatchRegistration({
                        ...fresh,
                        state: settled ? "batch_succeeded" : "cancelled",
                        ...(settled
                            ? {}
                            : { cancellationReason: "registration deleted from server" }),
                        updatedAt: now(),
                    }),
                );
                handled.add(intent.proofTxId);
            }
        }
        return earlier.every((i) => handled.has(i.proofTxId));
    };
    const assertPersistedRegistration = async (
        intent: Parameters<ArkProvider["registerIntent"]>[0],
    ) => {
        const proofTxId = Transaction.fromPSBT(base64.decode(intent.proof)).id;
        const [record] = await collectBatchRegistrations(storage.intentRepository, {
            proofTxIds: [proofTxId],
        });
        const inputs = proofInputs(intent).sort();
        if (
            !record ||
            !WAITING.includes(record.state) ||
            record.registerProof !== intent.proof ||
            record.registerProofMessage !== Proof.encodeMessage(intent.message) ||
            JSON.stringify(record.proofInputs.map(outpointKey).sort()) !== JSON.stringify(inputs)
        )
            throw new Error("operator_registration_not_persisted");
    };
    let stopped = false;
    let infoFingerprint: string | undefined;
    let serverUnrollScript: Awaited<ReturnType<typeof verifyProviders>>["serverUnrollScript"];
    const closed = (reason: string): RuntimeSafety => ({
        checkedAt: now(),
        chainHeight: null,
        chainTime: null,
        walletSynced: false,
        providerIdentityOk: false,
        blockers: [reason],
    });
    let snapshot = closed("runtime_unchecked");
    const stale = (state: RuntimeSafety) =>
        now() - state.checkedAt >= config.reconcileIntervalMs || now() < state.checkedAt;

    const safety = (): RuntimeSafety => {
        const state = stopped ? closed("runtime_stopped") : snapshot;
        return {
            ...state,
            blockers: [...state.blockers, ...(stale(state) ? ["runtime_stale"] : [])],
        };
    };

    const dropWallet = async () => {
        retire();
        const old = wallet;
        wallet = undefined;
        await timed("runtime.wallet.dispose", () => Promise.resolve(old?.dispose()));
    };

    const check = async (): Promise<RuntimeSafety> => {
        // A healthy, still-fresh snapshot keeps being published here: every spend re-gates on
        // this check's own result, so blanking it only closed readiness for the check's duration.
        if (snapshot.blockers.length || stale(snapshot)) snapshot = closed("runtime_checking");
        const verified = await timed("runtime.providers", () =>
            verifyProviders(config, options.providers ?? providers),
        );
        serverUnrollScript = verified.blockers.length ? undefined : verified.serverUnrollScript;
        const result: RuntimeSafety = {
            checkedAt: now(),
            chainHeight: null,
            chainTime: null,
            walletSynced: false,
            providerIdentityOk: verified.providerIdentityOk,
            blockers: [...verified.blockers],
            provider: {
                network: verified.info?.network ?? null,
                identityOk: verified.providerIdentityOk,
                serverPubkey: bytesToHex(config.serverPubkey),
                version: verified.info?.version ?? null,
            },
            inventory: {
                usableSats: 0n,
                reservedSats: 0n,
                usableVtxos: 0,
                reservedVtxos: 0,
            },
        };
        const fingerprint = JSON.stringify(verified.info, (_, value) =>
            typeof value === "bigint" ? value.toString() : value,
        );
        if (wallet && (result.blockers.length || fingerprint !== infoFingerprint)) {
            // Only the proceeds worker, inside its turn, keeps the old wallet: never a background settle.
            if (settlementGuard) {
                result.blockers.push("operator_settlement_provider_changed");
                return result;
            }
            await dropWallet();
        }
        if (result.blockers.length || stopped) return result;
        try {
            if (!wallet) {
                const token = {};
                live = token;
                const retired = new Promise<never>((_, reject) => {
                    retire = () => {
                        live = undefined;
                        reject(new Error("background_settlement_not_authorized"));
                    };
                });
                retired.catch(() => {});
                const created = await sdkBackground.run(true, async () => {
                    const made = await timed("runtime.wallet.create", () =>
                        (options.walletFactory ?? Wallet.create.bind(Wallet))({
                            identity: SingleKey.fromPrivateKey(config.operatorPrivkey),
                            arkProvider: Object.assign(Object.create(providers.arkProvider), {
                                getInfo: async () => verified.info!,
                                deleteIntent: (
                                    intent: Parameters<
                                        typeof providers.arkProvider.deleteIntent
                                    >[0],
                                ) =>
                                    timed("runtime.intent.deleteIntent", () =>
                                        providers.arkProvider.deleteIntent(intent),
                                    ),
                                registerIntent: async (
                                    intent: Parameters<
                                        typeof providers.arkProvider.registerIntent
                                    >[0],
                                ) => {
                                    if (sdkBackground.getStore()) {
                                        if (!backgroundSettling || stopped || live !== token)
                                            throw new Error("background_settlement_not_authorized");
                                        const taken = await held();
                                        if (proofInputs(intent).some((coin) => taken.has(coin)))
                                            throw new Error(
                                                "background_settlement_spends_held_coin",
                                            );
                                        await assertPersistedRegistration(intent);
                                        if (!backgroundSettling || stopped || live !== token)
                                            throw new Error("background_settlement_not_authorized");
                                        return timed("runtime.background.registerIntent", () =>
                                            providers.arkProvider.registerIntent(intent),
                                        );
                                    }
                                    if (!settlementGuard || live !== token)
                                        throw new Error("proceeds_submission_not_authorized");
                                    await assertPersistedRegistration(intent);
                                    const guard = settlementGuard;
                                    if (!guard || live !== token)
                                        throw new Error("proceeds_submission_not_authorized");
                                    const enter = await timed(
                                        "runtime.proceeds.registrationGuard",
                                        () => guard(intent),
                                    );
                                    if (live !== token || settlementGuard !== guard)
                                        throw new Error("proceeds_submission_not_authorized");
                                    enter();
                                    return timed("runtime.proceeds.registerIntent", () =>
                                        providers.arkProvider.registerIntent(intent),
                                    );
                                },
                            }),
                            indexerProvider: providers.indexerProvider,
                            onchainProvider,
                            storage,
                            watcherConfig: { failsafePollIntervalMs: config.reconcileIntervalMs },
                            settlementConfig: {
                                vtxoThreshold: Number(config.vtxoRenewalThresholdSeconds),
                                deprecatedSignerMigration: false,
                            },
                        }),
                    );
                    // Wallet.create builds it today; a lazy one must still start its timers in here.
                    await timed("runtime.wallet.create.vtxoManager", () => made.getVtxoManager());
                    return made;
                });
                const settle = created.settle.bind(created);
                created.settle = (...args) =>
                    sdkBackground.getStore()
                        ? oneSettlement(async () => {
                              if (live !== token)
                                  throw new Error("background_settlement_not_authorized");
                              backgroundSettling = true;
                              const run = settle(...args);
                              try {
                                  // A retired wallet's settle may never return; its turn ends anyway.
                                  return await Promise.race([run, retired]);
                              } finally {
                                  backgroundSettling = false;
                                  // Cut loose, it can rebuild a ContractManager on its way out.
                                  if (live !== token)
                                      void run.finally(() => created.dispose()).catch(() => {});
                              }
                          })
                        : settle(...args);
                const spendable = created.getSpendableVtxos.bind(created);
                const shortLife = advertisesShortLife(verified.info);
                created.getSpendableVtxos = async (filter) => {
                    const coins = await spendable(filter);
                    if (!sdkBackground.getStore()) return coins;
                    // Renewing such a coin only buys another, a fee each minute; boarding goes on.
                    if (shortLife || coins.some(shortLived)) return [];
                    const taken = await held();
                    return coins.filter(
                        (c) => !taken.has(outpointKey(c)) && !isSubdust(c, config.dust),
                    );
                };
                const manager = await timed("runtime.wallet.vtxoManager", () =>
                    created.getVtxoManager(),
                );
                const renew = manager.renewVtxos.bind(manager);
                manager.renewVtxos = (...args) => sdkBackground.run(true, () => renew(...args));
                wallet = created;
                infoFingerprint = fingerprint;
            }
            if (!earlierIntentsHandled)
                earlierIntentsHandled = await timed("runtime.earlierIntents", () =>
                    handleEarlierIntents(verified.info!),
                ).catch(() => false);
            if (stopped) {
                await dropWallet();
                return closed("runtime_stopped");
            }
            const address = ArkAddress.decode(
                await timed("runtime.wallet.address", () => wallet!.getAddress()),
            );
            if (
                address.encode() !==
                new ArkAddress(config.serverPubkey, config.operatorKey, config.addressHrp).encode()
            ) {
                result.blockers.push("operator_payout_mismatch");
                await dropWallet();
                return result;
            }
            const [tip, coins] = await Promise.allSettled([
                timed("runtime.chainTip", () => wallet!.onchainProvider.getChainTip()),
                timed("runtime.spendableVtxos", () => wallet!.getSpendableVtxos(inventoryRead)),
            ]);
            if (
                tip.status === "fulfilled" &&
                Number.isSafeInteger(tip.value.height) &&
                tip.value.height >= 0 &&
                Number.isSafeInteger(tip.value.time) &&
                tip.value.time > 0
            ) {
                result.chainHeight = BigInt(tip.value.height);
                result.chainTime = BigInt(tip.value.time);
            } else result.blockers.push("chain_tip_unavailable");
            const manager = await timed("runtime.wallet.contractManager", () =>
                wallet!.getContractManager(),
            );
            const sync = manager.getSyncState();
            result.walletSynced =
                coins.status === "fulfilled" &&
                sync.mode === "online" &&
                sync.lastSyncedAt !== undefined &&
                wallet.getProviderConnectionState().mode === "online";
            if (!result.walletSynced) result.blockers.push("wallet_unsynced");
            if (coins.status === "fulfilled") {
                let sdkLocks: readonly Outpoint[];
                try {
                    sdkLocks = await timed("runtime.storage.locks", () =>
                        storage.intentRepository.getLockedVtxoOutpoints(),
                    );
                } catch {
                    result.blockers.push("intent_locks_unavailable");
                    return result;
                }
                const waiting = await timed("runtime.storage.waitingIntents", () =>
                    collectBatchRegistrations(storage.intentRepository, { states: WAITING }),
                ).catch(() => []);
                if (
                    waiting.some(
                        (i) => now() - i.createdAt > STALE_INTENT_MS && !handled.has(i.proofTxId),
                    )
                )
                    result.blockers.push("operator_intent_stale");
                let taxiLocks: readonly Outpoint[] = [];
                try {
                    taxiLocks =
                        (await timed("runtime.reservations", () =>
                            Promise.resolve(options.reservedOutpoints?.()),
                        )) ?? [];
                } catch {
                    result.blockers.push("reservation_locks_unavailable");
                    return result;
                }
                const locked = new Set(
                    [...sdkLocks, ...taxiLocks].map((o) => `${o.txid}:${o.vout}`),
                );
                let reserve = 0n;
                let reserved = 0n;
                let usableVtxos = 0;
                let reservedVtxos = 0;
                for (const coin of coins.value) {
                    if (!Number.isSafeInteger(coin.value) || coin.value <= 0) {
                        result.blockers.push("wallet_value_invalid");
                        continue;
                    }
                    const isReserved = locked.has(`${coin.txid}:${coin.vout}`);
                    if (isReserved) {
                        reserved += BigInt(coin.value);
                        reservedVtxos++;
                    }
                    let expiry;
                    try {
                        expiry = normalizeExpiry(coin);
                    } catch {
                        result.blockers.push("vtxo_expiry_unknown");
                        continue;
                    }
                    if (shortLived(coin))
                        result.blockers.push("renewal_threshold_exceeds_vtxo_lifetime");
                    const clock = expiry.kind === "height" ? result.chainHeight : result.chainTime;
                    const headroom =
                        expiry.kind === "height"
                            ? config.minExpiryHeadroomBlocks
                            : config.minExpiryHeadroomSeconds;
                    if (clock === null || expiry.value - clock < headroom) {
                        // Short by birth, not by a renewal falling behind: unlendable either
                        // way, and no news until the SDK is late. Late is half its own life,
                        // as `renewalDue` reads it, or its critical window, whichever is first.
                        const span = expiry.kind === "time" ? bornShortSpan(coin) : undefined;
                        const half = (span ?? 0n) / 2n;
                        const late =
                            half > config.renewalCriticalSeconds
                                ? half
                                : config.renewalCriticalSeconds;
                        if (span === undefined || clock === null || expiry.value - clock <= late)
                            result.blockers.push("vtxo_expiry_headroom");
                        continue;
                    }
                    if (isReserved) continue;
                    if (
                        !coin.assets?.length &&
                        !renewing(coin, config.vtxoRenewalThresholdSeconds) &&
                        result.chainTime !== null &&
                        result.chainHeight !== null &&
                        canSpendOffchain(coin, {
                            timestamp: new Date(Number(result.chainTime) * 1000),
                            height: Number(result.chainHeight),
                        })
                    ) {
                        reserve += BigInt(coin.value);
                        usableVtxos++;
                    }
                }
                result.inventory = {
                    usableSats: reserve,
                    reservedSats: reserved,
                    usableVtxos,
                    reservedVtxos,
                };
                if (reserve < config.operatorMinReserveSats)
                    result.blockers.push("operator_reserve_low");
            }
        } catch {
            result.walletSynced = false;
            result.blockers.push("wallet_unavailable");
        }
        if (advertisesShortLife(verified.info))
            result.blockers.push("renewal_threshold_exceeds_vtxo_lifetime");
        result.blockers = [...new Set(result.blockers)];
        return result;
    };

    const refreshNow = (): Promise<RuntimeSafety> => {
        if (stopped) return Promise.resolve(safety());
        if (!pending) {
            pending = timed("runtime.check", check)
                .then((result) => {
                    snapshot = result;
                    return safety();
                })
                .catch(() => {
                    snapshot = closed("runtime_check_failed");
                    return safety();
                })
                .finally(() => {
                    pending = undefined;
                });
        }
        return pending;
    };

    const refresh = (): Promise<RuntimeSafety> => {
        if (!admission) return refreshNow();
        if (!queuedRefresh) {
            queuedRefresh = timed("runtime.refresh.admission", () =>
                Promise.resolve(activeAdmission),
            )
                .then(refreshNow)
                .finally(() => {
                    queuedRefresh = undefined;
                });
        }
        return queuedRefresh;
    };

    let retiring: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
        stopped = true;
        snapshot = closed("runtime_stopped");
        // An in-flight background batch gets one interval, half the shutdown budget, to finish;
        // a hung one can hold the drain no longer.
        retiring ??= setTimeout(() => retire(), config.reconcileIntervalMs);
        retiring.unref?.();
    };

    return {
        providers,
        storage,
        inventoryRead,
        safety,
        pendingCheck: () => pending,
        refresh,
        getChainTip: async () => onchainProvider.getChainTip(),
        getServerUnroll() {
            if (!serverUnrollScript || safety().blockers.length)
                throw new ServiceError(
                    "runtime_unsafe",
                    503,
                    "verified Arkade Service unroll script unavailable",
                );
            return serverUnrollScript;
        },
        get wallet() {
            return wallet;
        },
        stop,
        async withSettlement<T>(
            work: (wallet: Wallet) => Promise<T>,
            guard: SettlementGuard,
        ): Promise<T> {
            if (settlement) throw new Error("proceeds_worker_active");
            await refresh();
            if (settlement || !wallet || stopped) throw new Error("proceeds_wallet_unavailable");
            let release!: () => void;
            settlement = new Promise<void>((resolve) => {
                release = resolve;
            });
            try {
                return await oneSettlement(async () => {
                    if (!wallet || stopped) throw new Error("proceeds_wallet_unavailable");
                    settlementGuard = guard;
                    try {
                        return await work(wallet);
                    } finally {
                        settlementGuard = undefined;
                    }
                });
            } finally {
                settlement = undefined;
                release();
            }
        },
        async assertRecovery() {
            const state = await refresh();
            const blockers = state.blockers.filter((code) => !admissionOnlyBlockers.has(code));
            if (blockers.length) throw new ServiceError("runtime_unsafe", 503, blockers.join(", "));
            return state;
        },
        async assertAdmission() {
            const state = await refresh();
            if (state.blockers.length)
                throw new ServiceError("runtime_unsafe", 503, state.blockers.join(", "));
        },
        async withAdmission<T>(work: (assertCurrent: () => void) => Promise<T>): Promise<T> {
            const previous = admission;
            let release!: () => void;
            const current = new Promise<void>((resolve) => (release = resolve));
            admission = current;
            await timed("runtime.admission.previous", () => Promise.resolve(previous));
            await timed("runtime.admission.refresh", () => Promise.resolve(queuedRefresh));
            activeAdmission = current;
            let active = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => {
                active = false;
                if (admission === current) admission = undefined;
                if (activeAdmission === current) activeAdmission = undefined;
                release();
            };
            try {
                const state = await refreshNow();
                if (state.blockers.length)
                    throw new ServiceError("runtime_unsafe", 503, state.blockers.join(", "));
                const assertCurrent = () => {
                    if (
                        !active ||
                        stopped ||
                        now() < state.checkedAt ||
                        now() - state.checkedAt >= config.reconcileIntervalMs
                    )
                        throw new ServiceError(
                            "runtime_unsafe",
                            503,
                            stopped ? "runtime_stopped" : "runtime_stale",
                        );
                };
                timer = setTimeout(finish, state.checkedAt + config.reconcileIntervalMs - now());
                return await work(assertCurrent);
            } finally {
                if (timer) clearTimeout(timer);
                finish();
            }
        },
        async dispose() {
            stop();
            await admission;
            await pending;
            await settlement;
            await turns;
            clearTimeout(retiring);
            await dropWallet();
        },
    };
}
