import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtendedVirtualCoin, Identity } from "@arkade-os/sdk";
import { TaxiError } from "../../src/errors";
import { CollectSent } from "../../src/wallet/collect";
import {
    COLLECT_ATTEMPTS,
    COLLECT_CAP_BACKOFF_MS,
    COLLECT_MAX_RETRY_MS,
    COLLECT_ORPHAN_MS,
    COLLECT_RETRY_MS,
    HeldCollectQueue,
    type HeldCollectOptions,
    type HeldCollectReservation,
    type HeldCollectReservations,
    type HeldEntry,
    type HeldOutpoint,
} from "../../src/wallet/heldCollect";

// Real coins need real tapscripts; the collect module's own tests cover coin selection.
vi.mock("../../src/wallet/collect", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/wallet/collect")>()),
    heldCoin: (held: HeldEntry, coins: ExtendedVirtualCoin[]) =>
        [...coins]
            .sort((a, b) => a.value - b.value)
            .find((coin) => coin.value >= Number(held.neededSats)),
}));

const TAXI = "https://taxi.test";
const KEY = `${TAXI} t1`;
const ID = `taxi-collect:${KEY}`;
const RELEASE = "ee".repeat(32);
const coin = (fill: string, value: number) =>
    ({ txid: fill.repeat(32), vout: 0, value }) as ExtendedVirtualCoin;
const A = coin("aa", 1_000);
const B = coin("bb", 2_000);
const pointOf = ({ txid, vout }: HeldOutpoint) => ({ txid, vout });
const keyOf = ({ txid, vout }: HeldOutpoint) => `${txid}:${vout}`;

const held = (over: Partial<HeldEntry> = {}): HeldEntry => ({
    transferId: "t1",
    owner: "sender",
    ownerKey: "07".repeat(32),
    state: "held",
    owedSats: "100",
    fareSats: "0",
    neededSats: "500",
    collectable: true,
    expiresAt: 2_000_000_000,
    updatedAt: 1,
    ...over,
});

const memoryStorage = () => {
    const values = new Map<string, string>();
    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
    };
};

interface JournalRow extends HeldCollectReservation {
    outpoints: HeldOutpoint[];
    claimTxid?: string;
}

/** One browser profile: its injected storage, durable holds, journal and indexer view. */
const browser = () => {
    const storage = memoryStorage();
    const holds = new Map<string, string[]>();
    const spent = new Set<string>();
    const rows = new Map<string, JournalRow>();
    const isHeld = (coin: ExtendedVirtualCoin) =>
        [...holds.values()].some((held) => held.includes(keyOf(coin)));
    const releaseObserved = async (entry: JournalRow, hold: { release: () => Promise<void> }) => {
        if (
            entry.phase !== "reserving" &&
            !entry.outpoints.every((outpoint) => spent.has(keyOf(outpoint)))
        )
            return;
        await hold.release();
        rows.delete(entry.id);
    };
    const reservations: HeldCollectReservations = {
        list: async () => [...rows.values()],
        reserve: async (id, outpoint, resume) => {
            const known = rows.get(id);
            if (known && !resume)
                throw new Error("Check the previous Taxi payment before retrying");
            if (known && keyOf(known.outpoints[0]) !== keyOf(outpoint))
                throw new Error("Taxi payment inputs differ from its recovery record");
            const entry: JournalRow = known ?? {
                id,
                outpoints: [pointOf(outpoint)],
                phase: resume ? "submitting" : "reserving",
            };
            rows.set(id, entry);
            holds.set(id, [keyOf(outpoint)]);
            let released = false;
            const hold = {
                release: async (txid?: string) => {
                    if (released) return;
                    released = true;
                    if (txid !== undefined && !/^[0-9a-f]{64}$/.test(txid))
                        throw new Error("Taxi returned an invalid claim transaction");
                    entry.phase = txid ? "submitted" : "reserving";
                    if (txid) entry.claimTxid = txid;
                    else delete entry.claimTxid;
                    await releaseObserved(entry, {
                        release: async () => {
                            holds.delete(id);
                        },
                    });
                },
            };
            if (entry.phase === "reserving") entry.phase = "submitting";
            return hold;
        },
        free: async (id) => {
            const entry = rows.get(id);
            if (!entry) return;
            const hold = await reservations.reserve(id, entry.outpoints[0], true);
            await hold.release();
        },
    };
    // The activity store every tab reads, where a collect records its release.
    const released = new Set<string>();
    return { storage, holds, spent, rows, reservations, isHeld, released };
};

