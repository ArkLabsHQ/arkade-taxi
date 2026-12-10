import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "vitest";
import { isVtxoSpent } from "@arkade-os/sdk";
import { lockupSats } from "@arkade-taxi/covenant";
import { hex } from "@scure/base";
import { liveScenario } from "./scenarios";
import {
    admin,
    artifactPath,
    expectReceipt,
    keeperLog,
    lifeOf,
    lock,
    openLive,
    poll,
    quoteFor,
    recycleWith,
    required,
    settleOnShortTree,
    sizedSender,
    transaction,
    walletBalance,
} from "./fixtures";

// Shorter than the Executor's two-hour reserve, so it renews this coin at once, while the
// two-day successor stays outside it: one renewal, and nothing holds the coin Bob claims.
const SHORT_TREE = "3584";
const MIN_COVENANT_LIFE = 600n;
const FRESH_WAIT_MS = 60_000;

const executor = async (path: string) => {
    const response = await fetch(`${required("TAXI_E2E_EXECUTOR_URL")}${path}`);
    return { status: response.status, body: await response.json().catch(() => null) };
};

liveScenario("covenant-executor-renewal-claim", async () => {
    const live = await openLive();
    const evidence: Record<string, any> = { project: required("TAXI_E2E_PROJECT") };
    try {
        const alice = live.actors.sender;
        const bob = live.actors.receiverSats;
        const assetId = live.fixture.asset.assetId;
        const bobAddress = await bob.wallet.getAddress();
        const bobFunding = await alice.wallet.send({ address: bobAddress, amount: 1000 });
        const bobCoin = await poll(
            "Bob's spendable coin",
            () => bob.wallet.getSpendableVtxos({ withRecoverable: false }),
            (coins) => coins.some((c) => c.txid === bobFunding && c.value === 1000),
        ).then((coins) => coins.find((c) => c.txid === bobFunding)!);
        const [bobBefore, taxiBefore] = await Promise.all([
            walletBalance(bob, assetId),
            walletBalance(live.actors.operator, assetId),
        ]);
        const aliceCoin = await settleOnShortTree(
            live,
            await sizedSender(live, true),
            evidence,
            SHORT_TREE,
        );
        expect(aliceCoin.assets, "the short-tree settlement kept the asset").toEqual([
            { assetId, amount: 100n },
        ]);
        const locked = await lock(
            live,
            await quoteFor(live, "receiverSats", aliceCoin, true, false, "recycle"),
        );
        const id = locked.quote.transferId;
        const outpoint = locked.lockup.outpoint;
        Object.assign(evidence, { transferId: id, lockup: outpoint });
        const claim = await poll(
            "claim feed serves the locked covenant",
            async () =>
                (await live.client.listClaims({ receiverAddresses: [bobAddress] })).claims.find(
                    (c) => c.transferId === id && c.state === "locked",
                ),
            (found) => found !== undefined,
        );
        const transfer = await live.client.verifyIncomingClaim(
            claim!,
            {
                receiverAddress: bobAddress,
                assetId: live.assetId,
                assetUnits: 100n,
                claimMode: "recycle",
            },
            {
                serverKey: hex.decode(live.info.serverKey),
                operatorKey: hex.decode(live.info.operatorKey),
                vtxoMinAmount: BigInt(live.info.vtxoMinAmount),
                hrp: "tark",
            },
            live.config,
        );
        const covenantCoin = (await live.indexer.getVtxos({ outpoints: [outpoint] })).vtxos[0]!;
        const covenant = lifeOf(covenantCoin);
        evidence.covenant = covenant;
        expect(covenant.expiresAt).toBe(evidence.senderCoin.expiresAt);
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

        const successor = (await live.indexer.getVtxos({ outpoints: [successorOutpoint] }))
            .vtxos[0]!;
        evidence.successor = { outpoint: successorOutpoint, coin: successor };
        expect(successor.script).toBe(covenantCoin.script);
        expect(BigInt(successor.value)).toBe(lockupSats(locked.verified.params));
        expect(successor.assets).toEqual([{ assetId, amount: 100n }]);
        expect(isVtxoSpent(successor)).toBe(false);

        const txid = await recycleWith(live, transfer, bobCoin, locked.destination);
        evidence.recycleTxid = txid;
        const done = await poll(
            "Bob's recycle settles",
            () => live.client.status(id),
            (s) => s.state === "recycled",
        );
        expect(done.spentTxid).toBe(txid);
        const tx = await transaction(live, txid);
        expect(tx.inputsLength).toBe(2);
        expectReceipt(tx, 0, 330n, live.info.operatorKey);
        const [bobAfter, taxiAfter] = await Promise.all([
            poll(
                "Bob receives the asset",
                () => walletBalance(bob, assetId),
                (balance) => balance.units === bobBefore.units + 100n,
            ),
            walletBalance(live.actors.operator, assetId),
        ]);
        evidence.balances = { bobBefore, bobAfter, taxiBefore, taxiAfter };
        expect(taxiAfter.units).toBe(taxiBefore.units);
    } finally {
        writeFileSync(
            artifactPath("executor-renewal.json"),
            `${JSON.stringify(evidence, (_, v) => (typeof v === "bigint" ? `${v}` : v), 2)}\n`,
        );
        await live.close();
    }
});
