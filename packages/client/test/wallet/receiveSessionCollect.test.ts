import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArkAddress, type ExtendedVirtualCoin } from "@arkade-os/sdk";
import type { HeldWire } from "@arkade-taxi/protocol";
import type {
    ArkadeContext,
    ClaimWatch,
    HeldEntry,
    ReceiveActivityStore,
    ReceiveSessionLocks,
    RememberedTaxi,
    TaxiActivity,
} from "../../src/wallet/index";
import { COLLECT_JOURNAL, createTaxiInputReservations } from "../../src/wallet/index";
import { createReceiveSession } from "../../src/wallet/receiveSession";

const TAXI = "https://taxi.example";
const OPERATOR = "02".repeat(32);
const SERVER = new Uint8Array(32).fill(0xaa);
const SENDER = "07".repeat(32);
const CONTEXT: ArkadeContext = {
    serverKey: SERVER,
    hrp: "ark",
    dust: 330n,
    vtxoMinAmount: 1n,
    locktimeDomain: "time",
    clock: async () => 1_000n,
};
const OWN = new ArkAddress(SERVER, new Uint8Array(32).fill(1), CONTEXT.hrp).encode();
const REMEMBERED: RememberedTaxi = { network: "regtest", url: TAXI, operatorKey: OPERATOR };
const COIN = {
    txid: "aa".repeat(32),
    vout: 0,
    value: 1_000,
    operatorKeyTweaks: [new Uint8Array(32).fill(9)],
} as ExtendedVirtualCoin;
const PLAIN_COIN = { ...COIN, operatorKeyTweaks: undefined } as ExtendedVirtualCoin;
const RELEASE = "ee".repeat(32);
const pointOf = (coin: Pick<ExtendedVirtualCoin, "txid" | "vout">) => `${coin.txid}:${coin.vout}`;
const heldEntry = (over: Partial<HeldEntry> = {}): HeldEntry => ({
    transferId: "t1",
    owner: "sender",
    ownerKey: SENDER,
    state: "held",
    owedSats: "100",
    fareSats: "0",
    neededSats: "500",
    collectable: true,
    expiresAt: 2_000_000_000,
    updatedAt: 1,
    ...over,
});
const activityRecord = (over: Partial<TaxiActivity> = {}): TaxiActivity => ({
    role: "sender",
    network: "regtest",
    taxiUrl: TAXI,
    transferId: "t1",
    units: "100",
    state: "recovered",
    createdAt: 1,
    updatedAt: 1,
    ...over,
});

const control = vi.hoisted(() => ({
    held: undefined as HeldWire[] | undefined,
    collectHeld: vi.fn(),
    streamStarted: vi.fn(),
}));

vi.mock("../../src/wallet/claims", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/wallet/claims")>();
    return {
        ...actual,
        createClaimWatch: (args: Parameters<typeof actual.createClaimWatch>[0]): ClaimWatch => ({
            ...args,
            trust: {
                serverKey: args.context.serverKey,
                hrp: args.context.hrp,
                vtxoMinAmount: args.context.vtxoMinAmount,
            },
            spendConfig: async () => ({}) as never,
            clientFor: () =>
                ({
                    subscribeClaims: ({
                        onSnapshot,
                    }: Parameters<
                        NonNullable<ReturnType<ClaimWatch["clientFor"]>>["subscribeClaims"]
                    >[0]) => {
                        control.streamStarted();
                        queueMicrotask(() => onSnapshot({ claims: [], held: control.held ?? [] }));
                        return () => {};
                    },
                    verifyIncomingClaim: async () => ({}) as never,
                }) as never,
        }),
    };
});

vi.mock("../../src/wallet/context", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/wallet/context")>();
    return {
        ...actual,
        taxiClient: (() => ({})) as unknown as typeof actual.taxiClient,
    };
});

vi.mock("../../src/wallet/collect", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/wallet/collect")>();
    return {
        ...actual,
        heldCoin: (_held: HeldEntry, coins: readonly ExtendedVirtualCoin[]) =>
            [...coins]
                .sort((a, b) => a.value - b.value)
                .find((coin) => coin.value >= Number(_held.neededSats)),
        collectHeld: control.collectHeld,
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
        dump: () => values,
    };
};

