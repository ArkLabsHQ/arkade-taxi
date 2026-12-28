import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArkAddress, toXOnlySignerHex } from "@arkade-os/sdk";
import type { HeldWire } from "@arkade-taxi/protocol";
import { CovenantSpendBusyError } from "../../src/index";
import {
    claimKey,
    createTaxiWallet,
    offerKey,
    type ArkadeContext,
    type ClaimWatch,
    type PendingDirectTaxi,
    type ReceiveActivityStore,
    type ReceiveSessionLocks,
    type ReceiverClaim,
    type RememberedTaxi,
    type TaxiActivity,
} from "../../src/wallet/index";
import { createReceiveSession, createRememberedTaxiStore } from "../../src/wallet/receiveSession";

const TAXI = "https://taxi.example";
const PAYEE = "https://payee.example";
const OPERATOR = "02".repeat(32);
const SERVER = new Uint8Array(32).fill(0xaa);
const SENDER = "07".repeat(32);
const SIGNER = `02${"11".repeat(32)}`;
const SERVER_KEY = toXOnlySignerHex(SIGNER);
const CONTEXT: ArkadeContext = {
    serverKey: SERVER,
    hrp: "ark",
    dust: 330n,
    vtxoMinAmount: 1n,
    locktimeDomain: "time",
    clock: async () => 1_000n,
};
const OWN = new ArkAddress(SERVER, new Uint8Array(32).fill(1), CONTEXT.hrp).encode();
const RENEWAL = new ArkAddress(SERVER, new Uint8Array(32).fill(2), CONTEXT.hrp).encode();
const REMEMBERED: RememberedTaxi = { network: "regtest", url: TAXI, operatorKey: OPERATOR };
const CLAIM_TXID = "33".repeat(32);
const CLAIM = {
    transferId: "t1",
    receiverAddress: OWN,
    state: "locked",
    claimable: true,
    updatedAt: 1,
    claim: {
        params: {
            operatorKey: OPERATOR,
            receiverKey: "11".repeat(32),
            dust: "330",
            paymentSats: "100",
            topup: "330",
        },
        outpoint: { txid: "22".repeat(32), vout: 0 },
    },
} as unknown as ReceiverClaim;
const SENDER_HELD: TaxiActivity = {
    role: "sender",
    network: "regtest",
    taxiUrl: PAYEE,
    transferId: "t7",
    units: "100",
    state: "recovered",
    createdAt: 1,
    updatedAt: 1,
};
const PENDING_RECORD = {
    network: "regtest",
    senderKey: SENDER,
    taxiUrl: TAXI,
    operatorKey: OPERATOR,
    transferId: "pending",
    expectedTxid: "44".repeat(32),
    expectedVout: 0,
    mode: "recycle",
    receiverAddress: OWN,
    assetAmount: "100",
} as const;

const control = vi.hoisted(() => ({
    creates: [] as {
        taxis: readonly RememberedTaxi[];
        receiverAddresses: readonly string[];
        senderKey?: string;
    }[],
    streams: [] as {
        url: string;
        closed: boolean;
        snapshot: () => void;
    }[],
    claims: [] as unknown[],
    held: undefined as HeldWire[] | undefined,
    autoSnapshot: true,
    purchaseCalls: 0,
    purchaseError: null as unknown,
    purchaseResult: "33".repeat(32) as string | Promise<string>,
    taxiInfo: { serverKey: "", operatorKey: "" },
}));