/** A navigator lock: one holder at a time, released when its run settles. */
const mutex = () => {
    let tail = Promise.resolve();
    return (run: () => Promise<void>) => {
        const next = tail.then(run);
        tail = next.catch(() => {});
        return next;
    };
};

const tab = (
    profile: ReturnType<typeof browser>,
    collect: HeldCollectOptions["collect"],
    over: Partial<HeldCollectOptions> = {},
) => {
    const queue = new HeldCollectQueue({
        identity: {
            xOnlyPublicKey: async () => new Uint8Array(32).fill(7),
        } as Identity,
        storage: profile.storage,
        allowed: () => true,
        getCoins: async () =>
            [A, B].filter((c) => !profile.isHeld(c) && !profile.spent.has(keyOf(c))),
        findCoin: async (outpoint) =>
            [A, B].find((c) => keyOf(c) === keyOf(outpoint) && !profile.spent.has(keyOf(c))),
        coordinate: mutex(),
        reservations: profile.reservations,
        collect,
        collected: (key) => profile.released.has(key),
        onCollected: (url, entry) => void profile.released.add(`${url} ${entry.transferId}`),
        ...over,
    });
    queue.setActive(true);
    return queue;
};

const journal = (profile: ReturnType<typeof browser>) => [...profile.rows.values()];
const kept = async (profile: ReturnType<typeof browser>, c: ExtendedVirtualCoin) => {
    expect(journal(profile)).toEqual([{ id: ID, outpoints: [pointOf(c)], phase: "submitting" }]);
    expect(profile.holds.get(ID)).toEqual([keyOf(c)]);
};
const freed = async (profile: ReturnType<typeof browser>) => {
    await vi.waitFor(() => expect(journal(profile)).toEqual([]));
    expect(profile.holds.size).toBe(0);
};
const sent = () => new CollectSent(new TaxiError("NETWORK_ERROR", "taxi: lost"));
const refused = (code: string) => new TaxiError(code, `taxi: ${code}`);
const calls = (collect: ReturnType<typeof vi.fn>) => collect.mock.calls.length;
const coinOf = (collect: ReturnType<typeof vi.fn>, call: number) => collect.mock.calls[call][2];