const fakeLocks = (): ReceiveSessionLocks => {
    let tail: Promise<void> = Promise.resolve();
    return {
        request: async <T>(_name: string, callback: () => Promise<T>): Promise<T> => {
            const result = tail.then(callback);
            tail = result.then(
                () => undefined,
                () => undefined,
            );
            return result;
        },
    };
};

const makeActivity = () => {
    let records: TaxiActivity[] = [];
    const listeners = new Set<() => void>();
    const keyOf = (r: TaxiActivity) => `${r.taxiUrl} ${r.transferId}`;
    const save = (r: TaxiActivity) => {
        records = [...records.filter((other) => keyOf(other) !== keyOf(r)), r];
        listeners.forEach((listener) => listener());
    };
    const record = vi.fn((r: TaxiActivity) => save(r));
    const store: ReceiveActivityStore = {
        read: vi.fn((network) => records.filter((r) => r.network === network)),
        subscribe: vi.fn((listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        record,
        recordRelease: vi.fn((network, url, held, txid) => {
            if (held.owner !== "receiver") return;
            const r = records.find(
                (record) => record.taxiUrl === url && record.transferId === held.transferId,
            );
            if (r) save({ ...r, reportedReleaseTxid: txid });
        }),
        expectSenderRelease: vi.fn((_network, url, held, txid) => {
            const r = records.find(
                (record) =>
                    record.role === held.owner &&
                    record.taxiUrl === url &&
                    record.transferId === held.transferId,
            );
            if (r) save({ ...r, expectedReleaseTxid: txid });
        }),
        confirmSenderReleases: vi.fn(
            (_network: string, coins: readonly { txid: string; vout: number }[]) => {
                for (const r of records) {
                    if (
                        !r.releaseTxid &&
                        r.expectedReleaseTxid &&
                        coins.some(({ txid, vout }) => txid === r.expectedReleaseTxid && vout === 1)
                    )
                        save({ ...r, releaseTxid: r.expectedReleaseTxid });
                }
            },
        ),
        isReleased: vi.fn((_network, key) =>
            records.some((r) => `${r.taxiUrl} ${r.transferId}` === key && Boolean(r.releaseTxid)),
        ),
        refresh: vi.fn(async () => {}),
        poll: vi.fn(async () => {}),
        watch: vi.fn(() => () => {}),
    };
    return {
        store,
        last: () => records.find((r) => r.transferId === "t1"),
    };
};

const makeWallet = () => {
    const activeHolds = new Map<string, string>();
    const spent = new Set<string>();
    const reserveVtxos = vi.fn(
        async (outpoints: readonly { txid: string; vout: number }[], id: string) => {
            activeHolds.set(id, pointOf(outpoints[0]!));
            return {
                release: async () => {
                    activeHolds.delete(id);
                },
            };
        },
    );
    const held = () => new Set(activeHolds.values());
    const wallet = {
        identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
        getAddress: async () => OWN,
        getVtxos: vi.fn(async () => [PLAIN_COIN]),
        getSpendableVtxos: vi.fn(async () =>
            held().has(pointOf(COIN)) || spent.has(pointOf(COIN)) ? [] : [COIN],
        ),
        getArkadeReader: async () => ({
            getVtxos: async ({
                outpoints,
            }: {
                outpoints: readonly { txid: string; vout: number }[];
            }) => ({
                vtxos: outpoints.map((outpoint) => ({
                    ...outpoint,
                    isSpent: spent.has(pointOf(outpoint)),
                    isSwept: false,
                })),
            }),
            getVirtualTxs: async () => ({ txs: [] }),
        }),
        getContractManager: async () => ({
            getContracts: async () => [],
            refreshOutpoints: async () => {},
            getStoredContractsWithVtxos: async () => [{ vtxos: [COIN] }],
        }),
        reserveVtxos,
    };
    return {
        wallet: wallet as never,
        reserveVtxos,
        activeHolds: held,
        markSpent: () => spent.add(pointOf(COIN)),
    };
};

const options = (over: Record<string, unknown> = {}) => ({
    wallet: makeWallet().wallet,
    network: "regtest",
    operatorUrl: "https://arkd.example",
    signerPubkey: `02${"11".repeat(32)}`,
    serverUnrollScript: "00",
    context: CONTEXT,
    storage: memoryStorage({
        receiverTaxis: JSON.stringify([REMEMBERED]),
    }),
    senderKey: SENDER,
    locks: fakeLocks(),
    onError: vi.fn(),
    getWalletCoins: async () => [],
    reload: vi.fn(async () => {}),
    ...over,
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
    control.held = undefined;
    control.collectHeld.mockReset();
    control.streamStarted.mockReset();
});

describe("receive session held collection", () => {
    it("clears sender-only holds on pause before the next snapshot arrives", async () => {
        const { store } = makeActivity();
        store.record(activityRecord());
        control.held = [heldEntry()];
        const session = createReceiveSession(
            options({ activity: store, storage: memoryStorage(), getCoins: async () => [] }),
        );
        try {
            await vi.waitFor(() => expect(session.snapshot().held.held.size).toBe(1));
            session.setActive(false);
            control.held = [];
            session.setActive(true);
            expect(session.snapshot().held.held.size).toBe(0);
        } finally {
            session.dispose();
        }
    });

    it("reads again on unlock without letting the old snapshot consume queued updates", async () => {
        const activity = makeActivity();
        activity.store.record(activityRecord({ expectedReleaseTxid: RELEASE }));
        type Output = { txid: string; vout: number };
        const finish: ((coins: Output[]) => void)[] = [];
        const session = createReceiveSession(
            options({
                activity: activity.store,
                getWalletCoins: () => new Promise<Output[]>((resolve) => finish.push(resolve)),
                locks: null,
            }),
        );
        const paid = [{ txid: RELEASE, vout: 1 }];
        try {
            await flush();
            session.setActive(false);
            session.setActive(true);
            await flush();
            expect(finish).toHaveLength(2);
            session.wake();
            finish[0](paid);
            await flush();
            expect(activity.last()?.releaseTxid).toBeUndefined();
            expect(finish).toHaveLength(2);
            finish[1]([]);
            await flush();
            expect(finish).toHaveLength(3);
            finish[2](paid);
            await flush();
            expect(activity.last()?.releaseTxid).toBe(RELEASE);
        } finally {
            session.dispose();
        }
    });

    it("rechecks a payout reported while the previous coin snapshot is still loading", async () => {
        const activity = makeActivity();
        activity.store.record(activityRecord({ expectedReleaseTxid: RELEASE }));
        let finish!: () => void;
        const coins = vi
            .fn()
            .mockImplementationOnce(
                () => new Promise<never[]>((resolve) => (finish = () => resolve([]))),
            )
            .mockResolvedValue([{ txid: RELEASE, vout: 1 }]);
        const session = createReceiveSession(
            options({ activity: activity.store, getWalletCoins: coins, locks: null }),
        );
        try {
            await flush();
            expect(coins).toHaveBeenCalledOnce();
            session.wake();
            session.wake();
            expect(coins).toHaveBeenCalledOnce();
            finish();
            await flush();
            expect(activity.last()?.releaseTxid).toBe(RELEASE);
            expect(coins).toHaveBeenCalledTimes(2);
        } finally {
            session.dispose();
        }
    });

    it("collects a sender hold with a scoped journal but waits for wallet confirmation before releasing it", async () => {
        const activity = makeActivity();
        const wallet = makeWallet();
        const storage = memoryStorage({ receiverTaxis: JSON.stringify([REMEMBERED]) });
        const outputs: { txid: string; vout: number }[] = [];
        control.held = [heldEntry()];
        control.collectHeld.mockImplementation(
            async ({ beforeSubmit }: { beforeSubmit?: (txid: string) => void }) => {
                beforeSubmit?.(RELEASE);
                return RELEASE;
            },
        );
        activity.store.record(activityRecord());
        const session = createReceiveSession(
            options({
                wallet: wallet.wallet,
                activity: activity.store,
                storage,
                getWalletCoins: async () => outputs,
            }),
        );

        await vi.waitFor(() => expect(control.collectHeld).toHaveBeenCalledOnce());
        expect(activity.store.recordRelease).not.toHaveBeenCalled();
        expect(activity.last()?.expectedReleaseTxid).toBe(RELEASE);
        expect(activity.last()?.releaseTxid).toBeUndefined();
        expect(
            [...storage.dump().keys()].some((key) =>
                key.startsWith(`taxi-collect-reservations:regtest:https://arkd.example:${SENDER}`),
            ),
        ).toBe(true);
        expect(wallet.activeHolds()).toContain(pointOf(COIN));

        await flush();
        expect(control.collectHeld).toHaveBeenCalledOnce();

        outputs.push({ txid: RELEASE, vout: 1 });
        session.wake();
        await vi.waitFor(() => expect(activity.last()?.releaseTxid).toBe(RELEASE));
        await vi.waitFor(() => expect(wallet.activeHolds().size).toBe(0));
        expect(control.collectHeld).toHaveBeenCalledOnce();
        session.dispose();
    });

    it("reloads on acknowledgment but confirms a receiver release only from the wallet", async () => {
        const activity = makeActivity();
        const wallet = makeWallet();
        const reload = vi.fn(async () => {});
        const entry = heldEntry({ owner: "receiver", ownerKey: undefined, receiverAddress: OWN });
        control.held = [entry];
        control.collectHeld.mockImplementation(
            async ({ beforeSubmit }: { beforeSubmit?: (txid: string) => void }) => {
                beforeSubmit?.(RELEASE);
                return RELEASE;
            },
        );
        const outputs: { txid: string; vout: number }[] = [];
        activity.store.record(activityRecord({ role: "receiver", returnsTo: "receiver" }));
        const session = createReceiveSession(
            options({
                wallet: wallet.wallet,
                activity: activity.store,
                getWalletCoins: async () => outputs,
                reload,
            }),
        );

        await vi.waitFor(() => expect(control.collectHeld).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
        expect(activity.last()?.expectedReleaseTxid).toBe(RELEASE);
        expect(activity.last()?.releaseTxid).toBeUndefined();
        expect(wallet.activeHolds()).toContain(pointOf(COIN));
        outputs.push({ txid: RELEASE, vout: 1 });
        session.wake();
        await vi.waitFor(() => expect(activity.last()?.releaseTxid).toBe(RELEASE));
        await vi.waitFor(() => expect(wallet.activeHolds().size).toBe(0));
        expect(control.collectHeld).toHaveBeenCalledOnce();
        session.dispose();
    });

    it("does not create or run a held collector without Web Locks", async () => {
        const wallet = makeWallet();
        control.held = [heldEntry()];
        const session = createReceiveSession(
            options({
                wallet: wallet.wallet,
                locks: null,
            }),
        );
        await flush();
        await flush();
        expect(session.snapshot().held.held.size).toBe(0);
        expect(wallet.reserveVtxos).not.toHaveBeenCalled();
        expect(control.collectHeld).not.toHaveBeenCalled();
        session.dispose();
    });

    it("resumes a kept collect with the coin's operator key tweaks from its contracts", async () => {
        vi.useFakeTimers({
            toFake: ["setTimeout", "clearTimeout", "Date"],
            shouldAdvanceTime: true,
        });
        try {
            const activity = makeActivity();
            const wallet = makeWallet();
            const storage = memoryStorage({ receiverTaxis: JSON.stringify([REMEMBERED]) });
            const reservations = createTaxiInputReservations({ storage, onError: vi.fn() });
            await reservations.reserve(
                wallet.wallet,
                "regtest",
                "https://arkd.example",
                `taxi-collect:${TAXI} t1`,
                [COIN],
                false,
                undefined,
                COLLECT_JOURNAL,
            );
            let seen: ExtendedVirtualCoin | undefined;
            control.held = [heldEntry()];
            control.collectHeld.mockImplementation(
                async ({ coin }: { coin: ExtendedVirtualCoin }) => {
                    seen = coin;
                    return RELEASE;
                },
            );
            activity.store.record(activityRecord());
            const session = createReceiveSession(
                options({
                    wallet: wallet.wallet,
                    activity: activity.store,
                    storage,
                }),
            );
            await vi.waitFor(() => expect(control.streamStarted).toHaveBeenCalledOnce());
            await flush();
            await vi.advanceTimersByTimeAsync(6_000);
            await vi.waitFor(() => expect(control.collectHeld).toHaveBeenCalledOnce());
            expect(seen?.operatorKeyTweaks).toEqual(COIN.operatorKeyTweaks);
            session.dispose();
        } finally {
            vi.useRealTimers();
        }
    });
});