vi.mock("../../src/wallet/claims", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/wallet/claims")>();
    return {
        ...actual,
        createClaimWatch: (args: Parameters<typeof actual.createClaimWatch>[0]): ClaimWatch => {
            control.creates.push({
                taxis: args.taxis,
                receiverAddresses: args.receiverAddresses,
                senderKey: args.senderKey,
            });
            return {
                ...args,
                trust: {
                    serverKey: args.context.serverKey,
                    hrp: args.context.hrp,
                    vtxoMinAmount: args.context.vtxoMinAmount,
                },
                spendConfig: async () => ({}) as never,
                clientFor: (url: string) =>
                    ({
                        subscribeClaims: ({
                            receiverAddresses,
                            senderKeys,
                            onSnapshot,
                            onChanged,
                        }: Parameters<
                            NonNullable<ReturnType<ClaimWatch["clientFor"]>>["subscribeClaims"]
                        >[0]) => {
                            const stream = {
                                url,
                                closed: false,
                                snapshot: () =>
                                    onSnapshot({
                                        claims: control.claims as ReceiverClaim[],
                                        ...(control.held ? { held: control.held } : {}),
                                    }),
                            };
                            control.streams.push(stream);
                            if (control.autoSnapshot) queueMicrotask(stream.snapshot);
                            void receiverAddresses;
                            void senderKeys;
                            void onChanged;
                            return () => {
                                stream.closed = true;
                            };
                        },
                        verifyIncomingClaim: async () => ({}) as never,
                        purchase: async () => {
                            control.purchaseCalls++;
                            if (control.purchaseError) {
                                const error = control.purchaseError;
                                control.purchaseError = null;
                                throw error;
                            }
                            return control.purchaseResult;
                        },
                    }) as never,
            };
        },
    };
});

vi.mock("../../src/wallet/context", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/wallet/context")>();
    return {
        ...actual,
        taxiClient: (() => ({
            info: async () => control.taxiInfo,
        })) as unknown as typeof actual.taxiClient,
    };
});

const memoryStorage = (initial: Record<string, string> = {}) => {
    const values = new Map(Object.entries(initial));
    return {
        get length() {
            return values.size;
        },
        key: (index: number) => [...values.keys()][index] ?? null,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
    };
};

