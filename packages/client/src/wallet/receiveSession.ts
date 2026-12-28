import type { ExtendedVirtualCoin, IWallet } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import type { HeldWire } from "@arkade-taxi/protocol";
import { TaxiActivityStore, type RememberedTaxi, type TaxiActivity } from "./activity";
import { TaxiClaimQueue, type ClaimQueueSnapshot } from "./claimQueue";
import {
    claimKey,
    createClaimWatch,
    offerKey,
    taxiActivityFromOffer,
    type ClaimPlan,
    type VerifiedClaim,
} from "./claims";
import { collectHeld } from "./collect";
import { boundedFetch, taxiClient, type ArkadeContext } from "./context";
import {
    HeldCollectQueue,
    type HeldCollectStorage,
    type HeldEntry,
    type HeldSnapshot,
} from "./heldCollect";
import {
    rememberConfiguredTaxi,
    senderHeldWatch,
    watchReceiverSession,
    watchSenderHeldSession,
} from "./receiverSession";
import { taxiActivityFromPending, taxiPaymentKey, type PendingDirectTaxi } from "./send";
import { createTaxiInputReservations } from "./taxiInputReservations";
import { isCanonicalTxid, isHttpUrl } from "./wire";

export type ReceiveSessionWallet = Pick<
    IWallet,
    | "getAddress"
    | "identity"
    | "getVtxos"
    | "getSpendableVtxos"
    | "getContractManager"
    | "getArkadeReader"
> & {
    reserveVtxos?: IWallet["reserveVtxos"];
};

export type ReceiveSessionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key"> & {
    readonly length: number;
};

export type ReceiveActivityStore = Pick<
    TaxiActivityStore,
    | "read"
    | "subscribe"
    | "record"
    | "recordRelease"
    | "expectSenderRelease"
    | "confirmSenderReleases"
    | "isReleased"
    | "refresh"
    | "poll"
    | "watch"
>;

