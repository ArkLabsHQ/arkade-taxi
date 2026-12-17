import { describe, expect, it, vi } from "vitest";
import type { ExtendedVirtualCoin } from "@arkade-os/sdk";
import type { Outpoint } from "@arkade-taxi/core";
import type { CustodyRecord } from "@arkade-taxi/db";
import type { CustodyReleasePlan } from "../src/custody";
import { custodyRuntime, type CustodyRuntimeDeps } from "../src/custodyRuntime";
import { fundingCoin, NOW, operatorTree, runtimeSafety } from "./fixtures";

const ROW = { advanceId: "adv-1" } as CustodyRecord;
const PLAN = { fundingSats: 1_330n, netSats: 1_000n, netUnits: 0n } as CustodyReleasePlan;
const A = fundingCoin({ txid: "a1".repeat(32), value: 1_430 });
const B = fundingCoin({ txid: "b2".repeat(32), value: 5_000, expiresAtHeight: 900_001 });

function wired(
    over: { coins?: ExtendedVirtualCoin[]; locks?: Outpoint[]; reserved?: Outpoint[] } = {},
    blockers: string[] = [],
) {
    const state = { coins: over.coins ?? [A, B], locks: over.locks ?? [] };
    const deps = {
        config: {
            reconcileIntervalMs: 30_000,
            dust: 330n,
            minExpiryHeadroomBlocks: 144n,
            minExpiryHeadroomSeconds: 86_400n,
            vtxoRenewalThresholdSeconds: 259_200n,
        },
        safety: () => runtimeSafety({ blockers }),
        nowMs: () => NOW * 1000,
        inventory: {
            getSpendableVtxos: vi.fn(async () => state.coins),
            getLockedVtxoOutpoints: async () => state.locks,
        },
        reserved: () => over.reserved ?? [],
    } as unknown as CustodyRuntimeDeps;
    return { runtime: custodyRuntime(deps), state, deps };
}

const outpoints = (coins: readonly Outpoint[]) => coins.map(({ txid, vout }) => ({ txid, vout }));

describe("custody runtime selection", () => {
    it("funds a payout while the reserve is low: that only gates new business (D2)", async () => {
        const { runtime } = wired({}, ["operator_reserve_low", "vtxo_expiry_headroom"]);
        const coins = await runtime.selectFunding({ row: ROW, plan: PLAN });
        expect(coins).toEqual([
            expect.objectContaining({
                txid: A.txid,
                vout: 0,
                value: 1_430n,
                tapTree: operatorTree.encode(),
                spendLeaf: operatorTree.scripts[0],
                assets: [],
            }),
        ]);
    });

    it("still refuses while the Taxi cannot see its own state", async () => {
        const { runtime } = wired({}, ["runtime_stopped"]);
        await expect(runtime.selectFunding({ row: ROW, plan: PLAN })).rejects.toMatchObject({
            code: "runtime_unsafe",
        });
    });

    it("takes a coin whose change clears dust by less than another dust unit", async () => {
        const { runtime } = wired({ coins: [A] });
        await expect(runtime.selectFunding({ row: ROW, plan: PLAN })).resolves.toHaveLength(1);
    });

    it("skips coins another flow reserves, an intent locks, or that need a key tweak", async () => {
        const tweaked = fundingCoin({
            txid: "c3".repeat(32),
            operatorKeyTweaks: [new Uint8Array(32)],
        });
        const { runtime } = wired({
            coins: [tweaked, A, B],
            reserved: [A],
            locks: [],
        });
        expect(outpoints(await runtime.selectFunding({ row: ROW, plan: PLAN }))).toEqual(
            outpoints([B]),
        );
        const locked = wired({ coins: [A, B], locks: [A] });
        expect(outpoints(await locked.runtime.selectFunding({ row: ROW, plan: PLAN }))).toEqual(
            outpoints([B]),
        );
    });

    it("reads a short inventory as insufficient and an unreadable one as unsafe", async () => {
        await expect(
            wired({ coins: [] }).runtime.selectFunding({ row: ROW, plan: PLAN }),
        ).rejects.toMatchObject({
            code: "operator_inventory_insufficient",
        });
        const { runtime, deps } = wired();
        vi.mocked(deps.inventory.getSpendableVtxos).mockRejectedValueOnce(new Error("offline"));
        await expect(runtime.selectFunding({ row: ROW, plan: PLAN })).rejects.toMatchObject({
            code: "runtime_unsafe",
        });
    });
});

describe("custody runtime recheck", () => {
    it("passes while every selected coin is still usable", async () => {
        const { runtime } = wired();
        await expect(
            runtime.recheck({ row: ROW, plan: PLAN, inputs: outpoints([A]) }),
        ).resolves.toBeUndefined();
    });

    it.each([
        ["an intent locks it", (state: { locks: Outpoint[] }) => state.locks.push(A)],
        ["it left the wallet", (state: { coins: ExtendedVirtualCoin[] }) => (state.coins = [B])],
        [
            "it is about to renew",
            (state: { coins: ExtendedVirtualCoin[] }) =>
                (state.coins = [
                    { ...A, expiresAtHeight: undefined, expiresAt: new Date((NOW + 60) * 1000) },
                    B,
                ]),
        ],
    ])("refuses as stale once %s", async (_, change) => {
        const { runtime, state } = wired();
        change(state as never);
        await expect(
            runtime.recheck({ row: ROW, plan: PLAN, inputs: outpoints([A]) }),
        ).rejects.toMatchObject({
            code: "custody_release_stale",
        });
    });

    it("refuses when the same coins no longer select as a set", async () => {
        const { runtime } = wired();
        await expect(
            runtime.recheck({ row: ROW, plan: PLAN, inputs: outpoints([A, B]) }),
        ).rejects.toMatchObject({ code: "custody_release_stale" });
    });
});
