import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "vitest";
import { liveScenario } from "./scenarios";
import { admin, keeperLog, poll, required, walletBalance } from "./fixtures";
import {
    coinAt,
    expectSuccessor,
    lockOnShortTree,
    recycleSuccessor,
    withRenewalEvidence,
} from "./renewalSupport";

// Shorter than the Executor's two-hour reserve, so it renews this coin at once, while the
// two-day successor stays outside it: one renewal, and nothing holds the coin Bob claims.
const SHORT_TREE = "3584";
const MIN_COVENANT_LIFE = 600n;
const FRESH_WAIT_MS = 60_000;

const executor = async (path: string) => {
    const response = await fetch(`${required("TAXI_E2E_EXECUTOR_URL")}${path}`);
    return { status: response.status, body: await response.json().catch(() => null) };
};

liveScenario("covenant-executor-renewal-claim", () =>
    withRenewalEvidence("executor-renewal.json", async (live, evidence) => {
        const lockup = await lockOnShortTree(live, evidence, SHORT_TREE, true);
        const { assetId, covenant, id, outpoint } = lockup;
        const { bobBefore, taxiBefore } = lockup.balances;
        // Expiry follows chain time, which lags the wall clock while nothing is mined.
        expect(
            covenant.expiresAt - covenant.createdAt,
            "the covenant's batch expires too soon for the Executor to renew it",
        ).toBeGreaterThanOrEqual(MIN_COVENANT_LIFE);

        const moved = await poll(
            "the Executor renews the covenant and the watcher adopts its successor",
            () => live.client.status(id),
            (s) => s.state === "locked" && s.outpoint?.txid !== outpoint.txid,
            600_000,
        );
        const successorOutpoint = moved.outpoint!;
        const row = (await admin("advances")).advances.find((a: { id: string }) => a.id === id);
        const delegation = () =>
            executor(`/v1/delegation?address=${encodeURIComponent(row.covenantAddress)}`);
        const coinOf = (view: { body: any }, at: { txid: string; vout: number }) =>
            (view.body?.coins ?? []).find(
                (coin: { outpoint: string }) => coin.outpoint === `${at.txid}:${at.vout}`,
            );
        evidence.delegation = await delegation();
        expect(
            coinOf(evidence.delegation, outpoint),
            "the Executor's delegation renewed the lockup coin",
        ).toMatchObject({ status: "spent", spentBy: expect.stringMatching(/^[0-9a-f]{64}$/) });

        // The reserve holds the two-day successor back; a second renewal would hold Bob's claim.
        await sleep(FRESH_WAIT_MS);
        evidence.delegationAfterFreshWait = await delegation();
        expect(
            coinOf(evidence.delegationAfterFreshWait, successorOutpoint),
            "the Executor must leave the fresh successor alone",
        ).toMatchObject({ status: "present" });
        const current = await live.client.status(id);
        expect(current.outpoint).toEqual(successorOutpoint);
        const keeper = await keeperLog(id);
        evidence.keeper = keeper;
        expect(keeper.renewed, "the Taxi's keeper must not be the renewer").toEqual([]);

        const successor = await coinAt(live, successorOutpoint);
        evidence.successor = { outpoint: successorOutpoint, coin: successor };
        expectSuccessor(lockup, successor);
        expect(successor.assets).toEqual([{ assetId, amount: 100n }]);

        await recycleSuccessor(live, lockup, successorOutpoint, evidence);
        const [bobAfter, taxiAfter] = await Promise.all([
            poll(
                "Bob receives the asset",
                () => walletBalance(live.actors.receiverSats, assetId),
                (balance) => balance.units === bobBefore.units + 100n,
            ),
            walletBalance(live.actors.operator, assetId),
        ]);
        evidence.balances = { bobBefore, bobAfter, taxiBefore, taxiAfter };
        expect(taxiAfter.units).toBe(taxiBefore.units);
    }),
);