export interface ReceiveSessionLocks {
    request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface ReceiveSessionOptions {
    wallet: ReceiveSessionWallet;
    network: string;
    operatorUrl: string;
    signerPubkey: string;
    serverUnrollScript: string;
    context: ArkadeContext;
    storage: ReceiveSessionStorage;
    taxiUrl?: string;
    senderKey?: string;
    active?: boolean;
    automatic?: boolean;
    locks?: ReceiveSessionLocks | null;
    fetch?: typeof fetch;
    pageProtocol?: string;
    getCoins?: () => Promise<ExtendedVirtualCoin[]>;
    getWalletCoins?: () => Promise<readonly { txid: string; vout: number }[]>;
    pending?: () => Promise<PendingDirectTaxi | undefined>;
    reload?: () => void | Promise<void>;
    activity?: ReceiveActivityStore;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    onError?: (error: unknown, message: string) => void;
    onOffer?: (offer: VerifiedClaim) => void;
    onGone?: (key: string) => void;
    onClaimed?: (offer: VerifiedClaim, plan: ClaimPlan, txid: string) => void;
    onForeground?: () => void;
}

export interface ReceiveSessionSnapshot {
    claims: ClaimQueueSnapshot;
    held: HeldSnapshot;
    records: readonly TaxiActivity[];
    taxis: readonly RememberedTaxi[];
}

export interface ReceiveSession {
    snapshot: () => ReceiveSessionSnapshot;
    subscribe: (listener: () => void) => () => void;
    claim: (key: string) => Promise<void>;
    collect: (key: string, shown: HeldEntry) => void;
    remember: (taxi: RememberedTaxi) => boolean;
    setAutomatic: (enabled: boolean) => void;
    setActive: (active: boolean) => void;
    wake: () => void;
    resync: () => void;
    dispose: () => void;
}

const TAXIS_KEY = "receiverTaxis";
const TAXIS_LIMIT = 16;
const RESERVATION_CHECK_MS = 30_000;
const EMPTY_HELD: HeldSnapshot = { held: new Map() };

const isRememberedTaxi = (value: unknown): value is RememberedTaxi => {
    const taxi = value as Partial<RememberedTaxi> | null;
    return (
        typeof taxi?.network === "string" &&
        taxi.network.length > 0 &&
        isHttpUrl(taxi.url) &&
        typeof taxi.operatorKey === "string" &&
        /^[0-9a-f]{64}$/.test(taxi.operatorKey)
    );
};

const readTaxis = (storage: Pick<Storage, "getItem">): RememberedTaxi[] => {
    try {
        const raw = storage.getItem(TAXIS_KEY);
        const stored: unknown = raw === null ? [] : JSON.parse(raw);
        return Array.isArray(stored)
            ? stored.filter(isRememberedTaxi).map(({ network, url, operatorKey }) => ({
                  network,
                  url,
                  operatorKey,
              }))
            : [];
    } catch {
        return [];
    }
};

const sameTaxi = (a: RememberedTaxi, b: RememberedTaxi) =>
    a.network === b.network && a.url === b.url && a.operatorKey === b.operatorKey;

const writeTaxi = (
    storage: Pick<Storage, "getItem" | "setItem">,
    taxi: RememberedTaxi,
    report: (error: unknown, message: string) => void,
): boolean => {
    if (!isRememberedTaxi(taxi)) return false;
    const stored = readTaxis(storage);
    if (stored.some((other) => sameTaxi(other, taxi))) return false;
    try {
        const clean = {
            network: taxi.network,
            url: taxi.url,
            operatorKey: taxi.operatorKey,
        };
        storage.setItem(TAXIS_KEY, JSON.stringify([...stored, clean].slice(-TAXIS_LIMIT)));
        return true;
    } catch (error) {
        report(error, "could not remember the receiver Taxi");
        return false;
    }
};

export interface RememberedTaxiStore {
    read: () => RememberedTaxi[];
    remember: (taxi: RememberedTaxi) => boolean;
}

export const createRememberedTaxiStore = (
    storage: Pick<Storage, "getItem" | "setItem">,
    onError?: (error: unknown, message: string) => void,
): RememberedTaxiStore => ({
    read: () => readTaxis(storage),
    remember: (taxi) =>
        writeTaxi(storage, taxi, onError ?? ((error, message) => console.error(message, error))),
});

const senderKeyOf = async (options: ReceiveSessionOptions): Promise<string> => {
    if (options.senderKey) return options.senderKey;
    return hex.encode(await options.wallet.identity.xOnlyPublicKey());
};

const visible = (): boolean =>
    typeof document === "undefined" || document.visibilityState === "visible";

const hasReservationJournal = (storage: ReceiveSessionStorage, network: string): boolean => {
    const prefix = `taxi-input-reservations:${network}:`;
    for (let i = 0; i < storage.length; i++) {
        if (storage.key(i)?.startsWith(prefix)) return true;
    }
    return false;
};

export const createReceiveSession = (options: ReceiveSessionOptions): ReceiveSession => {
    options.signal?.throwIfAborted();
    const { wallet, network, operatorUrl, storage } = options;
    const fetchImpl = options.fetch ?? boundedFetch;
    const pageProtocol =
        options.pageProtocol ??
        (typeof window !== "undefined" ? window.location.protocol : undefined);
    const locks =
        options.locks !== undefined
            ? options.locks
            : typeof navigator !== "undefined"
              ? (navigator.locks as ReceiveSessionLocks | undefined)
              : undefined;
    const report = (error: unknown, message?: string) => {
        try {
            const text = message ?? "Taxi receive session error";
            (options.onError ?? ((cause, line) => console.error(line, cause)))(error, text);
        } catch {
            // Reporting cannot stop Taxi recovery.
        }
    };
    const activity: ReceiveActivityStore =
        options.activity ??
        new TaxiActivityStore({
            storage,
            client: (url) => taxiClient(url, fetchImpl),
            onError: report,
            pageProtocol,
        });

    let alive = true;
    let active = options.active !== false && alive;
    const current = () => !options.signal?.aborted && options.isCurrent?.() !== false;
    const allowed = () => alive && active && current();
    let automatic = options.automatic !== false;
    let epoch = 0;
    let senderKeyPromise: Promise<string> | undefined;
    const listeners = new Set<() => void>();
    const heldUpdates = new Map<string, HeldEntry[]>();
    let collector: HeldCollectQueue | undefined;
    let collectorStarting: Promise<void> | undefined;
    let stopActivityWatch = () => {};
    let stopConfigured = () => {};
    let stopReceiverWatch = () => {};
    let stopSenderWatch = () => {};
    let lastSenderKey: string | undefined;
    let receiverGeneration = 0;
    let foreground: (() => void) | undefined;
    let reservationTimer: ReturnType<typeof setInterval> | undefined;
    let confirmation: "idle" | "reading" | "queued" = "idle";

    const senderKey = () => {
        senderKeyPromise ??= Promise.resolve()
            .then(() => senderKeyOf(options))
            .catch((error) => {
                senderKeyPromise = undefined;
                throw error;
            });
        return senderKeyPromise;
    };

    const coordinate = locks
        ? async (run: () => Promise<void>): Promise<void> => {
              const key = await senderKey();
              await locks.request(taxiPaymentKey(network, key), run);
          }
        : undefined;

    const getCoins = async (): Promise<ExtendedVirtualCoin[]> => {
        if (options.getCoins) return options.getCoins();
        const [coins, pending] = await Promise.all([
            wallet.getSpendableVtxos({
                withRecoverable: false,
                genericallySpendableOnly: true,
            }),
            options.pending ? options.pending() : Promise.resolve(undefined),
        ]);
        const held = new Set(
            pending?.record.attempt?.senderInputs?.map(({ txid, vout }) => `${txid}:${vout}`) ?? [],
        );
        return coins.filter((coin) => !held.has(`${coin.txid}:${coin.vout}`));
    };

    const walletCoins = async (): Promise<readonly { txid: string; vout: number }[]> => {
        if (options.getWalletCoins) return options.getWalletCoins();
        return wallet.getVtxos({ withRecoverable: false });
    };

    const reload = async (): Promise<void> => {
        try {
            await options.reload?.();
        } catch (error) {
            report(error, "could not reload the wallet after a Taxi transfer");
        }
    };

    const reservations = createTaxiInputReservations({ storage, onError: report });

    const queue = new TaxiClaimQueue({
        identity: wallet.identity,
        automatic,
        allowed,
        getCoins,
        coordinate,
        reserve: coordinate
            ? (offer, plan) => reservations.reserveClaim(wallet, network, operatorUrl, offer, plan)
            : undefined,
        reload,
        recordClaim: (offer, plan, txid) => {
            if (!current()) return;
            try {
                activity.record({
                    ...taxiActivityFromOffer(offer),
                    state: plan.kind === "purchase" ? "purchased" : "recycled",
                    ...(isCanonicalTxid(txid) ? { claimTxid: txid } : {}),
                    updatedAt: Math.floor(Date.now() / 1000),
                });
            } catch (error) {
                report(error, `could not record Taxi claim ${offerKey(offer)}`);
            } finally {
                try {
                    options.onClaimed?.(offer, plan, txid);
                } catch (error) {
                    report(error, "Taxi claim UI callback failed");
                }
                publish();
            }
        },
        onError: (error, key) => report(error, `claiming Taxi transfer ${key} failed`),
    });
    queue.setActive(active && alive);

    let state: ReceiveSessionSnapshot = {
        claims: queue.snapshot(),
        held: EMPTY_HELD,
        records: activity.read(network),
        taxis: readTaxis(storage),
    };

    const authorized = (wanted = epoch) => wanted === epoch && allowed();

    const publish = () => {
        if (!alive) return;
        state = {
            claims: queue.snapshot(),
            held: collector?.snapshot() ?? EMPTY_HELD,
            records: activity.read(network),
            taxis: readTaxis(storage),
        };
        for (const listener of listeners) listener();
    };

    const setHeld = (url: string, entries: readonly HeldEntry[]) => {
        const next = [...entries];
        heldUpdates.set(url, next);
        collector?.update(url, next);
    };

    const confirmReleases = () => {
        if (!authorized()) return;
        if (confirmation !== "idle") {
            confirmation = "queued";
            return;
        }
        if (!activity.read(network).some((r) => r.expectedReleaseTxid && !r.releaseTxid)) return;
        const wanted = epoch;
        confirmation = "reading";
        Promise.resolve()
            .then(walletCoins)
            .then((coins) => {
                if (authorized(wanted)) {
                    activity.confirmSenderReleases(network, coins);
                    collector?.wake();
                }
            })
            .catch((error) => {
                if (authorized(wanted)) report(error, "could not confirm Taxi returns");
            })
            .finally(() => {
                if (wanted !== epoch) return;
                const queued = confirmation === "queued";
                confirmation = "idle";
                if (queued) confirmReleases();
            });
    };

    const startCollector = () => {
        if (collector || collectorStarting || !locks || !network || !URL.canParse(operatorUrl))
            return;
        collectorStarting = senderKey()
            .then((key) => {
                if (!alive) return;
                const operator = new URL(operatorUrl);
                const scope = `${network}:${operator.origin}${operator.pathname.replace(/\/$/, "")}:${key}`;
                const scopedStorage: HeldCollectStorage = {
                    getItem: (name) => storage.getItem(`${name}:${scope}`) ?? storage.getItem(name),
                    setItem: (name, value) => storage.setItem(`${name}:${scope}`, value),
                };
                const next = new HeldCollectQueue({
                    storage: scopedStorage,
                    identity: wallet.identity,
                    allowed,
                    getCoins,
                    findCoin: async (outpoint) => {
                        const at = (coin: { txid: string; vout: number }) =>
                            coin.txid === outpoint.txid && coin.vout === outpoint.vout;
                        const found = (await wallet.getVtxos({ withRecoverable: false })).find(at);
                        if (!found || found.operatorKeyTweaks) return found;
                        const stored = await wallet
                            .getContractManager()
                            .then((manager) => manager.getStoredContractsWithVtxos())
                            .catch((error) => {
                                report(
                                    error,
                                    "resuming a Taxi collect without the operator key tweaks its coin may need",
                                );
                                return [];
                            });
                        const tweaks = stored
                            .flatMap(({ vtxos }) => vtxos)
                            .find(at)?.operatorKeyTweaks;
                        return tweaks ? { ...found, operatorKeyTweaks: tweaks } : found;
                    },
                    coordinate: coordinate!,
                    reservations: reservations.collectReservations(wallet, network, operatorUrl),
                    collect: (url, entry, coin, identity) =>
                        collectHeld({
                            client: taxiClient(url, fetchImpl),
                            held: entry,
                            coin,
                            identity,
                            beforeSubmit: (txid) => {
                                if (!current()) throw new Error("Taxi wallet changed");
                                activity.expectSenderRelease(network, url, entry, txid);
                            },
                        }),
                    collected: (key) => {
                        try {
                            return activity.isReleased(network, key);
                        } catch (error) {
                            report(error, "could not read Taxi release state");
                            return false;
                        }
                    },
                    onCollected: (url, entry, txid) => {
                        if (!current()) return;
                        if (entry.owner === "receiver") {
                            activity.recordRelease(network, url, entry, txid);
                        }
                        void reload();
                    },
                    onError: (error, key) =>
                        report(error, `collecting Taxi transfer ${key} failed`),
                });
                next.setActive(active && alive);
                collector = next;
                next.subscribe(publish);
                for (const [url, entries] of heldUpdates) next.update(url, entries);
                next.wake();
                publish();
            })
            .catch((error) => {
                if (alive) report(error, "could not start Taxi held collection");
            })
            .finally(() => {
                collectorStarting = undefined;
            });
    };

    const createWatch = (
        receiverAddresses: readonly string[],
        senderKeyValue?: string,
        taxis = readTaxis(storage).filter((taxi) => taxi.network === network),
    ) =>
        createClaimWatch({
            context: options.context,
            network,
            arkdUrl: operatorUrl,
            serverUnrollScript: options.serverUnrollScript,
            fetch: fetchImpl,
            taxis,
            receiverAddresses,
            senderKey: senderKeyValue,
            initialOffers: queue.snapshot().offers,
            onOffer: (offer) => {
                if (!alive || !active) return;
                try {
                    activity.record(taxiActivityFromOffer(offer));
                } catch (error) {
                    report(error, "could not record Taxi delivery");
                }
                queue.offer(offer);
                try {
                    options.onOffer?.(offer);
                } catch (error) {
                    report(error, "Taxi offer UI callback failed");
                }
                publish();
            },
            onGone: (key) => {
                if (!alive || !active) return;
                queue.withdraw(key);
                try {
                    options.onGone?.(key);
                } catch (error) {
                    report(error, "Taxi withdrawal UI callback failed");
                }
                const record = activity
                    .read(network)
                    .find(
                        (candidate) =>
                            candidate.role === "receiver" &&
                            claimKey(candidate.taxiUrl, candidate.transferId) === key,
                    );
                if (record)
                    Promise.resolve()
                        .then(() => activity.refresh(record))
                        .catch((error) => {
                            if (alive) report(error, `could not re-read ${key}`);
                        });
                publish();
            },
            onHeld: setHeld,
            onError: report,
        });

    const stopReceiver = () => {
        receiverGeneration++;
        stopReceiverWatch();
        stopReceiverWatch = () => {};
    };

    const syncReceiverWatch = (wanted = epoch) => {
        stopReceiver();
        if (!authorized(wanted)) return;
        const taxis = readTaxis(storage).filter((taxi) => taxi.network === network);
        if (!taxis.length) return;
        const generation = receiverGeneration;
        const stop = watchReceiverSession({
            network,
            wallet,
            createWatch: (addresses, senderKeyValue) =>
                createWatch(addresses, senderKeyValue, taxis),
            readActivity: (net) => activity.read(net),
            recordRelease: (net, url, entry: HeldWire, txid) =>
                activity.recordRelease(net, url, entry, txid),
            onHeld: setHeld,
            onError: report,
        });
        if (generation !== receiverGeneration || !authorized(wanted)) stop();
        else stopReceiverWatch = stop;
    };

    const stopSender = () => {
        lastSenderKey = undefined;
        stopSenderWatch();
        stopSenderWatch = () => {};
    };

    const syncSenderWatch = (wanted = epoch) => {
        if (!authorized(wanted)) return;
        const remembered = readTaxis(storage)
            .filter((taxi) => taxi.network === network)
            .map((taxi) => taxi.url);
        const found = senderHeldWatch(activity.read(network), remembered);
        if (found.key === lastSenderKey) return;
        stopSender();
        lastSenderKey = found.key;
        if (!found.urls.length) return;
        stopSenderWatch = watchSenderHeldSession({
            network,
            urls: found.urls,
            wallet,
            createWatch: (url, senderKeyValue) =>
                createClaimWatch({
                    context: options.context,
                    network,
                    arkdUrl: operatorUrl,
                    serverUnrollScript: options.serverUnrollScript,
                    fetch: fetchImpl,
                    taxis: [{ network, url, operatorKey: "" }],
                    receiverAddresses: [],
                    senderKey: senderKeyValue,
                    onOffer: () => {},
                    onGone: () => {},
                    onError: report,
                }),
            readActivity: (net) => activity.read(net),
            recordRelease: (net, url, entry: HeldWire, txid) =>
                activity.recordRelease(net, url, entry, txid),
            onHeld: setHeld,
            onError: report,
        });
    };

    const reconcile = async (): Promise<void> => {
        if (!locks || !active || !alive || !hasReservationJournal(storage, network)) return;
        await coordinate!(() => reservations.reconcile(wallet, network, operatorUrl));
    };

    const poll = async (wanted = epoch): Promise<void> => {
        if (!authorized(wanted) || !visible()) return;
        await Promise.all([
            Promise.resolve()
                .then(() => activity.poll(network, pageProtocol))
                .catch((error) => {
                    if (authorized(wanted)) report(error, "could not read Taxi transfers");
                }),
            reconcile().catch((error) => {
                if (authorized(wanted))
                    report(error, "could not reconcile Taxi input reservations");
            }),
        ]);
    };

    const bootstrapPending = (wanted: number) => {
        const run = async () => {
            try {
                const pending = await Promise.resolve().then(() => options.pending?.());
                if (!authorized(wanted)) return;
                if (pending) {
                    const createdAt =
                        pending.record.attempt?.quote.expiresAt ?? Math.floor(Date.now() / 1000);
                    activity.record(taxiActivityFromPending(pending.record, createdAt));
                }
            } catch (error) {
                if (authorized(wanted)) report(error, "could not read the pending Taxi payment");
            } finally {
                if (authorized(wanted)) await poll(wanted);
            }
        };
        void run();
    };

    const stopLifecycle = () => {
        epoch++;
        confirmation = "idle";
        stopActivityWatch();
        stopActivityWatch = () => {};
        stopConfigured();
        stopConfigured = () => {};
        stopReceiver();
        stopSender();
        if (reservationTimer !== undefined) {
            clearInterval(reservationTimer);
            reservationTimer = undefined;
        }
        if (foreground) {
            if (typeof window !== "undefined") window.removeEventListener("focus", foreground);
            if (typeof document !== "undefined")
                document.removeEventListener("visibilitychange", foreground);
            foreground = undefined;
        }
        queue.setActive(false);
        collector?.setActive(false);
    };

    const startLifecycle = () => {
        const wanted = ++epoch;
        queue.setActive(true);
        collector?.setActive(true);
        stopActivityWatch =
            activity.watch(network, pageProtocol === undefined ? undefined : { pageProtocol }) ??
            (() => {});
        if (options.taxiUrl) {
            stopConfigured = rememberConfiguredTaxi({
                network,
                url: options.taxiUrl,
                signerPubkey: options.signerPubkey,
                remembered: readTaxis(storage),
                info: () => taxiClient(options.taxiUrl!, fetchImpl).info(),
                remember: (taxi) => {
                    if (!authorized(wanted) || !writeTaxi(storage, taxi, report)) return;
                    syncReceiverWatch(wanted);
                    syncSenderWatch(wanted);
                    publish();
                },
                onError: report,
            });
        }
        syncReceiverWatch(wanted);
        syncSenderWatch(wanted);
        foreground = () => {
            if (!authorized(wanted) || !visible()) return;
            try {
                options.onForeground?.();
            } catch (error) {
                report(error, "Taxi foreground callback failed");
            }
            queue.wake();
            collector?.wake();
            void poll(wanted);
        };
        if (typeof window !== "undefined") window.addEventListener("focus", foreground);
        if (typeof document !== "undefined")
            document.addEventListener("visibilitychange", foreground);
        reservationTimer = setInterval(() => {
            if (!authorized(wanted) || !visible()) return;
            reconcile().catch((error) => {
                if (authorized(wanted))
                    report(error, "could not reconcile Taxi input reservations");
            });
        }, RESERVATION_CHECK_MS);
        bootstrapPending(wanted);
        startCollector();
        confirmReleases();
        publish();
    };

    if (active) startLifecycle();

    const unsubscribeQueue = queue.subscribe(publish);
    const unsubscribeActivity = activity.subscribe(() => {
        if (!alive) return;
        if (active) syncSenderWatch();
        confirmReleases();
        collector?.wake();
        publish();
    });
    const onAbort = () => dispose();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    startCollector();

    function setActive(nextActive: boolean) {
        if (!alive || active === nextActive) return;
        active = nextActive;
        if (active) startLifecycle();
        else stopLifecycle();
    }

    function wake() {
        if (!alive) return;
        queue.wake();
        collector?.wake();
        confirmReleases();
    }

    function resync() {
        if (!authorized()) return;
        syncReceiverWatch();
        syncSenderWatch();
        queue.wake();
        collector?.wake();
        confirmReleases();
    }

    function remember(taxi: RememberedTaxi): boolean {
        if (!alive || !current() || !writeTaxi(storage, taxi, report)) return false;
        if (active) {
            syncReceiverWatch();
            syncSenderWatch();
        }
        publish();
        return true;
    }

    function dispose() {
        if (!alive) return;
        alive = false;
        active = false;
        epoch++;
        options.signal?.removeEventListener("abort", onAbort);
        stopLifecycle();
        unsubscribeQueue();
        unsubscribeActivity();
        queue.dispose();
        collector?.dispose();
        listeners.clear();
    }

    return {
        snapshot: () => state,
        subscribe: (listener) => {
            if (!alive) return () => {};
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        claim: (key) => queue.claim(key),
        collect: (key, shown) => collector?.collect(key, shown),
        remember,
        setAutomatic: (enabled) => {
            if (!alive) return;
            automatic = enabled;
            queue.setAutomatic(enabled);
            publish();
        },
        setActive,
        wake,
        resync,
        dispose,
    };
};
