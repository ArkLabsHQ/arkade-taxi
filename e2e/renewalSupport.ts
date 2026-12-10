import { writeFileSync } from "node:fs";
import { expect } from "vitest";
import { isVtxoSpent, type VirtualCoin } from "@arkade-os/sdk";
import { lockupSats } from "@arkade-taxi/covenant";
import { hex } from "@scure/base";
import {
    artifactPath,
    expectReceipt,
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
    type Live,
} from "./fixtures";

type Outpoint = { txid: string; vout: number };
export type Evidence = Record<string, any>;

export async function coinAt(live: Live, outpoint: Outpoint) {
    const [coin] = (await live.indexer.getVtxos({ outpoints: [outpoint] })).vtxos;
    if (!coin) throw new Error(`no coin indexed at ${outpoint.txid}:${outpoint.vout}`);
    return coin;
}

export async function withRenewalEvidence(
    artifact: string,
    run: (live: Live, evidence: Evidence) => Promise<void>,
) {
    const live = await openLive();
    const evidence: Evidence = { project: required("TAXI_E2E_PROJECT") };
    try {
        await run(live, evidence);
    } finally {
        writeFileSync(
            artifactPath(artifact),
            `${JSON.stringify(evidence, (_, v) => (typeof v === "bigint" ? `${v}` : v), 2)}\n`,
        );
        await live.close();
    }
}

/** Funds Bob, mints Alice's coin on a `tree`-second batch and locks a recycle to Bob on it. */
export async function lockOnShortTree(
    live: Live,
    evidence: Evidence,
    tree: string,
    withAsset: boolean,
) {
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
    const sized = await sizedSender(live, withAsset);
    const [aliceBefore, bobBefore, taxiBefore] = await Promise.all([
        walletBalance(alice, assetId),
        walletBalance(bob, assetId),
        walletBalance(live.actors.operator, assetId),
    ]);
    const aliceCoin = await settleOnShortTree(live, sized, evidence, tree);
    if (withAsset)
        expect(aliceCoin.assets, "the short-tree settlement kept the asset").toEqual([
            { assetId, amount: 100n },
        ]);
    const locked = await lock(
        live,
        await quoteFor(live, "receiverSats", aliceCoin, withAsset, false, "recycle"),
    );
    const id = locked.quote.transferId;
    const outpoint = locked.lockup.outpoint;
    Object.assign(evidence, { transferId: id, lockup: outpoint, lockedAt: Date.now() });
    // Bob verifies the claim now, so his claim later starts from the coin the renewal takes.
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
            ...(withAsset ? { assetId: live.assetId, assetUnits: 100n } : {}),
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
    expect(transfer.outpoint).toEqual(outpoint);
    const covenantCoin = await coinAt(live, outpoint);
    const covenant = lifeOf(covenantCoin);
    evidence.covenant = covenant;
    expect(covenant.expiresAt).toBe(evidence.senderCoin.expiresAt);
    return {
        bobAddress,
        bobCoin,
        assetId,
        balances: { aliceBefore, bobBefore, taxiBefore },
        locked,
        id,
        outpoint,
        transfer,
        covenantCoin,
        covenant,
    };
}
export type RenewalLock = Awaited<ReturnType<typeof lockOnShortTree>>;

export function expectSuccessor(lockup: RenewalLock, successor: VirtualCoin) {
    expect(successor.script).toBe(lockup.covenantCoin.script);
    expect(BigInt(successor.value)).toBe(lockupSats(lockup.locked.verified.params));
    expect(isVtxoSpent(successor)).toBe(false);
}

/** Bob recycles the renewed covenant; returns the recycle's txid once the Taxi records it. */
export async function recycleSuccessor(
    live: Live,
    lockup: RenewalLock,
    successor: Outpoint,
    evidence: Evidence,
) {
    const txid = await recycleWith(
        live,
        lockup.transfer,
        lockup.bobCoin,
        lockup.locked.destination,
    ).catch((error: Error) => {
        evidence.claimError = { message: error.message, cause: String(error.cause) };
        throw error;
    });
    evidence.recycleTxid = txid;
    const done = await poll(
        "Bob's recycle settles",
        () => live.client.status(lockup.id),
        (s) => s.state === "recycled",
    );
    expect(done.spentTxid).toBe(txid);
    const tx = await transaction(live, txid);
    const checkpoint = await transaction(live, hex.encode(tx.getInput(0).txid!));
    const spent = checkpoint.getInput(0);
    expect({ txid: hex.encode(spent.txid!), vout: spent.index }).toEqual(successor);
    expect(tx.inputsLength).toBe(2);
    expectReceipt(tx, 0, 330n, live.info.operatorKey);
    return txid;
}
