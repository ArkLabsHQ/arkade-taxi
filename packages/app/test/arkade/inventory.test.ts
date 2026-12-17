import { describe, expect, it } from "vitest";
import { selectOperatorFunding } from "../../src/arkade/inventory";
import { fundingCoin, runtimeSafety } from "../fixtures";

const select = (over: Partial<Parameters<typeof selectOperatorFunding>[0]> = {}) =>
    selectOperatorFunding({
        spendable: [
            fundingCoin({ value: 338 }),
            fundingCoin({ vout: 1, value: 10000, expiresAtHeight: 900001 }),
        ],
        reserved: [],
        requiredSats: 338n,
        safety: runtimeSafety(),
        nowMs: 1757000000000,
        maxSnapshotAgeMs: 30000,
        minExpiryHeadroomBlocks: 144n,
        minExpiryHeadroomSeconds: 86400n,
        renewalThresholdSeconds: 259200n,
        minReserveSats: 10000n,
        dustSats: 330n,
        ...over,
    });

describe("selectOperatorFunding", () => {
    it("funds the exact topup plus sats fare and leaves unreserved reserve", () => {
        expect(select()).toMatchObject({
            totalValue: 338n,
            batchExpiry: { kind: "height", value: 900000n },
        });
        expect(select().inputs).toHaveLength(1);
    });
    it("orders multiple inputs by expiry, value, txid and vout without mutating the wallet", () => {
        const coins = [
            fundingCoin({ txid: "cc".repeat(32), value: 100, vout: 1 }),
            fundingCoin({ txid: "aa".repeat(32), value: 100, vout: 2 }),
            fundingCoin({ txid: "aa".repeat(32), value: 100, vout: 0 }),
            fundingCoin({ value: 38, vout: 3, expiresAtHeight: 900001 }),
            fundingCoin({ value: 50 }),
        ];
        const before = [...coins];
        const selection = select({ spendable: coins, requiredSats: 350n, minReserveSats: 0n });
        expect(selection.inputs.map((c) => [c.value, c.txid.slice(0, 2), c.vout])).toEqual([
            [50, "bb", 0],
            [100, "aa", 0],
            [100, "aa", 2],
            [100, "cc", 1],
        ]);
        expect(selection.totalValue).toBe(350n);
        expect(selection.batchExpiry).toEqual({ kind: "height", value: 900000n });
        expect(coins).toEqual(before);
    });
    it("excludes reserved outpoints from both funding and reserve", () => {
        expect(() => select({ reserved: [{ txid: "bb".repeat(32), vout: 1 }] })).toThrow(
            /inventory|reserve/,
        );
    });
    it("requires reserve after reserving whole inputs, without spending unconfirmed change", () => {
        expect(() => select({ spendable: [fundingCoin({ value: 10338 })] })).toThrow(
            /inventory|reserve/,
        );
    });
    it.each([1n, 280n, 284n])(
        "uses a later compatible input when an earlier coin would consume reserve for %s sats",
        (requiredSats) => {
            const reserve = fundingCoin({ value: 99000 });
            const funding = fundingCoin({ vout: 1, value: 1000, expiresAtHeight: 900001 });
            const selection = select({ spendable: [reserve, funding], requiredSats });
            expect(selection.inputs).toEqual([funding]);
            expect(selection.totalValue).toBe(1000n);
            expect(selection.totalValue - requiredSats).toBeGreaterThanOrEqual(330n);
            expect(selection.batchExpiry).toEqual({ kind: "height", value: 900001n });
        },
    );
    it("does not fund a small topup by reserving the only large coin", () => {
        expect(() =>
            select({ spendable: [fundingCoin({ value: 100000 })], requiredSats: 280n }),
        ).toThrow(/inventory|reserve/);
    });
    it.each([{ txid: "invalid" }, { vout: -1 }, { vout: 4294967296 }])(
        "does not count malformed inventory %s toward reserve",
        (over) => {
            expect(() =>
                select({
                    spendable: [
                        fundingCoin({ value: 338 }),
                        fundingCoin({ ...over, value: 10000, expiresAtHeight: 900001 }),
                    ],
                }),
            ).toThrow();
        },
    );
    it.each([
        { expiresAtHeight: undefined },
        { expiresAtHeight: 700100 },
        { isSpent: true },
        { isSwept: true },
        { isUnrolled: true },
        { spentBy: "tx" },
        { settledBy: "tx" },
        { value: Number.MAX_SAFE_INTEGER + 1 },
    ])("never selects unsafe input %s", (over) => {
        expect(() => select({ spendable: [fundingCoin(over)], minReserveSats: 0n })).toThrow();
    });
    it("rejects stale, unsynchronized and unknown chain snapshots", () => {
        for (const over of [
            { checkedAt: 1756999900000 },
            { walletSynced: false },
            { chainHeight: null },
            { chainTime: null },
            { blockers: ["intent_locks_unavailable"] },
        ]) {
            expect(() => select({ safety: runtimeSafety(over) })).toThrow(/verified/);
        }
    });
    it("uses timestamp headroom against MTP and keeps expiry domains separate", () => {
        const timed = fundingCoin({
            txid: "dd".repeat(32),
            value: 338,
            expiresAtHeight: undefined,
            expiresAt: new Date(1757086400000),
        });
        expect(select({ spendable: [timed], minReserveSats: 0n }).batchExpiry).toEqual({
            kind: "time",
            value: 1757086400n,
        });
        expect(() =>
            select({ spendable: [timed], minReserveSats: 0n, minExpiryHeadroomSeconds: 86401n }),
        ).toThrow();
        expect(() =>
            select({
                spendable: [fundingCoin({ value: 200 }), { ...timed, value: 200 }],
                minReserveSats: 0n,
            }),
        ).toThrow(/inventory/);
    });
    it("deterministically chooses one sufficient domain without comparing its expiry to the other", () => {
        const timed = fundingCoin({
            txid: "dd".repeat(32),
            expiresAtHeight: undefined,
            expiresAt: new Date(1757086400000),
        });
        const height = fundingCoin();
        expect(select({ spendable: [timed, height], minReserveSats: 0n }).inputs).toEqual([height]);
        expect(select({ spendable: [height, timed], minReserveSats: 0n }).inputs).toEqual([height]);
    });
    it("combines coins rather than paying itself change below dust", () => {
        const selection = select({
            spendable: [
                fundingCoin({ txid: "cc".repeat(32), value: 330 }),
                fundingCoin({ value: 660 }),
                fundingCoin({ vout: 1, value: 20000 }),
            ],
            requiredSats: 1n,
        });
        expect(selection.inputs.map((coin) => coin.value)).toEqual([330, 660]);
        expect(selection.totalValue).toBe(990n);
    });
    it("refuses funding whose only change would be stranded below dust", () => {
        expect(() =>
            select({
                spendable: [fundingCoin({ txid: "cc".repeat(32), value: 330 })],
                requiredSats: 1n,
                minReserveSats: 0n,
            }),
        ).toThrow(/inventory/);
    });
    it("never funds from a coin the SDK's VtxoManager is about to renew", () => {
        const expiringIn = (days: number) =>
            fundingCoin({
                txid: "dd".repeat(32),
                value: 338,
                expiresAtHeight: undefined,
                expiresAt: new Date((Math.floor(Date.now() / 1000) + days * 86_400) * 1000),
            });
        expect(() => select({ spendable: [expiringIn(2)], minReserveSats: 0n })).toThrow(
            /inventory/,
        );
        expect(select({ spendable: [expiringIn(4)], minReserveSats: 0n }).inputs).toHaveLength(1);
    });
    it("rejects duplicate outpoints rather than counting value twice", () => {
        const coin = fundingCoin({ value: 200 });
        expect(() => select({ spendable: [coin, coin], minReserveSats: 0n })).toThrow();
    });
});