describe("collecting what a Taxi holds for this wallet", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    });
    afterEach(() => vi.useRealTimers());

    it("collects a free entry with the smallest coin that carries it, held from before the call until spent", async () => {
        const profile = browser();
        const onCollected = vi.fn();
        const collect = vi.fn(async () => {
            await kept(profile, A);
            profile.spent.add(keyOf(A));
            return RELEASE;
        });
        tab(profile, collect, { onCollected }).update(TAXI, [held()]);

        await vi.waitFor(() => expect(onCollected).toHaveBeenCalledWith(TAXI, held(), RELEASE));
        expect(collect).toHaveBeenCalledWith(TAXI, held(), A, expect.anything());
        await freed(profile);
    });

    it("collects an entry with a fare only on a tap", async () => {
        const profile = browser();
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect);
        queue.update(TAXI, [held({ fareSats: "10" })]);

        await vi.waitFor(() =>
            expect(queue.snapshot().held.get(KEY)).toMatchObject({ coin: true, busy: false }),
        );
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(collect).not.toHaveBeenCalled();
        queue.collect(KEY, held({ fareSats: "10" }));
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
    });

    it("ignores a tap on a fare the Taxi has changed since it was shown", async () => {
        const profile = browser();
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect);
        queue.update(TAXI, [held({ fareSats: "20" })]);
        queue.collect(KEY, held({ fareSats: "10" }));
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(collect).not.toHaveBeenCalled();
    });

    it("reserves and frees only its own taxi-collect rows", async () => {
        const profile = browser();
        const foreign: JournalRow = {
            id: "taxi-send:foreign",
            outpoints: [pointOf(B)],
            phase: "submitting",
        };
        profile.rows.set(foreign.id, foreign);
        profile.holds.set(foreign.id, [keyOf(B)]);
        const collect = vi.fn(async () => {
            profile.spent.add(keyOf(A));
            return RELEASE;
        });
        tab(profile, collect).update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(profile.rows.has(ID)).toBe(false));
        expect(profile.rows.get(foreign.id)).toEqual(foreign);
        expect(profile.holds.get(foreign.id)).toEqual([keyOf(B)]);
    });

    it.each([
        ["the client refused the graph", refused("COLLECT_REFUSED")],
        ["the Taxi refused to prepare it", refused("custody_release_awaiting_liquidity")],
    ])(
        "frees the coin at once when %s before any CollectSent, then retries on the backoff only",
        async (_, error) => {
            const profile = browser();
            const collect = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(RELEASE);
            const queue = tab(profile, collect);
            queue.update(TAXI, [held()]);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
            await freed(profile);

            for (let i = 0; i < 3; i++) queue.update(TAXI, [held({ updatedAt: 2 + i })]);
            await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS / 2);
            expect(calls(collect)).toBe(1);
            await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        },
    );

    it("keeps the coin after CollectSent and collects again with it while the entry is held and collectable", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE);
        const queue = tab(profile, collect);
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(0);
        await kept(profile, A);

        queue.update(TAXI, [held({ updatedAt: 2 })]);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        expect(coinOf(collect, 1)).toBe(A);
    });

    it("frees nothing on a prepare error once an attempt ended in CollectSent", async () => {
        const profile = browser();
        const collect = vi
            .fn()
            .mockRejectedValueOnce(sent())
            .mockRejectedValue(refused("custody_release_in_progress"));
        tab(profile, collect).update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(0);
        await kept(profile, A);
    });

    it("switches to another coin once the Taxi refuses the one it retried, and never picks that one again", async () => {
        const profile = browser();
        const collect = vi
            .fn()
            .mockRejectedValueOnce(sent())
            .mockRejectedValueOnce(refused("custody_owner_coin_invalid"))
            .mockRejectedValue(sent());
        tab(profile, collect).update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        expect(coinOf(collect, 1)).toBe(A);

        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS * 2);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(3));
        expect(coinOf(collect, 2)).toBe(B);
        await vi.advanceTimersByTimeAsync(0);
        await kept(profile, B);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS * 4);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(4));
        expect(coinOf(collect, 3)).toBe(B);
    });

    it.each([
        [
            "the next coin",
            "operator key tweaks, which a Taxi from before 1476025c leaves off",
            [new Uint8Array(32)],
            B,
        ],
        ["the same coin", "no operator key tweaks", undefined, A],
    ])(
        "tries %s after the client refuses the release of a coin with %s",
        async (_, __, operatorKeyTweaks, next) => {
            const profile = browser();
            const first = { ...A, operatorKeyTweaks } as ExtendedVirtualCoin;
            const getCoins = async () => [first, B].filter((c) => !profile.isHeld(c));
            const collect = vi
                .fn()
                .mockRejectedValueOnce(refused("COLLECT_REFUSED"))
                .mockResolvedValue(RELEASE);
            tab(profile, collect, { getCoins }).update(TAXI, [held()]);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
            expect(coinOf(collect, 0)).toBe(first);
            await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
            expect(keyOf(coinOf(collect, 1))).toBe(keyOf(next));
        },
    );

    it("frees a kept coin that is spent elsewhere and waits a retry before picking another", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE);
        tab(profile, collect).update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        profile.spent.add(keyOf(A));

        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await freed(profile);
        expect(calls(collect)).toBe(1);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        expect(coinOf(collect, 1)).toBe(B);
    });

    it("keeps the coin while a release is in flight and frees it once its txid appears", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValueOnce(sent());
        const queue = tab(profile, collect);
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());

        queue.update(TAXI, [held({ state: "releasing", collectable: false, updatedAt: 2 })]);
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2);
        await kept(profile, A);
        queue.update(TAXI, [
            held({ state: "released", collectable: false, releaseTxid: RELEASE, updatedAt: 3 }),
        ]);
        await freed(profile);
        expect(calls(collect)).toBe(1);
    });

    it.each([
        ["forfeit", held({ state: "forfeit", collectable: false, updatedAt: 2 })],
        ["held but not collectable", held({ collectable: false, updatedAt: 2 })],
    ])("frees a coin CollectSent kept once the entry is %s", async (_, next) => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValueOnce(sent());
        const queue = tab(profile, collect);
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());

        queue.update(TAXI, [next]);
        await freed(profile);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(calls(collect)).toBe(1);
    });

    it.each([
        [
            "names no release",
            () => Promise.reject(sent()),
            held({ state: "releasing", collectable: false, updatedAt: 2 }),
        ],
        ["took the collect but still lists it held", async () => RELEASE, held({ updatedAt: 2 })],
    ])(
        "frees a kept coin once its Taxi %s for a while, and collects nothing more",
        async (_, attempt, next) => {
            const profile = browser();
            const collect = vi.fn(attempt);
            const queue = tab(profile, collect, { collected: () => false, onCollected: undefined });
            queue.update(TAXI, [held()]);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());

            queue.update(TAXI, [next]);
            await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2);
            expect(profile.holds.get(ID)).toEqual([keyOf(A)]);
            queue.update(TAXI, [{ ...next, updatedAt: 3 }]);
            await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2);
            await freed(profile);
            await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
            expect(calls(collect)).toBe(1);
        },
    );

    it.each([
        ["forfeit", held({ state: "forfeit", collectable: false, updatedAt: 2 })],
        [
            "released under a txid no record holds",
            held({ state: "released", releaseTxid: RELEASE, updatedAt: 2 }),
        ],
    ])(
        "cools a Taxi that lists an entry it took a signature for as %s with the coin unspent",
        async (_, next) => {
            const profile = browser();
            const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE);
            const queue = tab(profile, collect);
            queue.update(TAXI, [held()]);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());

            queue.update(TAXI, [next, held({ transferId: "t2" })]);
            await freed(profile);
            await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
            expect(calls(collect)).toBe(1);
        },
    );

    it("frees without cooling its Taxi a coin the release spent, though no record names that release", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE);
        const queue = tab(profile, collect, { collected: () => false });
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());

        profile.spent.add(keyOf(A));
        queue.update(TAXI, [
            held({ state: "released", releaseTxid: RELEASE, updatedAt: 2 }),
            held({ transferId: "t2" }),
        ]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        expect(coinOf(collect, 1)).toBe(B);
    });

    it("frees a coin it no longer needs while the coin read fails", async () => {
        const profile = browser();
        let down = false;
        const getCoins = async () => {
            if (down) throw new Error("indexer: down");
            return [A, B].filter((c) => !profile.isHeld(c) && !profile.spent.has(keyOf(c)));
        };
        const collect = vi.fn().mockRejectedValueOnce(sent());
        const queue = tab(profile, collect, { getCoins });
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(0);

        down = true;
        queue.update(TAXI, [
            held({ state: "forfeit", collectable: false, updatedAt: 2 }),
            held({ transferId: "t2" }),
        ]);
        await freed(profile);
    });

    it("frees the coin at the attempt cap and waits long before trying again", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValue(sent());
        tab(profile, collect).update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await kept(profile, A);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(COLLECT_ATTEMPTS));
        await freed(profile);

        await vi.advanceTimersByTimeAsync(COLLECT_CAP_BACKOFF_MS - COLLECT_MAX_RETRY_MS);
        expect(calls(collect)).toBe(COLLECT_ATTEMPTS);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        await vi.waitFor(() => expect(calls(collect)).toBeGreaterThan(COLLECT_ATTEMPTS));
    });

    it("treats a reservation left mid-call as CollectSent after a reload", async () => {
        const profile = browser();
        const hung = vi.fn(() => new Promise<string>(() => {}));
        const before = tab(profile, hung);
        before.update(TAXI, [held()]);
        await vi.waitFor(() => expect(hung).toHaveBeenCalledOnce());
        before.dispose();

        const collect = vi.fn().mockRejectedValue(refused("custody_release_in_progress"));
        tab(profile, collect).update(TAXI, [held()]);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS / 2);
        expect(collect).not.toHaveBeenCalled();
        await kept(profile, A);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        expect(coinOf(collect, 0)).toBe(A);
        await vi.advanceTimersByTimeAsync(0);
        await kept(profile, A);
    });

    it("retries a resume soon while the wallet cannot read the coin it kept, and charges its Taxi no attempt", async () => {
        const profile = browser();
        const before = tab(profile, vi.fn().mockRejectedValue(sent()));
        before.update(TAXI, [held()]);
        await vi.waitFor(() => expect(journal(profile)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(0);
        before.dispose();

        const findCoin = vi.fn(async () => A);
        for (let i = 0; i < COLLECT_ATTEMPTS; i++)
            findCoin.mockRejectedValueOnce(new Error("worker: timed out"));
        const collect = vi.fn(async () => RELEASE);
        tab(profile, collect, { findCoin }).update(TAXI, [held()]);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS * (COLLECT_ATTEMPTS + 2));
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        expect(coinOf(collect, 0)).toBe(A);
        expect(profile.storage.getItem("taxiCollectCooling")).toBeNull();
    });

    it("carries a tapped collect on after a reload while the fare is the one accepted", async () => {
        const profile = browser();
        const before = tab(profile, vi.fn().mockRejectedValue(sent()));
        before.update(TAXI, [held({ fareSats: "10" })]);
        before.collect(KEY, held({ fareSats: "10" }));
        await vi.waitFor(() => expect(journal(profile)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(0);
        before.dispose();

        const collect = vi.fn(async () => RELEASE);
        tab(profile, collect).update(TAXI, [held({ fareSats: "10" })]);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        expect(coinOf(collect, 0)).toBe(A);
    });

    it("collects nothing when the entry moves on while its coin is being reserved", async () => {
        const profile = browser();
        const reservations = profile.reservations;
        let resume!: () => void;
        const gate = new Promise<void>((resolve) => (resume = resolve));
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect, {
            reservations: {
                ...reservations,
                reserve: async (...args) => {
                    const hold = await reservations.reserve(...args);
                    await gate;
                    return hold;
                },
            },
        });
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(profile.holds.size).toBe(1));

        queue.update(TAXI, [held({ state: "forfeit", collectable: false, updatedAt: 2 })]);
        resume();
        await freed(profile);
        expect(collect).not.toHaveBeenCalled();
    });

    it("keeps a collected coin the indexer has not seen spent until the Taxi reports the release", async () => {
        const profile = browser();
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect, { collected: () => false, onCollected: undefined });
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(journal(profile)).toMatchObject([{ phase: "submitted" }]));
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2);
        expect(profile.holds.get(ID)).toEqual([keyOf(A)]);

        queue.update(TAXI, [
            held({ state: "released", collectable: false, releaseTxid: RELEASE, updatedAt: 2 }),
        ]);
        await freed(profile);
        expect(calls(collect)).toBe(1);
    });

    it("can resume after an acknowledged return never reaches the wallet", async () => {
        const profile = browser();
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect, { onCollected: undefined });
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(journal(profile)).toMatchObject([{ phase: "submitted" }]));
        await vi.advanceTimersByTimeAsync(
            COLLECT_ORPHAN_MS + COLLECT_CAP_BACKOFF_MS + COLLECT_RETRY_MS,
        );
        expect(collect).toHaveBeenCalledTimes(2);
    });

    it("does not let a sender acknowledgement become a permanent in-tab completion", async () => {
        const profile = browser();
        const collect = vi.fn(async () => RELEASE);
        const unverified = { collected: () => false, onCollected: undefined };
        const first = tab(profile, collect, unverified);
        first.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        await vi.waitFor(() =>
            expect(
                JSON.parse(profile.storage.getItem("taxiCollectKept") ?? "{}") as Record<
                    string,
                    number
                >,
            ).toHaveProperty(KEY),
        );
        await vi.waitFor(() =>
            expect(journal(profile)).toMatchObject([{ phase: "submitted", claimTxid: RELEASE }]),
        );
        expect(profile.holds.get(ID)).toEqual([keyOf(A)]);
        first.setActive(false);

        const second = tab(profile, vi.fn(), unverified);
        second.update(TAXI, [held({ state: "releasing", collectable: false, updatedAt: 2 })]);
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS + COLLECT_RETRY_MS);
        await freed(profile);
        expect(calls(collect)).toBe(1);
        const cooling = JSON.parse(profile.storage.getItem("taxiCollectCooling") ?? "{}") as Record<
            string,
            number
        >;
        expect(cooling[TAXI]).toBeGreaterThan(Date.now());

        first.update(TAXI, [held({ updatedAt: 3 })]);
        first.setActive(true);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(calls(collect)).toBe(1);
        await vi.advanceTimersByTimeAsync(COLLECT_CAP_BACKOFF_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
    });

    it("runs one collect at a time across tabs", async () => {
        const profile = browser();
        const lock = mutex();
        let finish!: (txid: string) => void;
        const first = vi.fn(
            () =>
                new Promise<string>((resolve) => {
                    finish = (txid) => {
                        profile.spent.add(keyOf(A));
                        resolve(txid);
                    };
                }),
        );
        const second = vi.fn(async () => RELEASE);
        tab(profile, first, { coordinate: lock }).update(TAXI, [held()]);
        await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
        tab(profile, second, { coordinate: lock }).update(TAXI, [held()]);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(second).not.toHaveBeenCalled();

        finish(RELEASE);
        await freed(profile);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(second).not.toHaveBeenCalled();
    });

    it("stops collecting an entry automatically once it is no longer free, freeing the coin CollectSent kept", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE);
        const queue = tab(profile, collect);
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());

        queue.update(TAXI, [held({ fareSats: "5", updatedAt: 2 })]);
        await freed(profile);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(calls(collect)).toBe(1);
        queue.collect(KEY, held({ fareSats: "5", updatedAt: 2 }));
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
    });

    it("retries a tapped fare automatically only while it is the fare the tap accepted", async () => {
        const profile = browser();
        const collect = vi.fn().mockRejectedValue(sent());
        const queue = tab(profile, collect);
        queue.update(TAXI, [held({ fareSats: "10" })]);
        queue.collect(KEY, held({ fareSats: "10" }));
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        queue.update(TAXI, [held({ fareSats: "10", updatedAt: 2 })]);
        await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));

        queue.update(TAXI, [held({ fareSats: "20", updatedAt: 3 })]);
        await freed(profile);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(calls(collect)).toBe(2);
    });

    it("shows an entry no coin can carry out and collects nothing", async () => {
        const profile = browser();
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect);
        queue.update(TAXI, [held({ neededSats: "5000" })]);
        await vi.waitFor(() =>
            expect(queue.snapshot().held.get(KEY)).toMatchObject({ coin: false }),
        );
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(collect).not.toHaveBeenCalled();
        expect(profile.holds.size).toBe(0);
    });

    it("collects nothing while the wallet is locked", async () => {
        const profile = browser();
        let unlocked = false;
        const collect = vi.fn(async () => RELEASE);
        const queue = tab(profile, collect, { allowed: () => unlocked });
        queue.update(TAXI, [held()]);
        await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS);
        expect(collect).not.toHaveBeenCalled();

        unlocked = true;
        queue.wake();
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
    });

    it.each([
        ["held", (updatedAt: number) => held({ updatedAt })],
        [
            "releasing",
            (updatedAt: number) => held({ state: "releasing", collectable: false, updatedAt }),
        ],
    ])(
        "frees a kept coin on time however often its Taxi lists the entry %s for an instant",
        async (_, listed) => {
            const profile = browser();
            const collect = vi.fn().mockRejectedValueOnce(sent());
            const queue = tab(profile, collect);
            queue.update(TAXI, [held()]);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
            await vi.advanceTimersByTimeAsync(0);
            queue.update(TAXI, []);
            for (let i = 0; i < 3; i++) {
                await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.3);
                queue.update(TAXI, [listed(2 + i)]);
                queue.update(TAXI, []);
            }
            await kept(profile, A);
            await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.2);
            await freed(profile);
            expect(calls(collect)).toBe(1);
        },
    );

    it("frees a kept coin on time when its Taxi turns the entry back to held only while a retry starts", async () => {
        const profile = browser();
        let open: (() => void) | undefined;
        const findCoin = async (outpoint: HeldOutpoint) => {
            await new Promise<void>((resolve) => (open = resolve));
            return [A, B].find((c) => keyOf(c) === keyOf(outpoint));
        };
        const releasing = (updatedAt: number) =>
            held({ state: "releasing", collectable: false, updatedAt });
        const collect = vi.fn().mockRejectedValueOnce(sent());
        const queue = tab(profile, collect, { findCoin });
        queue.update(TAXI, [held()]);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
        for (let i = 0; i < 3; i++) {
            queue.update(TAXI, [releasing(2 + 2 * i)]);
            await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.3);
            queue.update(TAXI, [held({ updatedAt: 3 + 2 * i })]);
            await vi.waitFor(() => expect(open).toBeDefined());
            queue.update(TAXI, [releasing(4 + 2 * i)]);
            open!();
            open = undefined;
        }
        await kept(profile, A);
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.2);
        await freed(profile);
        expect(calls(collect)).toBe(1);
    });

    it("frees a kept coin on time across a reload once its Taxi goes quiet", async () => {
        const profile = browser();
        const first = tab(profile, vi.fn().mockRejectedValue(sent()));
        first.update(TAXI, [held()]);
        await vi.waitFor(() => expect(journal(profile)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(0);
        first.update(TAXI, []);
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.6);
        first.dispose();

        const reloaded = tab(profile, vi.fn());
        reloaded.wake();
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.3);
        await kept(profile, A);
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.2);
        await freed(profile);
    });

    it("lets no entry of a Taxi whose kept coin ran out take a coin for long, across a reload, until a tap", async () => {
        const profile = browser();
        const first = tab(profile, vi.fn().mockRejectedValue(sent()));
        first.update(TAXI, [held()]);
        await vi.waitFor(() => expect(journal(profile)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(0);
        first.update(TAXI, [held({ state: "releasing", collectable: false, updatedAt: 2 })]);
        await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS);
        await freed(profile);
        first.dispose();

        const collect = vi.fn(async () => RELEASE);
        const reloaded = tab(profile, collect);
        const free = held({ updatedAt: 3 });
        const charging = held({ transferId: "t2", fareSats: "10" });
        reloaded.update(TAXI, [free, charging]);
        await vi.advanceTimersByTimeAsync(COLLECT_CAP_BACKOFF_MS * 0.9);
        expect(collect).not.toHaveBeenCalled();
        reloaded.collect(`${TAXI} t2`, charging);
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
        expect(collect).toHaveBeenCalledWith(TAXI, free, expect.anything(), expect.anything());
        expect(collect).toHaveBeenCalledWith(TAXI, charging, expect.anything(), expect.anything());
    });

    describe("past the bound", () => {
        const releasing = () => held({ state: "releasing", collectable: false, updatedAt: 2 });
        const paid = () =>
            held({ state: "released", collectable: false, releaseTxid: RELEASE, updatedAt: 3 });
        const other = held({ transferId: "t2" });
        const cooled = (profile: ReturnType<typeof browser>) =>
            (
                JSON.parse(profile.storage.getItem("taxiCollectCooling") ?? "{}") as Record<
                    string,
                    number
                >
            )[TAXI];
        const keep = async (
            profile: ReturnType<typeof browser>,
            collect = vi.fn().mockRejectedValueOnce(sent()),
        ) => {
            const queue = tab(profile, collect);
            queue.update(TAXI, [held()]);
            await vi.waitFor(() => expect(journal(profile)).toHaveLength(1));
            await vi.advanceTimersByTimeAsync(0);
            return queue;
        };
        const late = () => vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS + COLLECT_RETRY_MS);
        // As takeHeld does, the release a listing names is recorded before the queue hears it.
        const listPaid = (profile: ReturnType<typeof browser>, queue: HeldCollectQueue) => {
            profile.released.add(KEY);
            queue.update(TAXI, [paid(), other]);
        };

        it.each([
            [
                "hears the listing before it checks",
                async (profile: ReturnType<typeof browser>) => {
                    (await keep(profile)).dispose();
                    await late();
                    const collect = vi.fn(async () => RELEASE);
                    listPaid(profile, tab(profile, collect));
                    return collect;
                },
            ],
            [
                "checks before the listing",
                async (profile: ReturnType<typeof browser>) => {
                    (await keep(profile)).dispose();
                    await late();
                    const collect = vi.fn(async () => RELEASE);
                    const reopened = tab(profile, collect);
                    reopened.wake();
                    await vi.advanceTimersByTimeAsync(0);
                    listPaid(profile, reopened);
                    return collect;
                },
            ],
            [
                "unlocks on the entries from before the lock",
                async (profile: ReturnType<typeof browser>) => {
                    const collect = vi
                        .fn()
                        .mockRejectedValueOnce(sent())
                        .mockResolvedValue(RELEASE);
                    const queue = await keep(profile, collect);
                    queue.update(TAXI, [releasing()]);
                    queue.setActive(false);
                    await late();
                    queue.setActive(true);
                    await vi.advanceTimersByTimeAsync(0);
                    listPaid(profile, queue);
                    return collect;
                },
            ],
            [
                "hears the listing while it frees the coin",
                async (profile: ReturnType<typeof browser>) => {
                    (await keep(profile)).dispose();
                    await late();
                    const base = profile.reservations;
                    let open: (() => void) | undefined;
                    const free = vi.fn(async (id: string) => {
                        await new Promise<void>((resolve) => (open = resolve));
                        return base.free(id);
                    });
                    const collect = vi.fn(async () => RELEASE);
                    const reopened = tab(profile, collect, {
                        reservations: { ...base, free },
                    });
                    reopened.wake();
                    await vi.waitFor(() => expect(free).toHaveBeenCalledOnce());
                    listPaid(profile, reopened);
                    open!();
                    return collect;
                },
            ],
        ])(
            "lets a Taxi that named its release keep collecting when a page %s",
            async (_, comeBack) => {
                const profile = browser();
                const collect = await comeBack(profile);
                await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
                expect(collect).toHaveBeenCalledWith(
                    TAXI,
                    other,
                    expect.anything(),
                    expect.anything(),
                );
                expect(cooled(profile) ?? 0).toBe(0);
            },
        );

        it("frees without cooling its Taxi a coin another tab collected with while this one waited", async () => {
            const profile = browser();
            const lock = mutex();
            let settle: ((txid: string) => void) | undefined;
            const first = vi.fn(() => new Promise<string>((resolve) => (settle = resolve)));
            tab(profile, first, { coordinate: lock }).update(TAXI, [held()]);
            await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
            const second = vi.fn(async () => RELEASE);
            tab(profile, second, { coordinate: lock }).update(TAXI, [held()]);
            await late();
            settle!(RELEASE);
            await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
            await freed(profile);
            expect(second).not.toHaveBeenCalled();
            expect(cooled(profile) ?? 0).toBe(0);
        });

        it("keeps a Taxi cooled that names, after its kept coin ran out, a release no record holds", async () => {
            const profile = browser();
            (await keep(profile)).dispose();
            await late();
            const collect = vi.fn(async () => RELEASE);
            const reopened = tab(profile, collect);
            reopened.wake();
            await vi.advanceTimersByTimeAsync(0);
            reopened.update(TAXI, [paid(), other]);
            await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
            expect(collect).not.toHaveBeenCalled();
            expect(cooled(profile)).toBeGreaterThan(Date.now());
        });

        it("frees without cooling its Taxi a collected coin a reload finds unlisted, once its release is recorded", async () => {
            const profile = browser();
            const before = tab(
                profile,
                vi.fn(async () => RELEASE),
                { collected: () => false },
            );
            before.update(TAXI, [held()]);
            await vi.waitFor(() =>
                expect(journal(profile)).toMatchObject([{ phase: "submitted" }]),
            );
            before.dispose();

            tab(profile, vi.fn()).wake();
            await freed(profile);
            expect(cooled(profile) ?? 0).toBe(0);
        });

        it("frees a kept coin whose release was recorded though its Taxi no longer lists the entry", async () => {
            const profile = browser();
            const queue = await keep(profile);
            profile.released.add(KEY);
            queue.update(TAXI, [paid()]);
            queue.update(TAXI, []);
            await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS);
            await freed(profile);
            expect(cooled(profile) ?? 0).toBe(0);
        });

        it.each([
            [
                "the free",
                (profile: ReturnType<typeof browser>) => {
                    const base = profile.reservations;
                    let failed = false;
                    const free = async (id: string) => {
                        if (!failed && Date.now() >= COLLECT_ORPHAN_MS) {
                            failed = true;
                            throw new Error("service worker: timeout");
                        }
                        return base.free(id);
                    };
                    return { reservations: { ...base, free } };
                },
            ],
            [
                "the lock",
                () => {
                    const lock = mutex();
                    let failed = false;
                    const coordinate = (run: () => Promise<void>) => {
                        if (failed || Date.now() < COLLECT_ORPHAN_MS) return lock(run);
                        failed = true;
                        return Promise.reject(new Error("identity: service worker gone"));
                    };
                    return { coordinate };
                },
            ],
        ])(
            "frees a kept coin soon after the bound when %s fails once there",
            async (_, failing) => {
                const profile = browser();
                vi.setSystemTime(0);
                const queue = tab(profile, vi.fn().mockRejectedValue(sent()), failing(profile));
                queue.update(TAXI, [held()]);
                await vi.waitFor(() => expect(journal(profile)).toHaveLength(1));
                await vi.advanceTimersByTimeAsync(0);
                queue.update(TAXI, [releasing()]);
                await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS + COLLECT_RETRY_MS * 2);
                await freed(profile);
            },
        );

        it("trusts no stamp from a clock that ran ahead", async () => {
            const profile = browser();
            (await keep(profile, vi.fn().mockRejectedValue(sent()))).dispose();
            profile.storage.setItem(
                "taxiCollectKept",
                JSON.stringify({ [KEY]: Date.now() + 86_400_000 }),
            );
            tab(profile, vi.fn()).update(TAXI, [releasing()]);
            await late();
            await freed(profile);
        });

        it("trusts no cool-off longer than one, and checks again no sooner for it", async () => {
            const profile = browser();
            profile.storage.setItem(
                "taxiCollectCooling",
                JSON.stringify({ [TAXI]: Date.now() + 30 * 86_400_000 }),
            );
            const base = profile.reservations;
            const list = vi.fn(base.list);
            const collect = vi.fn(async () => {
                profile.spent.add(keyOf(A));
                return RELEASE;
            });
            const queue = tab(profile, collect, { reservations: { ...base, list } });
            queue.update(TAXI, [held()]);
            await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
            await freed(profile);
            const checks = calls(list);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(calls(list) - checks).toBeLessThan(3);
            queue.dispose();
        });
    });
});
