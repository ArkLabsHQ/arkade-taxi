import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "vitest";
import { Transaction } from "@arkade-os/sdk";
import { lockupSats } from "@arkade-taxi/covenant";
import { hex } from "@scure/base";
import { renewedCovenantSource, txidOf } from "../packages/app/src/arkade/recovery";
import { liveScenario } from "./scenarios";
import { admin, keeperLog, lifeOf, poll, SDK_REGTEST_FLOOR, walletBalance } from "./fixtures";
import {
    coinAt,
    expectSuccessor,
    lockOnShortTree,
    recycleSuccessor,
    withRenewalEvidence,
} from "./renewalSupport";

/**
 * The keeper only renews into a batch the SDK accepts, at least 6000 s on regtest, and the
 * Taxi lends only on coins that outlive its renewal threshold by 12 h, so the stack keeps its
 * two-day tree. One batch minted on a short tree hands the sender a coin whose expiry the
 * covenant inherits, and the keeper renews that covenant into an ordinary batch.
 */
const SHORT_TREE = "1024";
const FRESH_WAIT_MS = 90_000;
const PAYMENT_SATS = 329n;

liveScenario("covenant-keeper-renewal-claim", () =>
    withRenewalEvidence("keeper-renewal.json", async (live, evidence) => {
        const lockup = await lockOnShortTree(live, evidence, SHORT_TREE, false);
        const { assetId, covenant, covenantCoin, id, locked, outpoint } = lockup;
        const { aliceBefore, bobBefore, taxiBefore } = lockup.balances;
        expect(
            await poll(
                "Alice pays the 329 sats at lockup",
                () => walletBalance(live.actors.sender, assetId),
                (balance) => balance.sats === aliceBefore.sats - PAYMENT_SATS,
            ),
        ).toEqual({ sats: aliceBefore.sats - PAYMENT_SATS, units: aliceBefore.units });

        await sleep(Math.max(0, Number(covenant.dueAt * 1000n - 15_000n) - Date.now()));
        const moved = await poll(
            "the keeper renews the covenant and the watcher adopts its successor",
            () => live.client.status(id),
            (s) => s.state === "locked" && s.outpoint?.txid !== outpoint.txid,
            300_000,
        );
        const successorOutpoint = moved.outpoint!;
        const first = await poll(
            "the Taxi logs the renewal",
            async () => {
                await sleep(1_000);
                return keeperLog(id);
            },
            (log) => log.renewed.length > 0,
            60_000,
        );
        Object.assign(evidence, { successor: successorOutpoint, renewals: first });
        expect(first.renewed).toHaveLength(1);
        expect(first.renewed[0].time, "renewed before half its life").toBeGreaterThanOrEqual(
            Number((covenant.dueAt - 2n) * 1000n),
        );

        const successorCoin = await coinAt(live, successorOutpoint);
        const successor = lifeOf(successorCoin);
        evidence.successorLife = successor;
        expectSuccessor(lockup, successorCoin);
        expect(successor.expiresAt - successor.createdAt).toBeGreaterThanOrEqual(SDK_REGTEST_FLOOR);
        expect(successor.dueAt * 1000n).toBeGreaterThan(BigInt(Date.now() + FRESH_WAIT_MS));
        // The default three-day window outlasts the restored tree: without the half-life cap the
        // successor is due at once and renews again within a session.
        await sleep(FRESH_WAIT_MS);
        const fresh = await keeperLog(id);
        evidence.renewalsAfterFreshWait = fresh;
        expect(fresh.renewed, "must not renew again while the successor is fresh").toHaveLength(1);
        const settledStatus = await live.client.status(id);
        evidence.statusBeforeClaim = settledStatus;
        expect(settledStatus.outpoint).toEqual(successorOutpoint);
        expect(
            settledStatus.failureCode,
            "the watcher flagged the renewed covenant",
        ).toBeUndefined();
        expect((await admin("status")).paused, "the watcher paused the Taxi").toBe(false);
        // Asserted after the claim, so a feed the renewal broke still leaves the claim evidence.
        const feed = await live.client.listClaims({ receiverAddresses: [lockup.bobAddress] }).then(
            ({ claims }) => claims.find((c) => c.transferId === id),
            (error: unknown) => ({ error: String(error) }),
        );
        evidence.feedAfterRenewal = feed;
        // Recovery's own lookup of the coin it would reclaim, made once before the claim spends it.
        const source = await renewedCovenantSource(successorOutpoint, live.indexer)
            .then((raw) => {
                const output = Transaction.fromRaw(raw).getOutput(successorOutpoint.vout);
                return {
                    txid: txidOf(raw),
                    amount: output.amount,
                    script: output.script && hex.encode(output.script),
                    raw: hex.encode(raw),
                };
            })
            .catch((error: unknown) => ({ error: String(error) }));
        evidence.successorSource = source;

        await recycleSuccessor(live, lockup, successorOutpoint, evidence);
        const [bobAfter, taxiAfter] = await Promise.all([
            poll(
                "Bob receives the 329-sat payment",
                () => walletBalance(live.actors.receiverSats, assetId),
                (balance) => balance.sats === bobBefore.sats + PAYMENT_SATS,
            ),
            poll(
                "Taxi's whole-dust loan is repaid",
                () => walletBalance(live.actors.operator, assetId),
                (balance) => balance.sats === taxiBefore.sats && balance.units === taxiBefore.units,
            ),
        ]);
        evidence.balances = { aliceBefore, bobBefore, taxiBefore, bobAfter, taxiAfter };
        expect(bobAfter).toEqual({ sats: bobBefore.sats + PAYMENT_SATS, units: bobBefore.units });
        expect(taxiAfter).toEqual(taxiBefore);
        expect(feed, "claim feed after the renewal").toMatchObject({
            state: "locked",
            claim: { outpoint: successorOutpoint },
        });
        expect(source, "the indexer serves the successor's creating transaction").toEqual({
            txid: successorOutpoint.txid,
            amount: lockupSats(locked.verified.params),
            script: covenantCoin.script,
            raw: expect.any(String),
        });
    }),
);