describe("selectOperatorFunding for owed asset units", () => {
    const ID = "ab".repeat(34);
    const carrying = (units: bigint, over: Parameters<typeof fundingCoin>[0] = {}) =>
        fundingCoin({ ...over, assets: [{ assetId: ID, amount: units }] });
    const owe = (units: bigint, spendable: ReturnType<typeof fundingCoin>[], requiredSats = 330n) =>
        select({ spendable, requiredSats, minReserveSats: 0n, asset: { assetId: ID, units } });

    it("takes a coin carrying the owed units and counts its sats", () => {
        const coin = carrying(7n, { value: 660 });
        const selection = owe(5n, [coin, fundingCoin({ vout: 1, value: 10_000 })]);
        expect(selection.inputs).toEqual([coin]);
        expect(selection.totalValue).toBe(660n);
    });

    it("tops a sats-poor asset coin up with a plain coin", () => {
        const coin = carrying(7n, { value: 330 });
        const plain = fundingCoin({ vout: 1, value: 1_000 });
        const selection = owe(5n, [plain, coin], 1_330n);
        expect(selection.inputs).toEqual([coin, plain]);
        expect(selection.totalValue).toBe(1_330n);
    });

    it("gathers the owed units across coins", () => {
        const three = carrying(3n, { vout: 1, value: 400 });
        const four = carrying(4n, { vout: 2, value: 400 });
        expect(owe(5n, [three, four]).inputs).toEqual([three, four]);
    });

    it("keeps a coin that also carries another asset, whose units the change returns", () => {
        const both = fundingCoin({
            value: 660,
            assets: [
                { assetId: ID, amount: 7n },
                { assetId: "cd".repeat(34), amount: 9n },
            ],
        });
        expect(owe(5n, [both]).inputs).toEqual([both]);
    });

    it("refuses when the inventory does not hold the owed units", () => {
        expect(() => owe(5n, [carrying(4n, { value: 10_000 })])).toThrow(/inventory/);
    });

    it("never takes a coin carrying only other assets", () => {
        const other = fundingCoin({
            value: 10_000,
            assets: [{ assetId: "cd".repeat(34), amount: 9n }],
        });
        expect(() => owe(5n, [other])).toThrow(/inventory/);
    });

    it("still never funds a plain request from an asset coin", () => {
        expect(() =>
            select({ spendable: [carrying(7n, { value: 10_000 })], minReserveSats: 0n }),
        ).toThrow(/inventory/);
    });
});
