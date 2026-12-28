import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asset } from "@arkade-os/sdk";
import { assetIdToWire, type HeldWire } from "@arkade-taxi/protocol";
import { TaxiClient, TaxiError } from "../../src/index";
import { taxiAssetId } from "../../src/lockup";
import {
    isTaxiActivity,
    releaseTxidOf,
    TaxiActivityStore,
    type TaxiActivity,
} from "../../src/wallet/index";
import { FakeEventSource, jsonResponse, NOW } from "../fixtures";

const TAXI = "https://taxi.example";
const LOCKUP = "ab".repeat(32);
const ASSET = asset.AssetId.create(`${"12".repeat(31)}34`, 7).toString();
const activity = (over: Partial<TaxiActivity> = {}): TaxiActivity => ({
    role: "sender",
    network: "regtest",
    taxiUrl: TAXI,
    transferId: "tr_01",
    mode: "recycle",
    units: "50",
    lockupTxid: LOCKUP,
    state: "locking",
    updatedAt: NOW,
    createdAt: NOW,
    ...over,
});
const held = (over: Partial<HeldWire> = {}): HeldWire => ({
    transferId: "tr_01",
    owner: "sender",
    ownerKey: "07".repeat(32),
    state: "held",
    owedSats: "50",
    fareSats: "0",
    neededSats: "0",
    collectable: true,
    expiresAt: NOW,
    updatedAt: NOW,
    ...over,
});
const locking = (transferId = "tr_01") => ({ transferId, state: "locking", updatedAt: NOW });
const snapshot = (...transfers: object[]) => JSON.stringify({ transfers });

/** `connect` scripts the Taxi's side of each new stream; status GETs answer `locking`. */
const setup = (records: TaxiActivity[], connect: (source: FakeEventSource) => void = () => {}) => {
    const start = Date.now();
    const storage = new Map([["taxiActivity", JSON.stringify(records)]]);
    const sources: FakeEventSource[] = [];
    const connects: number[] = [];
    const gets: { at: number; path: string }[] = [];
    const store = new TaxiActivityStore({
        storage: {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => void storage.set(key, value),
            removeItem: (key) => void storage.delete(key),
        },
        client: (baseUrl) =>
            new TaxiClient({
                baseUrl,
                fetch: (async (input: string) => {
                    const path = new URL(input).pathname;
                    gets.push({ at: Date.now() - start, path });
                    const id = path.split("/").pop()!;
                    return id === "tr_gone"
                        ? jsonResponse(404, { error: "not found", code: "not_found" })
                        : jsonResponse(200, locking(id));
                }) as typeof fetch,
                eventSourceFactory: (url) => {
                    const source = new FakeEventSource(url);
                    sources.push(source);
                    connects.push(Date.now() - start);
                    queueMicrotask(() => connect(source));
                    return source;
                },
            }),
    });
    return { store, sources, connects, gets, storage };
};

const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

const pendingStatus = () => {
    let resolve!: (status: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {
        resolve,
        reject,
        client: { status: () => promise, sponsoredStatus: () => promise } as never,
    };
};

const heartbeats = (source: FakeEventSource, until = Infinity) => {
    const timer = setInterval(() => {
        if (Date.now() - NOW * 1000 < until) source.emit("heartbeat", "{}");
    }, 15_000);
    source.close.mockImplementation(() => clearInterval(timer));
};

beforeEach(() =>
    vi.useFakeTimers({
        now: NOW * 1000,
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    }),
);
afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
});