const fakeActivity = (over: Partial<ReceiveActivityStore> = {}) => {
    const listeners = new Set<() => void>();
    const store: ReceiveActivityStore = {
        read: vi.fn(() => []),
        subscribe: vi.fn((listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        record: vi.fn(),
        recordRelease: vi.fn(),
        expectSenderRelease: vi.fn(),
        confirmSenderReleases: vi.fn(),
        isReleased: vi.fn(() => false),
        refresh: vi.fn(async () => {}),
        poll: vi.fn(async () => {}),
        watch: vi.fn(() => () => {}),
        ...over,
    };
    return {
        store,
        notify: () => listeners.forEach((listener) => listener()),
    };
};

const fakeLocks = (): ReceiveSessionLocks & { names: string[] } => {
    let tail: Promise<void> = Promise.resolve();
    const names: string[] = [];
    return {
        names,
        request: async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
            names.push(name);
            const result = tail.then(callback);
            tail = result.then(
                () => undefined,
                () => undefined,
            );
            return result;
        },
    };
};

const wallet = (over: Record<string, unknown> = {}) =>
    ({
        identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
        getAddress: async () => OWN,
        getVtxos: async () => [],
        getSpendableVtxos: async () => [],
        getArkadeReader: async () => ({
            getVtxos: async () => ({ vtxos: [] }),
            getVirtualTxs: async () => ({ txs: [] }),
        }),
        getContractManager: async () => ({
            getContracts: async () => [],
            getStoredContractsWithVtxos: async () => [],
        }),
        reserveVtxos: async () => ({ release: async () => {} }),
        ...over,
    }) as never;

const options = (over: Record<string, unknown> = {}) => ({
    wallet: wallet(),
    network: "regtest",
    operatorUrl: "https://arkd.example",
    signerPubkey: SIGNER,
    serverUnrollScript: "00",
    context: CONTEXT,
    storage: memoryStorage(),
    senderKey: SENDER,
    onError: vi.fn(),
    ...over,
});

beforeEach(() => {
    control.creates = [];
    control.streams = [];
    control.claims = [];
    control.held = undefined;
    control.autoSnapshot = true;
    control.purchaseCalls = 0;
    control.purchaseError = null;
    control.purchaseResult = CLAIM_TXID;
    control.taxiInfo = { serverKey: SERVER_KEY, operatorKey: OPERATOR };
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("receive session", () => {
    it("auto-claims free remembered deliveries under the shared lock and tears down its streams", async () => {
        const stopActivityWatch = vi.fn();
        const activity = fakeActivity({
            read: vi.fn(() => [SENDER_HELD]),
            watch: vi.fn(() => stopActivityWatch),
        });
        const locks = fakeLocks();
        control.claims = [CLAIM];
        const onClaimed = vi.fn();
        const reload = vi.fn(async () => {});
        const session = createReceiveSession(
            options({
                storage: memoryStorage({
                    receiverTaxis: JSON.stringify([REMEMBERED]),
                }),
                activity: activity.store,
                locks,
                onClaimed,
                reload,
            }),
        );

        await vi.waitFor(() => expect(control.purchaseCalls).toBe(1));
        expect(
            control.creates.some(
                ({ taxis, receiverAddresses }) =>
                    receiverAddresses.includes(OWN) &&
                    taxis.some(
                        (taxi) =>
                            taxi.url === TAXI &&
                            taxi.operatorKey === OPERATOR &&
                            taxi.network === "regtest",
                    ),
            ),
        ).toBe(true);
        expect(control.creates).toContainEqual({
            taxis: [{ network: "regtest", url: PAYEE, operatorKey: "" }],
            receiverAddresses: [],
            senderKey: SENDER,
        });
        expect(new Set(locks.names)).toEqual(new Set([`directTaxiPending:regtest:${SENDER}`]));
        expect(activity.store.record).toHaveBeenCalledWith(
            expect.objectContaining({
                role: "receiver",
                transferId: "t1",
                state: "purchased",
                claimTxid: CLAIM_TXID,
            }),
        );
        expect(onClaimed).toHaveBeenCalledWith(
            expect.objectContaining({ claim: expect.objectContaining({ transferId: "t1" }) }),
            expect.objectContaining({ kind: "purchase" }),
            CLAIM_TXID,
        );
        expect(reload).toHaveBeenCalledOnce();
        expect(session.snapshot().claims.offers).toEqual([]);
        await vi.waitFor(() => expect(activity.store.poll).toHaveBeenCalledOnce());

        session.dispose();
        expect(control.streams.every(({ closed }) => closed)).toBe(true);
        expect(stopActivityWatch).toHaveBeenCalledOnce();
    });

    it("stays idle until activated, stops on deactivation, and cannot restart after disposal", async () => {
        const stopWatch = vi.fn();
        const activity = fakeActivity({ watch: vi.fn(() => stopWatch) });
        const pending = vi.fn(async () => undefined);
        const session = createReceiveSession(
            options({
                storage: memoryStorage({
                    receiverTaxis: JSON.stringify([REMEMBERED]),
                }),
                activity: activity.store,
                pending,
                locks: fakeLocks(),
                active: false,
            }),
        );

        expect(activity.store.watch).not.toHaveBeenCalled();
        expect(activity.store.poll).not.toHaveBeenCalled();
        expect(pending).not.toHaveBeenCalled();
        expect(control.creates).toHaveLength(0);
        expect(control.streams).toHaveLength(0);
        expect(session.snapshot().taxis).toEqual([REMEMBERED]);

        session.setActive(true);
        await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
        expect(activity.store.watch).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(control.streams).toHaveLength(1));

        session.setActive(false);
        expect(stopWatch).toHaveBeenCalledOnce();
        expect(control.streams.every(({ closed }) => closed)).toBe(true);

        session.setActive(true);
        await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(control.streams).toHaveLength(2));
        expect(control.streams[1]!.closed).toBe(false);

        session.dispose();
        expect(stopWatch).toHaveBeenCalledTimes(2);
        expect(control.streams.every(({ closed }) => closed)).toBe(true);

        session.setActive(true);
        session.wake();
        session.resync();
        const listener = vi.fn();
        session.subscribe(listener);
        activity.notify();
        await new Promise((resolve) => setImmediate(resolve));
        expect(activity.store.watch).toHaveBeenCalledTimes(2);
        expect(pending).toHaveBeenCalledTimes(2);
        expect(control.streams).toHaveLength(2);
        expect(listener).not.toHaveBeenCalled();
        expect(session.remember(REMEMBERED)).toBe(false);
    });

    it("rejects a pre-aborted signal before creating subscriptions or work", () => {
        const reason = new Error("already stopped");
        const controller = new AbortController();
        controller.abort(reason);
        const activity = fakeActivity();
        const pending = vi.fn(async () => undefined);
        const locks = fakeLocks();

        expect(() =>
            createReceiveSession(
                options({
                    signal: controller.signal,
                    activity: activity.store,
                    pending,
                    locks,
                }),
            ),
        ).toThrow(reason);
        expect(activity.store.read).not.toHaveBeenCalled();
        expect(activity.store.subscribe).not.toHaveBeenCalled();
        expect(activity.store.watch).not.toHaveBeenCalled();
        expect(pending).not.toHaveBeenCalled();
        expect(locks.names).toEqual([]);
        expect(control.creates).toHaveLength(0);
        expect(control.streams).toHaveLength(0);
    });

    it("reopens the receiver watch when a newly settled renewal contract appears", async () => {
        let rows: unknown[] = [];
        const activity = fakeActivity();
        const session = createReceiveSession(
            options({
                wallet: wallet({
                    getContractManager: async () => ({
                        getContracts: async () => rows,
                        getStoredContractsWithVtxos: async () => [],
                    }),
                }),
                storage: memoryStorage({
                    receiverTaxis: JSON.stringify([REMEMBERED]),
                }),
                activity: activity.store,
                locks: fakeLocks(),
            }),
        );
        await vi.waitFor(() => expect(control.creates).toHaveLength(1));
        expect(control.creates[0]!.receiverAddresses).toEqual([OWN]);

        rows = [{ type: "executor", params: { template: "renewal" }, address: RENEWAL }];
        session.resync();
        await vi.waitFor(() =>
            expect(
                control.creates.some(({ receiverAddresses }) =>
                    receiverAddresses.includes(RENEWAL),
                ),
            ).toBe(true),
        );
        session.dispose();
    });

    it("skips taking the payment lock to reconcile when no local reservation journal exists", async () => {
        const locks = fakeLocks();
        const activity = fakeActivity();
        const session = createReceiveSession(options({ activity: activity.store, locks }));
        await vi.waitFor(() => expect(activity.store.poll).toHaveBeenCalledOnce());
        expect(locks.names).toEqual([]);
        session.dispose();
    });

    it("takes the payment lock to reconcile a local reservation journal", async () => {
        const locks = fakeLocks();
        const activity = fakeActivity();
        const session = createReceiveSession(
            options({
                activity: activity.store,
                locks,
                storage: memoryStorage({
                    [`taxi-input-reservations:regtest:https://arkd.example:${SENDER}`]: "[]",
                }),
            }),
        );
        await vi.waitFor(() =>
            expect(locks.names).toEqual([`directTaxiPending:regtest:${SENDER}`]),
        );
        session.dispose();
    });

    it("refreshes open transfers once on foreground and notifies the view", async () => {
        const windowTarget = new EventTarget();
        const documentTarget = Object.assign(new EventTarget(), {
            visibilityState: "visible",
        });
        vi.stubGlobal("window", windowTarget);
        vi.stubGlobal("document", documentTarget);
        const activity = fakeActivity();
        const onForeground = vi.fn();
        const session = createReceiveSession(
            options({
                activity: activity.store,
                locks: null,
                pageProtocol: "https:",
                onForeground,
            }),
        );
        await vi.waitFor(() => expect(activity.store.poll).toHaveBeenCalledOnce());
        vi.mocked(activity.store.poll).mockClear();
        windowTarget.dispatchEvent(new Event("focus"));
        await vi.waitFor(() => expect(onForeground).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(activity.store.poll).toHaveBeenCalledOnce());
        session.dispose();
    });

    it("keeps paid or disabled automatic claims for a manual confirmation", async () => {
        const activity = fakeActivity();
        const locks = fakeLocks();
        control.claims = [CLAIM];
        const session = createReceiveSession(
            options({
                storage: memoryStorage({
                    receiverTaxis: JSON.stringify([REMEMBERED]),
                }),
                activity: activity.store,
                locks,
                automatic: false,
            }),
        );

        await vi.waitFor(() => expect(session.snapshot().claims.offers).toHaveLength(1));
        expect(control.purchaseCalls).toBe(0);
        const offered = session.snapshot().claims.offers[0]!;
        await session.claim(offerKey(offered));
        expect(control.purchaseCalls).toBe(1);
        expect(new Set(locks.names)).toEqual(new Set([`directTaxiPending:regtest:${SENDER}`]));
        session.dispose();
    });

    it("drops late offers, withdrawals and releases after a peer replaces the wallet", async () => {
        const activity = fakeActivity();
        const onOffer = vi.fn();
        const onGone = vi.fn();
        control.claims = [CLAIM];
        let current = true;
        const session = createReceiveSession(
            options({
                storage: memoryStorage({ receiverTaxis: JSON.stringify([REMEMBERED]) }),
                activity: activity.store,
                isCurrent: () => current,
                automatic: false,
                onOffer,
                onGone,
            }),
        );
        try {
            await vi.waitFor(() => expect(onOffer).toHaveBeenCalledOnce());
            const stream = control.streams[0]!;
            control.claims.push({ ...CLAIM, transferId: "t2" });
            stream.snapshot();
            current = false;
            control.claims = [];
            control.held = [
                {
                    transferId: CLAIM.transferId,
                    owner: "receiver",
                    ownerKey: SENDER,
                    receiverAddress: OWN,
                    state: "released",
                    releaseTxid: CLAIM_TXID,
                    owedSats: "100",
                    fareSats: "0",
                    neededSats: "500",
                    collectable: false,
                    expiresAt: 2_000_000_000,
                    updatedAt: 2,
                },
            ];
            vi.mocked(activity.store.record).mockClear();
            onOffer.mockClear();
            await new Promise((resolve) => setImmediate(resolve));
            stream.snapshot();
            expect.soft(activity.store.record).not.toHaveBeenCalled();
            expect.soft(onOffer).not.toHaveBeenCalled();
            expect.soft(onGone).not.toHaveBeenCalled();
            expect(activity.store.recordRelease).not.toHaveBeenCalled();
        } finally {
            session.dispose();
        }
    });

    it.each(["abort", "peer"])("drops a claim settled after %s reset", async (how) => {
        const activity = fakeActivity();
        const reset = new AbortController();
        let current = true;
        const onClaimed = vi.fn();
        control.claims = [CLAIM];
        let settle!: (txid: string) => void;
        control.purchaseResult = new Promise((resolve) => (settle = resolve));
        const session = createReceiveSession(
            options({
                storage: memoryStorage({ receiverTaxis: JSON.stringify([REMEMBERED]) }),
                activity: activity.store,
                locks: fakeLocks(),
                signal: reset.signal,
                isCurrent: () => current,
                automatic: false,
                onClaimed,
            }),
        );
        await vi.waitFor(() => expect(session.snapshot().claims.offers).toHaveLength(1));
        const pending = session.claim(offerKey(session.snapshot().claims.offers[0]!));
        await vi.waitFor(() => expect(control.purchaseCalls).toBe(1));
        if (how === "abort") reset.abort();
        else current = false;
        vi.mocked(activity.store.record).mockClear();
        settle(CLAIM_TXID);
        await pending;
        expect(activity.store.record).not.toHaveBeenCalled();
        expect(onClaimed).not.toHaveBeenCalled();
        session.dispose();
    });

    it("keeps a busy claim offered and unspent so the user can retry", async () => {
        const activity = fakeActivity();
        const locks = fakeLocks();
        control.claims = [CLAIM];
        control.purchaseError = new CovenantSpendBusyError(
            [`${"22".repeat(32)}:0`],
            new Error("already registered"),
        );
        const session = createReceiveSession(
            options({
                storage: memoryStorage({
                    receiverTaxis: JSON.stringify([REMEMBERED]),
                }),
                activity: activity.store,
                locks,
                automatic: false,
            }),
        );

        await vi.waitFor(() => expect(session.snapshot().claims.offers).toHaveLength(1));
        const offered = session.snapshot().claims.offers[0]!;
        const key = offerKey(offered);
        await session.claim(key);
        expect(session.snapshot().claims.errors.get(key)).toBeInstanceOf(CovenantSpendBusyError);
        expect(session.snapshot().claims.spent.has(key)).toBe(false);
        expect(session.snapshot().claims.offers).toEqual([offered]);

        await session.claim(key);
        expect(control.purchaseCalls).toBe(2);
        await vi.waitFor(() => expect(session.snapshot().claims.offers).toEqual([]));
        session.dispose();
    });

    it("does not auto-claim without Web Locks but still permits an explicit purchase", async () => {
        const activity = fakeActivity();
        control.claims = [CLAIM];
        const session = createReceiveSession(
            options({
                storage: memoryStorage({
                    receiverTaxis: JSON.stringify([REMEMBERED]),
                }),
                activity: activity.store,
                locks: null,
            }),
        );

        await vi.waitFor(() => expect(session.snapshot().claims.offers).toHaveLength(1));
        expect(control.purchaseCalls).toBe(0);
        await session.claim(offerKey(session.snapshot().claims.offers[0]!));
        expect(control.purchaseCalls).toBe(1);
        session.dispose();
    });

    it("verifies and remembers a configured Taxi before opening its receiver watch", async () => {
        const activity = fakeActivity();
        const storage = memoryStorage();
        const session = createReceiveSession(
            options({
                storage,
                activity: activity.store,
                taxiUrl: TAXI,
            }),
        );

        await vi.waitFor(() => expect(session.snapshot().taxis).toEqual([REMEMBERED]));
        expect(JSON.parse(storage.getItem("receiverTaxis")!)).toEqual([REMEMBERED]);
        await vi.waitFor(() =>
            expect(
                control.creates.some(
                    ({ taxis, receiverAddresses }) =>
                        receiverAddresses.includes(OWN) &&
                        taxis.some((taxi) => taxi.operatorKey === OPERATOR),
                ),
            ).toBe(true),
        );
        expect(session.remember(REMEMBERED)).toBe(false);
        session.dispose();
    });

    it.each(["local", "peer"])("retires the old wallet on reset (%s)", async (how) => {
        let owner = "original";
        const taxi = createTaxiWallet({
            storage: memoryStorage(),
            locks: fakeLocks(),
            getWalletId: () => owner,
        });
        const args = {
            wallet: wallet(),
            operatorInfo: {
                url: "https://ark.example",
                network: "regtest",
                signerPubkey: SIGNER,
                dust: 330n,
                vtxoMinAmount: 1n,
                vtxoTreeExpiry: 604800n,
                checkpointTapscript: "00",
            },
        };
        let finish!: (payment: PendingDirectTaxi) => void;
        const pending = vi.fn(
            () =>
                new Promise<PendingDirectTaxi>((resolve) => {
                    finish = resolve;
                }),
        );
        const record = vi.spyOn(taxi.activity, "record");
        const poll = vi.spyOn(taxi.activity, "poll").mockResolvedValue(undefined);
        const previous = taxi.receive({ ...args, pending });
        try {
            await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
            if (how === "local") taxi.activity.forget();
            else owner = "new";
            finish({ record: PENDING_RECORD } as unknown as PendingDirectTaxi);
            await new Promise((resolve) => setImmediate(resolve));
            expect(record).not.toHaveBeenCalled();
            expect(poll).not.toHaveBeenCalled();
            expect(previous.remember(REMEMBERED)).toBe(false);
            const next = taxi.receive({ ...args, active: false });
            expect(next.remember(REMEMBERED)).toBe(true);
            next.dispose();
        } finally {
            previous.dispose();
        }
    });

    it("drops a pending bootstrap that resolves after teardown", async () => {
        let resolvePending!: (pending: PendingDirectTaxi | undefined) => void;
        const pending = vi.fn(
            () =>
                new Promise<PendingDirectTaxi | undefined>((resolve) => {
                    resolvePending = resolve;
                }),
        );
        const activity = fakeActivity();
        const session = createReceiveSession(
            options({
                activity: activity.store,
                pending,
                locks: fakeLocks(),
            }),
        );
        await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
        session.dispose();
        resolvePending({ record: PENDING_RECORD } as unknown as PendingDirectTaxi);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(activity.store.record).not.toHaveBeenCalled();
        expect(activity.store.poll).not.toHaveBeenCalled();
    });

    it("drops a pending bootstrap from an earlier lock cycle", async () => {
        const resolvers: ((pending: PendingDirectTaxi | undefined) => void)[] = [];
        const pending = vi.fn(
            () =>
                new Promise<PendingDirectTaxi | undefined>((resolve) => {
                    resolvers.push(resolve);
                }),
        );
        const activity = fakeActivity();
        const session = createReceiveSession(
            options({
                activity: activity.store,
                pending,
                locks: fakeLocks(),
            }),
        );
        await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
        session.setActive(false);
        session.setActive(true);
        await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
        resolvers[0]!({ record: PENDING_RECORD } as unknown as PendingDirectTaxi);
        await new Promise((resolve) => setImmediate(resolve));
        expect(activity.store.record).not.toHaveBeenCalled();
        resolvers[1]!(undefined);
        await vi.waitFor(() => expect(activity.store.poll).toHaveBeenCalledOnce());
        session.dispose();
    });

    it("deduplicates claims and remembers Taxis in the legacy storage key", async () => {
        const activity = fakeActivity();
        const storage = memoryStorage();
        const session = createReceiveSession(
            options({ activity: activity.store, storage, locks: fakeLocks() }),
        );
        expect(session.remember(REMEMBERED)).toBe(true);
        expect(session.remember(REMEMBERED)).toBe(false);
        expect(session.snapshot().taxis).toEqual([REMEMBERED]);
        expect(JSON.parse(storage.getItem("receiverTaxis")!)).toEqual([REMEMBERED]);
        expect(claimKey(TAXI, "t1")).toBe(`${TAXI} t1`);
        session.dispose();
    });

    it("exports a bound store that reads, validates, and remembers Taxis", () => {
        const storage = memoryStorage({
            receiverTaxis: JSON.stringify([REMEMBERED, { ...REMEMBERED, operatorKey: "bad" }]),
        });
        const store = createRememberedTaxiStore(storage);
        expect(store.read()).toEqual([REMEMBERED]);
        expect(store.remember(REMEMBERED)).toBe(false);
        expect(store.remember({ ...REMEMBERED, url: PAYEE })).toBe(true);
        expect(store.read()).toEqual([REMEMBERED, { ...REMEMBERED, url: PAYEE }]);
    });

    it("publishes activity records updated by another tab through the injected store", async () => {
        let records: TaxiActivity[] = [];
        const activity = fakeActivity({
            read: vi.fn(() => records),
        });
        const session = createReceiveSession(
            options({
                activity: activity.store,
                locks: null,
            }),
        );
        await vi.waitFor(() => expect(activity.store.subscribe).toHaveBeenCalledOnce());
        const listener = vi.fn();
        session.subscribe(listener);
        records = [
            {
                role: "sender",
                network: "regtest",
                taxiUrl: PAYEE,
                transferId: "other-tab",
                units: "1",
                state: "locked",
                createdAt: 1,
                updatedAt: 1,
            },
        ];
        activity.notify();
        expect(session.snapshot().records).toEqual(records);
        expect(listener).toHaveBeenCalled();
        session.dispose();
    });
});
