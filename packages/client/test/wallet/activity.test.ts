import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaxiClient } from "../../src/index";
import { releaseTxidOf, TaxiActivityStore, type TaxiActivity } from "../../src/wallet/index";
import { FakeEventSource, jsonResponse, NOW } from "../fixtures";

const TAXI = "https://taxi.example";
const LOCKUP = "ab".repeat(32);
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
    const r = activity({ state: "recovered" });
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