describe("TaxiActivityStore.watch", () => {
    it("follows other tabs immediately without an idle browser timer", async () => {
        const browser = new EventTarget();
        vi.stubGlobal("window", browser);
        const changed = (key: string | null) =>
            browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
        const { store, sources, storage } = setup([]);
        const listener = vi.fn();
        const unsubscribe = store.subscribe(listener);
        const stop = store.watch("regtest");
        try {
            expect(vi.getTimerCount()).toBe(0);
            storage.set("taxiActivity", JSON.stringify([activity()]));
            changed("unrelated");
            expect(listener).not.toHaveBeenCalled();
            changed("taxiActivity");
            await settle();
            expect(listener).toHaveBeenCalledOnce();
            expect(sources).toHaveLength(1);
            storage.clear();
            changed(null);
            await settle();
            expect(sources[0].close).toHaveBeenCalledOnce();
            stop();
            changed("taxiActivity");
            expect(listener).toHaveBeenCalledTimes(3);
            unsubscribe();
            changed(null);
            expect(store.getVersion()).toBe(3);
        } finally {
            stop();
            unsubscribe();
            vi.unstubAllGlobals();
        }
    });

    it("makes no status GET in ten minutes while the stream beats every 15 s", async () => {
        const { store, sources, gets } = setup([activity()], (source) => {
            source.emit("transfers-snapshot", snapshot(locking()));
            heartbeats(source);
        });
        const stop = store.watch("regtest");
        await vi.advanceTimersByTimeAsync(600_000);
        stop();
        expect(gets).toEqual([]);
        expect(sources.map((source) => source.url)).toEqual([
            `${TAXI}/v1/transfers/events?transfer=tr_01`,
        ]);
        expect(sources[0]!.close).toHaveBeenCalledOnce();
    });

    it("polls within 35 s + 30 s of the last heartbeat and reconnects the stale stream", async () => {
        const { store, connects, gets } = setup([activity()], (source) => {
            if (connects.length > 1) return;
            source.emit("transfers-snapshot", snapshot(locking()));
            heartbeats(source, 60_000);
        });
        const stop = store.watch("regtest");
        await vi.advanceTimersByTimeAsync(125_000);
        stop();
        // Last heartbeat at 45 s: stale at 80 s, first poll on the 90 s tick, inside 45 + 35 + 30.
        expect(gets.map(({ at }) => at)).toEqual([90_000, 120_000]);
        expect(connects).toEqual([0, 80_000, 115_000]);
    });

    it("polls a closed stream every 30 s and reopens it once per backoff step", async () => {
        const { store, connects, gets } = setup([activity()], (source) =>
            source.emit("error", undefined, { readyState: 2 }),
        );
        const stop = store.watch("regtest");
        await vi.advanceTimersByTimeAsync(600_000);
        stop();
        expect(gets.map(({ at }) => at)).toEqual(
            Array.from({ length: 20 }, (_, i) => (i + 1) * 30_000),
        );
        expect(connects).toEqual([
            0, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000, 255_000, 315_000, 375_000, 435_000,
            495_000, 555_000,
        ]);
    });

    it("records a streamed change and notifies the store's listeners", async () => {
        const { store, sources } = setup([activity()], (source) =>
            source.emit("transfers-snapshot", snapshot(locking())),
        );
        const listener = vi.fn();
        store.subscribe(listener);
        const stop = store.watch("regtest");
        await settle();
        sources[0]!.emit(
            "transfers-changed",
            snapshot({
                transferId: "tr_01",
                state: "locked",
                outpoint: { txid: LOCKUP, vout: 0 },
                updatedAt: NOW + 1,
            }),
        );
        stop();
        expect(listener).toHaveBeenCalledOnce();
        expect(store.read("regtest")).toEqual([activity({ state: "locked", updatedAt: NOW + 1 })]);
    });

    it("reads a transfer its snapshot leaves out and resubscribes without it", async () => {
        const { store, sources, gets } = setup(
            [activity(), activity({ transferId: "tr_gone", mode: "sponsored" })],
            (source) => source.emit("transfers-snapshot", snapshot(locking())),
        );
        const stop = store.watch("regtest");
        await settle();
        stop();
        expect(gets).toEqual([{ at: 0, path: "/v1/sponsored-transfers/tr_gone" }]);
        expect(store.read("regtest").map(({ state }) => state)).toEqual(["gone", "locking"]);
        expect(sources.map((source) => new URL(source.url).search)).toEqual([
            "?transfer=tr_01&transfer=tr_gone",
            "?transfer=tr_01",
        ]);
        expect(sources[0]!.close).toHaveBeenCalledOnce();
    });

    it("follows a transfer another tab records within 30 s", async () => {
        const { store, sources, storage } = setup([activity()], (source) =>
            source.emit("transfers-snapshot", snapshot(locking())),
        );
        const stop = store.watch("regtest");
        await settle();
        storage.set(
            "taxiActivity",
            JSON.stringify([activity({ transferId: "tr_02" }), activity()]),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        stop();
        expect(sources.map((source) => new URL(source.url).search)).toEqual([
            "?transfer=tr_01",
            "?transfer=tr_01&transfer=tr_02",
        ]);
    });

    it("opens one stream per 64 transfers, per Taxi, and none for a closed record", async () => {
        const ids = Array.from({ length: 65 }, (_, i) => `tr_${String(i).padStart(2, "0")}`);
        const { store, sources } = setup([
            ...ids.map((transferId) => activity({ transferId })),
            activity({ transferId: "tr_other", taxiUrl: "https://other.example" }),
            activity({ transferId: "tr_done", state: "purchased" }),
        ]);
        const stop = store.watch("regtest");
        stop();
        expect(
            sources.map((source) => [
                new URL(source.url).host,
                new URL(source.url).searchParams.getAll("transfer").length,
            ]),
        ).toEqual([
            ["taxi.example", 64],
            ["taxi.example", 1],
            ["other.example", 1],
        ]);
    });
});

it("retains the release when a later status comes from a snapshot without it", () => {
    const r = activity({ role: "receiver", state: "recovered" });
    const { store } = setup([r]);
    const held = { owner: r.role, transferId: r.transferId };
    store.recordRelease("regtest", TAXI, held, "ee".repeat(32));
    store.recordStatus(r, {
        transferId: r.transferId,
        state: "recovered",
        updatedAt: r.updatedAt + 1,
    } as never);
    const [stored] = store.read("regtest");
    expect(stored.updatedAt).toBe(r.updatedAt + 1);
    expect(releaseTxidOf(stored)).toBe("ee".repeat(32));
    expect(store.isReleased("regtest", `${TAXI} tr_01`)).toBe(true);
    expect(store.isReleased("regtest", `${TAXI} tr_10`)).toBe(false);
});

it("confirms only the locally signed sender payout in the owner's wallet", () => {
    const txid = "de".repeat(32);
    const r = activity({ state: "recovered", releaseTxid: txid });
    const { store } = setup([r]);
    const entry = held();
    store.recordRelease(r.network, TAXI, entry, txid);
    const seen = [{ txid, vout: 1 }];
    store.confirmSenderReleases(r.network, seen);
    expect(store.read(r.network)[0]!.releaseTxid).toBeUndefined();
    expect(() =>
        store.expectSenderRelease(r.network, TAXI, held({ owedSats: "1" }), txid),
    ).toThrow();
    store.expectSenderRelease(r.network, TAXI, entry, txid);
    const reopened = setup(store.read(r.network)).store;
    reopened.confirmSenderReleases(r.network, [
        { txid, vout: 0 },
        { txid: LOCKUP, vout: 1 },
    ]);
    expect(reopened.read(r.network)[0]!.releaseTxid).toBeUndefined();
    reopened.confirmSenderReleases(r.network, seen);
    expect(reopened.read(r.network)[0]!.releaseTxid).toBe(txid);
});

it.each(["first", "retry"])("recognizes the %s return after retry, refresh and reload", (paid) => {
    const first = "de".repeat(32);
    const retry = "ef".repeat(32);
    const r = activity({ state: "recovered", expectedReleaseTxid: first });
    const other = activity({ transferId: "tr_02" });
    const { store } = setup([r, other]);
    store.expectSenderRelease(r.network, TAXI, held(), retry);
    const version = store.getVersion();
    store.expectSenderRelease(r.network, TAXI, held(), retry);
    expect(store.getVersion()).toBe(version);
    const reopened = setup(store.read(r.network)).store;
    expect(() =>
        reopened.expectSenderRelease(
            r.network,
            TAXI,
            held({ transferId: other.transferId }),
            first,
        ),
    ).toThrow(/does not match/);
    reopened.recordStatus(r, {
        transferId: r.transferId,
        state: "recovered",
        updatedAt: NOW + 1,
    } as never);
    const fresh = setup(reopened.read(r.network)).store;
    fresh.confirmSenderReleases(r.network, [
        { txid: first, vout: 0 },
        { txid: retry, vout: 0 },
        { txid: LOCKUP, vout: 1 },
    ]);
    expect(fresh.isReleased(r.network, `${TAXI} tr_01`)).toBe(false);
    const txid = paid === "first" ? first : retry;
    fresh.confirmSenderReleases(r.network, [{ txid, vout: 1 }]);
    const finished = setup(fresh.read(r.network)).store;
    expect(
        finished.read(r.network).find((row) => row.transferId === r.transferId)?.releaseTxid,
    ).toBe(txid);
    expect(finished.isReleased(r.network, `${TAXI} tr_02`)).toBe(false);
});

const closed = Array.from({ length: 200 }, (_, i) =>
    activity({
        transferId: `closed_${i}`,
        state: "recycled",
        createdAt: NOW + 200 - i,
        updatedAt: NOW + 201,
    }),
);

it.each(["recovered", "refunded"])("keeps a signed %s payout through the history cap", (state) => {
    const txid = "eb".repeat(32);
    const r = activity({ state, expectedReleaseTxid: "de".repeat(32), otherReleaseTxids: [txid] });
    const { store } = setup([...closed, r]);
    store.record(activity({ transferId: "latest" }));
    const rows = store.read(r.network);
    expect(rows).toHaveLength(202);
    const reopened = setup(rows).store;
    reopened.confirmSenderReleases(r.network, [{ txid, vout: 1 }]);
    expect(reopened.isReleased(r.network, `${TAXI} ${r.transferId}`)).toBe(true);
    expect(reopened.read(r.network)).toHaveLength(201);
});

it.each(["recovered", "refunded"])("keeps %s until the owner confirms receipt", (state) => {
    const r = activity({ state });
    const payee = activity({ ...r, transferId: "payee", role: "receiver", returnsTo: "receiver" });
    const txid = "de".repeat(32);
    const { store } = setup([
        ...closed,
        r,
        payee,
        { ...r, transferId: "other", returnsTo: "receiver" },
        { ...r, transferId: "paid", expectedReleaseTxid: txid, releaseTxid: txid },
        { ...payee, transferId: "collected", releaseTxid: txid },
    ]);
    store.record(activity({ transferId: "latest" }));
    const rows = store.read(r.network);
    expect(rows).toHaveLength(203);
    expect(rows.slice(-2)).toEqual([r, payee]);
});

it("keeps a legacy sender refund without treating the reported txid as a signed payout", () => {
    const txid = "de".repeat(32);
    const refund = activity({ state: "refunded" });
    const { store } = setup([...closed, { ...refund, releaseTxid: txid }]);
    store.confirmSenderReleases(refund.network, [{ txid, vout: 1 }]);
    store.record(activity({ transferId: "latest", state: "purchased" }));
    const reopened = setup(store.read(refund.network)).store;
    expect(reopened.read(refund.network).at(-1)).toEqual(refund);
});

it("does not rewrite a single signed return when a snapshot has no other attempts", () => {
    const r = activity({ expectedReleaseTxid: "ef".repeat(32) });
    const { store } = setup([r]);
    store.record({ ...r, otherReleaseTxids: [] });
    expect(store.getVersion()).toBe(0);
    expect(store.read(r.network)).toEqual([r]);
});

it("rejects malformed release IDs but keeps the payment when reading old history", () => {
    const txid = "ef".repeat(32);
    const bad = "bad";
    expect(isTaxiActivity(activity({ releaseTxid: bad }))).toBe(false);
    expect(isTaxiActivity(activity({ expectedReleaseTxid: bad }))).toBe(false);
    expect(isTaxiActivity(activity({ otherReleaseTxids: [txid] }))).toBe(false);
    const { store } = setup([
        activity({ releaseTxid: bad, expectedReleaseTxid: txid }),
        activity({ transferId: "tr_02", releaseTxid: bad, expectedReleaseTxid: bad }),
        activity({ transferId: "tr_03", releaseTxid: txid, expectedReleaseTxid: bad }),
        activity({ transferId: "tr_04", otherReleaseTxids: [txid] }),
    ]);
    expect(store.read("regtest")).toEqual([
        activity({ expectedReleaseTxid: txid }),
        activity({ transferId: "tr_02" }),
        activity({ transferId: "tr_03" }),
        activity({ transferId: "tr_04" }),
    ]);
});

it("binds an asset sender release to the recorded asset and units", () => {
    const txid = "de".repeat(32);
    const r = activity({ assetId: ASSET, units: "9", state: "recovered" });
    const { store } = setup([r]);
    const payout = (id: string, owedUnits: string) => {
        const asset = { assetId: assetIdToWire(taxiAssetId(id)), owedUnits, fareUnits: "0" };
        store.expectSenderRelease(r.network, TAXI, held({ asset }), txid);
    };
    const other = asset.AssetId.create("12".repeat(32), 7).toString();
    expect(() => payout(other, "9")).toThrow(/does not match/);
    expect(() => payout(ASSET, "8")).toThrow(/does not match/);
    expect(store.read(r.network)[0]!.expectedReleaseTxid).toBeUndefined();
    payout(ASSET, "9");
    expect(store.read(r.network)[0]!.expectedReleaseTxid).toBe(txid);
});

it("does not recreate a record erased while its status refresh is in flight", async () => {
    const r = activity();
    const { store } = setup([r]);
    const held = pendingStatus();
    const refreshing = store.refresh(r, held.client);
    store.forget();
    held.resolve(locking());
    await refreshing;
    expect(store.read("regtest")).toEqual([]);

    const other = setup([r]);
    const gone = pendingStatus();
    const otherRefresh = other.store.refresh(r, gone.client);
    other.storage.delete("taxiActivity");
    gone.reject(new TaxiError("not_found", "gone"));
    await otherRefresh;
    expect(other.store.read("regtest")).toEqual([]);
});

it("applies a held refresh to the live record and starts a fresh one after forget", async () => {
    const r = activity({ role: "receiver", state: "locked" });
    const { store } = setup([r]);
    const held = pendingStatus();
    const refreshing = store.refresh(r, held.client);
    store.recordRelease(
        "regtest",
        TAXI,
        { owner: "receiver", transferId: r.transferId },
        "ee".repeat(32),
    );
    held.resolve({ transferId: r.transferId, state: "recovered", updatedAt: NOW + 1 });
    await refreshing;
    const [stored] = store.read("regtest");
    expect(releaseTxidOf(stored)).toBe("ee".repeat(32));
    expect(stored.state).toBe("recovered");

    const old = pendingStatus();
    const oldRefresh = store.refresh(stored, old.client);
    store.forget();
    store.record(r);
    const fresh = pendingStatus();
    const freshRefresh = store.refresh(r, fresh.client);
    expect(freshRefresh).not.toBe(oldRefresh);
    old.resolve({ transferId: r.transferId, state: "recovered", updatedAt: NOW + 2 });
    fresh.resolve({ ...locking(), state: "locked" });
    await Promise.all([oldRefresh, freshRefresh]);
    expect(store.read("regtest")).toEqual([r]);
});
