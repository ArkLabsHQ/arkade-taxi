import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect } from "vitest";
import {
    ArkAddress,
    ExecutorContractHandler,
    RestArkProvider,
    timelockToSequence,
    Transaction,
    type ExtendedVirtualCoin,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { collectHeld, CollectSent, heldCoin } from "@arkade-taxi/client/wallet";
import type { Advance } from "@arkade-taxi/core";
import { loanSats, lockupSats } from "@arkade-taxi/covenant";
import type { HeldWire } from "@arkade-taxi/protocol";
import { buildRecoveryIntent } from "../packages/app/src/arkade/recovery";
import { loadConfig, resolveRuntimeConfig } from "../packages/app/src/config";
import { mineBlocks } from "../scripts/e2e-mine.mjs";
import { matchRecoveryEvidence, readOwnedRecoveryLogs } from "../scripts/lib/cltv-evidence.mjs";
import { ownCleanup } from "../scripts/lib/scenario-cleanup.mjs";
import { liveScenario } from "./scenarios";
import {
    admin,
    artifactPath,
    control,
    expectReceipt,
    health,
    jumpPast,
    lock,
    openLive,
    poll,
    quoteFor,
    required,
    sizedSender,
    terminal,
    transaction,
    walletBalance,
    walletInputOf,
    type Live,
} from "./fixtures";

liveScenario("sender-refund-before-locktime", async () => {
    const live = await openLive();
    try {
        const locked = await lock(
            live,
            await quoteFor(live, "receiverSats", await sizedSender(live)),
        );
        const before = await health();
        expect(BigInt(before.runtime.chainTime)).toBeLessThan(BigInt(locked.quote.params.locktime));
        const sender = live.actors.sender.identity;
        const signed: Transaction[] = [];
        const identity = {
            signerSession: () => sender.signerSession(),
            signMessage: sender.signMessage.bind(sender),
            compressedPublicKey: () => sender.compressedPublicKey(),
            xOnlyPublicKey: () => sender.xOnlyPublicKey(),
            sign: async (tx: Transaction, indexes?: number[]) => {
                const result = await sender.sign(tx, indexes);
                signed.push(result);
                return result;
            },
        };
        // Leaf 2 pays out[1] to in[1]'s own script, so the sender brings one.
        const refundCoin = await sizedSender(live);
        const txid = await live.client.refund(
            locked.transfer,
            identity,
            walletInputOf(refundCoin, identity),
        );
        expect(signed.length).toBeGreaterThanOrEqual(2);
        for (const tx of signed)
            expect(
                tx
                    .getInput(0)
                    .tapScriptSig?.some(
                        ([meta]) => hex.encode(meta.pubKey) === locked.quote.params.senderKey,
                    ),
            ).toBe(true);
        const { tx, checkpoint } = await terminal(live, locked, "refunded", txid);
        const lockup = lockupSats(locked.verified.params);
        const loan = loanSats(locked.verified.params);
        expect(tx.inputsLength).toBe(2);
        expectReceipt(tx, 0, loan, live.info.operatorKey);
        expect(tx.getOutput(1).amount).toBe(lockup + BigInt(refundCoin.value) - loan);
        expect(hex.encode(tx.getOutput(1).script!)).toBe(refundCoin.script);
        expect(hex.encode(tx.getOutput(1).script!)).not.toBe(
            `5120${locked.quote.params.senderKey}`,
        );
        expect(
            checkpoint
                .getInput(0)
                .tapScriptSig?.some(
                    ([meta]) => hex.encode(meta.pubKey) === locked.quote.params.senderKey,
                ),
        ).toBe(true);
        expect((await admin("status")).exposure.outstandingSats).toBe("0");
    } finally {
        await live.close();
    }
});

/** The Taxi's own calls to arkd since `since`; a test's direct calls bypass the proxy. */
const proxied = async (since: number, path: string) =>
    (await control("events")).events.filter(
        (event: any) =>
            event.target === "arkd" &&
            event.action === "forwarded" &&
            event.path === path &&
            event.at >= since,
    );

async function recoveryIntent(locked: Awaited<ReturnType<typeof lock>>) {
    const row = (await admin("advances")).advances.find(
        (a: any) => a.id === locked.quote.transferId,
    );
    const advance = {
        ...row,
        ...locked.verified.params,
        // Read back: the graph is rebuilt from the fare the quote really charged.
        fare: { currency: row.fare.currency, units: BigInt(row.fare.units) },
        recoveryLocktime: {
            kind: row.recoveryLocktime.kind,
            value: BigInt(row.recoveryLocktime.value),
        },
        operatorInputs: locked.verified.envelope.operatorInputs.map(({ txid, vout }) => ({
            txid,
            vout,
        })),
        unsignedLockupTx: locked.quote.unsignedLockupTx,
        unsignedLockupId: locked.quote.lockup.unsignedTxId,
    } as Advance;
    const config = await resolveRuntimeConfig(loadConfig(process.env));
    const intent = buildRecoveryIntent(advance, config);
    return intent;
}

liveScenario("premature-recovery-rejected", async () => {
    const live = await openLive();
    try {
        const locked = await lock(
            live,
            await quoteFor(live, "receiverSats", await sizedSender(live)),
        );
        const intent = await recoveryIntent(locked);
        expect(Transaction.fromPSBT(base64.decode(intent.arkTx)).id).toBe(intent.expectedTxid);
        const tip = await live.actors.sender.wallet.onchainProvider.getChainTip();
        expect(BigInt(tip.time)).toBeLessThan(BigInt(locked.quote.params.locktime));
        const arkd = new RestArkProvider(required("TAXI_E2E_ARKD_URL"));
        await arkd.getInfo();
        const startedAt = Date.now();
        let rejection: unknown;
        try {
            await arkd.submitTx(intent.arkTx, intent.checkpoints);
        } catch (error) {
            rejection = error;
        }
        const window = {
            project: required("TAXI_E2E_PROJECT"),
            startedAt,
            endedAt: Date.now() + 2000,
        };
        const evidence = await poll(
            "exact owned recovery CLTV rejection",
            async () => {
                const observation = {
                    ...window,
                    txid: intent.expectedTxid,
                    locktime: locked.quote.params.locktime,
                    currentBlocktime: String(tip.time),
                    error: rejection,
                    logs: readOwnedRecoveryLogs(window),
                };
                writeFileSync(
                    artifactPath("recovery-refusal-observation.json"),
                    `${JSON.stringify(
                        {
                            ...observation,
                            error:
                                rejection instanceof Error ? { ...rejection } : String(rejection),
                        },
                        null,
                        2,
                    )}\n`,
                );
                return matchRecoveryEvidence(observation);
            },
            (value) => value !== undefined,
            2000,
        );
        writeFileSync(artifactPath("cltv-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
        expect((await live.client.status(locked.quote.transferId)).state).toBe("locked");
        const { vtxos } = await live.indexer.getVtxos({ outpoints: [locked.lockup.outpoint] });
        expect(vtxos[0].isSpent).toBe(false);
    } finally {
        await live.close();
    }
});

liveScenario("sweeper-recovery-after-locktime", async () => {
    const live = await openLive();
    try {
        const before = await walletBalance(live.actors.operator, live.fixture.asset.assetId);
        const custodyBefore = (await health()).custody?.rows ?? 0;
        const locked = await lock(
            live,
            await quoteFor(live, "receiverSats", await sizedSender(live)),
        );
        const intent = await recoveryIntent(locked);
        const deadline = Number(locked.quote.params.locktime);
        const states: string[] = [];
        const observed = poll(
            "recovery completes",
            async () => {
                const value = await live.client.status(locked.quote.transferId);
                if (states.at(-1) !== value.state) states.push(value.state);
                return value;
            },
            (value) => value.state === "recovered",
            120_000,
        );
        observed.catch(() => {});
        const since = Date.now();
        // Hold the Taxi's reclaim short of arkd, so the stranger meets an unspent covenant past L.
        await control("configure", {
            target: "arkd",
            path: "/v1/tx/submit",
            mode: "pause",
            phase: "request",
            method: "POST",
        });
        execFileSync(
            process.execPath,
            [required("ARKADE_REGTEST_CLI"), "rpc", "setmocktime", String(deadline + 1)],
            { stdio: "pipe", timeout: 30_000 },
        );
        await mineBlocks(11);
        await poll(
            "the Taxi's reclaim held at the proxy",
            async () =>
                (await control("events")).events.filter(
                    (event: any) => event.action === "request-paused" && event.at >= since,
                ),
            (events) => events.length > 0,
            120_000,
        );
        const arkd = new RestArkProvider(required("TAXI_E2E_ARKD_URL"));
        const stranger = await poll(
            "arkd past the locktime refuses the unsigned reclaim",
            () =>
                arkd.submitTx(intent.arkTx, intent.checkpoints).then(
                    () => undefined,
                    (error: unknown) => error,
                ),
            (error) => (error as { name?: string } | undefined)?.name !== "FORFEIT_CLOSURE_LOCKED",
        );
        expect(stranger).toMatchObject({
            name: "INVALID_PSBT_INPUT",
            message: expect.stringContaining("missing tapscript spend sig"),
        });
        const { vtxos } = await live.indexer.getVtxos({ outpoints: [locked.lockup.outpoint] });
        expect(vtxos[0].isSpent).toBe(false);
        await control("reset");
        await observed;
        const sequence = ["locked", "recovering", "recovered"];
        expect(
            states.every(
                (state, index) =>
                    sequence.includes(state) &&
                    (index === 0 || sequence.indexOf(state) > sequence.indexOf(states[index - 1]!)),
            ),
        ).toBe(true);
        expect(states.at(-1)).toBe("recovered");
        const { tx, row } = await terminal(live, locked, "recovered", intent.expectedTxid);
        expect(row.recoveryTxid).toBe(intent.expectedTxid);
        expect(row.recoveryPhase).toBe("submitted");
        expect(await proxied(since, "/v1/tx/submit")).toHaveLength(1);
        expect(await proxied(since, "/v1/tx/finalize")).toEqual([]);
        const lockup = lockupSats(locked.verified.params);
        const owed = lockup - loanSats(locked.verified.params);
        // Payout, script packet, anchor: the payer is repaid through custody.
        expect(tx.outputsLength).toBe(3);
        expectReceipt(tx, 0, lockup, live.info.operatorKey);
        expect(row.batchExpiry).toBeUndefined();
        const observedHealth = await health();
        expect(BigInt(observedHealth.runtime.chainTime)).toBeGreaterThanOrEqual(BigInt(deadline));
        expect((await admin("status")).exposure.outstandingSats).toBe("0");
        const custody = await poll(
            "custody row for the payer's sats",
            async () => (await health()).custody,
            (value) => value?.rows === custodyBefore + 1,
        );
        expect(BigInt(custody.owedSats)).toBeGreaterThanOrEqual(owed);
        const expected = { ...before, sats: before.sats + owed };
        expect(
            await poll(
                "spendable recovery repayment",
                () => walletBalance(live.actors.operator, live.fixture.asset.assetId),
                (balance) => balance.sats === expected.sats && balance.units === expected.units,
            ),
        ).toEqual(expected);
    } finally {
        await live.close();
    }
});

liveScenario("dropped-recovery-submit-response", async () => {
    const live = await openLive();
    try {
        const locked = await lock(
            live,
            await quoteFor(live, "receiverSats", await sizedSender(live)),
        );
        const intent = await recoveryIntent(locked);
        const since = Date.now();
        await control("configure", {
            target: "arkd",
            path: "/v1/tx/submit",
            mode: "drop",
            method: "POST",
        });
        await jumpPast(BigInt(locked.quote.params.locktime));
        await poll(
            "recovery completes past the lost reply",
            () => live.client.status(locked.quote.transferId),
            (value) => value.state === "recovered",
            120_000,
        );
        const { row } = await terminal(live, locked, "recovered", intent.expectedTxid);
        expect(row.recoveryPhase).toBe("submitted");
        const dropped = (await control("events")).events.filter(
            (event: any) =>
                event.target === "arkd" && event.action === "dropped" && event.at >= since,
        );
        expect(dropped).toHaveLength(1);
        expect(dropped[0].status).toBe(200);
        // A resend arkd refuses as a duplicate is allowed; a second accepted one is not.
        const submits = await proxied(since, "/v1/tx/submit");
        expect(submits.filter((event: any) => event.responseStatus === 200)).toHaveLength(1);
        expect(await proxied(since, "/v1/tx/finalize")).toEqual([]);
    } finally {
        await live.close();
    }
});

const RETRYABLE = new Set([
    "not_ready",
    "runtime_unsafe",
    "custody_release_awaiting_liquidity",
    "database_busy",
]);

const REGTEST_EXECUTOR_COSIGNER =
    "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

/** Funds the receive address a wallet with the Executor on shows: its renewal contract. */
async function renewalCoin(live: Live) {
    const sender = live.actors.sender;
    const delay = live.arkInfo.unilateralExitDelay;
    const params = ExecutorContractHandler.serializeParams({
        template: "renewal",
        owner: new Uint8Array([2, ...(await sender.identity.xOnlyPublicKey())]),
        exitDelay: Number(
            timelockToSequence({ value: delay, type: delay < 512n ? "blocks" : "seconds" }),
        ),
        renewalWindow: 86_400,
        maxFee: 1_000,
        batchCosignerPubKey: hex.decode(REGTEST_EXECUTOR_COSIGNER),
        operatorPubKey: hex.decode(`02${live.info.serverKey}`),
    });
    const script = ExecutorContractHandler.createScript(params);
    const address = new ArkAddress(
        hex.decode(live.info.serverKey),
        script.tweakedPublicKey,
        "tark",
    ).encode();
    await (
        await sender.wallet.getContractManager()
    ).createContract({
        type: ExecutorContractHandler.type,
        params,
        script: hex.encode(script.pkScript),
        address,
    });
    const txid = await live.actors.receiverWithAsset.wallet.send({ address, amount: 1_000 });
    await poll(
        "the sender's Executor renewal coin",
        async () =>
            (await sender.wallet.getSpendableVtxos({ withRecoverable: false })).find(
                (coin) => coin.txid === txid && coin.script === hex.encode(script.pkScript),
            ),
        (coin) => coin !== undefined,
        120_000,
    );
    return script;
}

liveScenario("sender-collects-held-sats", async () => {
    const live = await openLive();
    const sender = live.actors.sender;
    const senderKey = hex.encode(await sender.identity.xOnlyPublicKey());
    const seen: HeldWire[] = [];
    const errors: unknown[] = [];
    const unsubscribe = live.client.subscribeClaims({
        receiverAddresses: [],
        senderKeys: [senderKey],
        onSnapshot: (snapshot) => seen.push(...(snapshot.held ?? [])),
        onChanged: (event) => seen.push(...(event.held ?? [])),
        onError: (error) => errors.push(error),
    });
    const closeFeed = ownCleanup(async () => unsubscribe());
    try {
        const locks = [
            await lock(live, await quoteFor(live, "receiverSats", await sizedSender(live))),
            await lock(live, await quoteFor(live, "receiverSats", await sizedSender(live))),
        ];
        const streamed = (id: string, state: HeldWire["state"]) =>
            poll(
                `the sender's ${state} entry on its claims stream`,
                async () => {
                    if (errors.length) throw errors[0];
                    return seen.find((entry) => entry.transferId === id && entry.state === state);
                },
                (entry) => entry !== undefined,
                120_000,
            ).then((entry) => entry!);
        await jumpPast(
            locks
                .map((locked) => BigInt(locked.quote.params.locktime))
                .reduce((a, b) => (a > b ? a : b)),
        );
        const collect = async (
            locked: (typeof locks)[number],
            offered: (coins: ExtendedVirtualCoin[]) => ExtendedVirtualCoin[],
        ) => {
            const id = locked.quote.transferId;
            const held = await streamed(id, "held");
            const owed = lockupSats(locked.verified.params) - loanSats(locked.verified.params);
            expect(held).toMatchObject({
                owner: "sender",
                ownerKey: senderKey,
                owedSats: owed.toString(),
                fareSats: "0",
                collectable: true,
            });
            const coin = heldCoin(
                held,
                offered(await sender.wallet.getSpendableVtxos({ withRecoverable: false })),
                senderKey,
            );
            expect(coin, "a sender coin on a leaf naming the sender").toBeDefined();
            let refusal: unknown;
            const txid = await poll(
                "the Taxi builds a release the sender signs",
                () =>
                    collectHeld({
                        client: live.client,
                        held,
                        coin: coin!,
                        identity: sender.identity,
                    })
                        // Raised before anything commits, so a wallet retries them too.
                        .catch((error: unknown) => {
                            // Committed, and the Taxi finishes it: the stream names its txid.
                            if (
                                error instanceof CollectSent &&
                                (error.reason as { code?: string }).code ===
                                    "custody_release_unconfirmed"
                            )
                                return "";
                            const cause =
                                error instanceof CollectSent && !error.mayHaveSubmitted
                                    ? error.reason
                                    : error;
                            const code = (cause as { code?: string }).code ?? "";
                            if (cause instanceof CollectSent || !RETRYABLE.has(code)) {
                                refusal = undefined;
                                throw error;
                            }
                            refusal = error;
                            return undefined;
                        }),
                (value) => value !== undefined,
            ).then(
                (value) => value!,
                (error: unknown) => {
                    throw refusal ?? error;
                },
            );
            const released = (await streamed(id, "released")).releaseTxid!;
            if (txid) expect(released).toBe(txid);
            const tx = await transaction(live, released);
            expect(tx.getOutput(1).amount).toBe(BigInt(coin!.value) + owed);
            expect(hex.encode(tx.getOutput(1).script!)).toBe(coin!.script);
            await poll(
                "the payout in the sender's wallet",
                async () =>
                    (await sender.wallet.getSpendableVtxos({ withRecoverable: false })).find(
                        (spendable) => spendable.txid === released && spendable.vout === 1,
                    ),
                (spendable) => spendable !== undefined,
            );
            return coin!;
        };
        await collect(locks[0]!, (coins) => coins);
        // arkd co-signs this input only under the tweak its executor leaf names.
        const renewal = await renewalCoin(live);
        const tweaked = await collect(locks[1]!, (coins) =>
            coins.filter((coin) => coin.script === hex.encode(renewal.pkScript)),
        );
        expect(tweaked.operatorKeyTweaks).toEqual(renewal.operatorKeyTweaks);
    } finally {
        await closeFeed();
        await live.close();
    }
});
