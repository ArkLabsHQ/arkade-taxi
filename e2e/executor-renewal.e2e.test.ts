import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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
    lock,
    openLive,
    poll,
    quoteFor,
    recycleWith,
    required,
    sizedSender,
    transaction,
    walletBalance,
} from "./fixtures";

const executor = async (path: string) => {
    const response = await fetch(`${required("TAXI_E2E_EXECUTOR_URL")}${path}`);
    return { status: response.status, body: await response.json().catch(() => null) };
};

liveScenario("covenant-executor-renewal-claim", async () => {
    const live = await openLive();
    const project = required("TAXI_E2E_PROJECT");
    const evidence: Record<string, any> = { project };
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
        const locked = await lock(
            live,
            await quoteFor(
                live,
                "receiverSats",
                await sizedSender(live, true),
                true,
                false,
                "recycle",
            ),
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

        // The Taxi delegates on its next sweep; a reserve above the coin's life renews it at once.
        const moved = await poll(
            "the Executor renews the covenant and the watcher adopts its successor",
            () => live.client.status(id),
            (s) => s.state === "locked" && s.outpoint?.txid !== outpoint.txid,
            600_000,
        );
        const row = (await admin("advances")).advances.find((a: { id: string }) => a.id === id);
        const view = await executor(
            `/v1/delegation?address=${encodeURIComponent(row.covenantAddress)}`,
        );
        evidence.delegation = view;
        const renewedBy = (view.body?.coins ?? []).find(
            (coin: { outpoint: string }) => coin.outpoint === `${outpoint.txid}:${outpoint.vout}`,
        );
        expect(renewedBy, "the Executor's delegation renewed the lockup coin").toMatchObject({
            status: "spent",
            spentBy: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        // Stopped before the claim: at this reserve it would renew every successor too.
        spawnSync("docker", ["stop", "--time", "5", `${project}-executor`]);
        const keeper = await keeperLog(id);
        evidence.keeper = keeper;
        expect(keeper.renewed, "the Taxi's keeper must not be the renewer").toEqual([]);

        const current = await live.client.status(id);
        const successor = (await live.indexer.getVtxos({ outpoints: [current.outpoint!] }))
            .vtxos[0]!;
        evidence.successor = { first: moved.outpoint, current: current.outpoint, coin: successor };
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
