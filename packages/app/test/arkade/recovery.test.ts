import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
    ArkError,
    Extension,
    OperatorKeyTweak,
    P2A,
    PrevArkTxField,
    SingleKey,
    Transaction,
    asset,
    arkade,
    getArkPsbtFields,
    type ArkProvider,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
    DustCovenantScript,
    Leaf,
    lockupSats,
    payoutPkScript,
    type DustCovenantParams,
} from "@arkade-taxi/covenant";
import { AdvanceRepository, PolicyRepository } from "@arkade-taxi/db";
import { openTestStore, type Database } from "@arkade-taxi/db/testing";
import { fundingInputToWire } from "@arkade-taxi/protocol";
import { covenantParamsOf, type Advance } from "@arkade-taxi/core";
import type { RuntimeConfig } from "../../src/config";
import { readFundingSource } from "../../src/arkade/fundingSource";
import { sealGraph } from "../graphFixtures";
import {
    advance,
    config,
    fundingCoin,
    operatorKey,
    operatorPrivkey,
    operatorTree,
    NOW,
    senderTree,
    serverKey,
    serverUnroll,
} from "../fixtures";
import {
    createBoundJointFill,
    foreignRecoveryPreflight,
    patchJointSource,
    type BoundJointFill,
} from "../jointFillFixtures";
import { buildLockupEnvelope, operatorFundingInput } from "../../src/arkade/lockupBuilder";
import { validatePersistedLockupGraph } from "../../src/arkade/submit";
import { decodeLockupEnvelope, encodeLockupEnvelope, unsignedGraphId } from "../../src/arkade/psbt";
import {
    assertRecoveryStartupInvariants,
    buildRecoveryIntent,
    createRecoveryRunner,
    type RecoveryIntent,
} from "../../src/arkade/recovery";
import { createSweeper } from "../../src/sweeper";
import { classifyObservedSpend } from "../../src/watcher";

const directories: string[] = [];
const databases: Database[] = [];
afterEach(() => {
    for (const database of databases.splice(0)) if (database.open) database.close();
    for (const directory of directories.splice(0))
        rmSync(directory, { recursive: true, force: true });
});

const sourceAdvance = (
    kind: "height" | "time" = "height",
    withAsset = false,
    terms: Partial<
        Pick<
            DustCovenantParams,
            | "recoveryRecipient"
            | "claimMode"
            | "receiverFare"
            | "exitDelay"
            | "topup"
            | "paymentSats"
            | "operatorKey"
        >
    > = {},
    fareSats = 330n,
) => {
    // NOW + 100 days: strictly after the createdAt the startup invariant checks.
    const locktime = 1_757_000_000n + 8_640_000n;
    const cfg = config(terms.operatorKey ? { operatorKey: terms.operatorKey } : {});
    const sdkAsset = withAsset ? asset.AssetId.create("12".repeat(32), 7) : undefined;
    const assetId = sdkAsset
        ? { txid: Uint8Array.from(sdkAsset.txid).reverse(), groupIndex: sdkAsset.groupIndex }
        : undefined;
    const base = advance({
        fare: { currency: "sats", units: fareSats },
        ...terms,
        ...(assetId ? { assetId, assetUnits: 9_007_199_254_740_993n } : {}),
    });
    const script = new DustCovenantScript({
        serverKey: cfg.serverPubkey,
        vtxoMinAmount: cfg.vtxoMinAmount,
        params: {
            receiverKey: base.receiverKey,
            senderKey: base.senderKey,
            operatorKey: base.operatorKey,
            operatorSignerKey: base.operatorSignerKey,
            exitDelay: base.exitDelay,
            dust: base.dust,
            topup: base.topup,
            locktime,
            ...terms,
            ...(assetId ? { assetId } : {}),
        },
    });
    // The time gap must clear recoveryBroadcastSeconds, or a startup invariant
    // run on a time-domain row refuses it.
    const expiry = kind === "height" ? 900_000n : locktime + 86_401n;
    const expiryFields =
        kind === "height"
            ? { expiresAtHeight: Number(expiry), expiresAt: undefined }
            : { expiresAtHeight: undefined, expiresAt: new Date(Number(expiry) * 1000) };
    const senderInput = operatorFundingInput(
        fundingCoin({
            txid: "11".repeat(32),
            value: 330 + Number(terms.paymentSats ?? 0n) + Number(fareSats),
            script: hex.encode(senderTree.pkScript),
            tapTree: senderTree.encode(),
            forfeitTapLeafScript: senderTree.leaves[0],
            intentTapLeafScript: senderTree.leaves[0],
            ...expiryFields,
        }),
    );
    if (sdkAsset)
        senderInput.assetPacket = asset.Packet.create([
            asset.AssetGroup.create(
                sdkAsset,
                null,
                [],
                [asset.AssetOutput.create(senderInput.vout, 9_007_199_254_740_993n)],
                [],
            ),
        ]).serialize();
    const operatorCoin = fundingCoin({ ...expiryFields });
    let unsignedLockupTx = "";
    if (!sdkAsset)
        unsignedLockupTx = buildLockupEnvelope(
            {
                advanceId: `recovery-${kind}`,
                senderInputs: [senderInput],
                senderSats: senderInput.value,
                ...(sdkAsset ? { assetUnits: 9_007_199_254_740_993n } : {}),
                funding: {
                    inputs: [operatorCoin],
                    totalValue: BigInt(operatorCoin.value),
                    batchExpiry: { kind, value: expiry },
                },
                params: {
                    receiverKey: base.receiverKey,
                    senderKey: base.senderKey,
                    operatorKey: base.operatorKey,
                    operatorSignerKey: base.operatorSignerKey,
                    exitDelay: base.exitDelay,
                    dust: base.dust,
                    topup: base.topup,
                    locktime,
                    ...terms,
                    ...(assetId ? { assetId } : {}),
                },
                covenantAddress: script.address(cfg.addressHrp, cfg.serverPubkey).encode(),
                fare: base.fare,
                ...(fareSats > 0n ? { satsFarePayer: "sender" as const } : {}),
            },
            cfg,
            serverUnroll,
        );
    if (sdkAsset) {
        const source = new Transaction({ version: 3, lockTime: 0 });
        source.addInput({ txid: "11".repeat(32), index: 0, sequence: 0xffffffff });
        source.addOutput({ amount: base.dust, script: script.pkScript });
        source.addOutput({
            amount: base.fare.units,
            script: payoutPkScript(base.operatorKey, base.fare.units, base.dust),
        });
        source.addOutput(
            Extension.create([
                asset.Packet.create([
                    asset.AssetGroup.create(
                        sdkAsset,
                        null,
                        [],
                        [asset.AssetOutput.create(0, 9_007_199_254_740_993n)],
                        [],
                    ),
                ]),
            ]).txOut(),
        );
        source.addOutput(P2A);
        unsignedLockupTx = base64.encode(
            new TextEncoder().encode(
                JSON.stringify({
                    arkTx: base64.encode(source.toPSBT()),
                    checkpoints: [],
                    senderInputs: [fundingInputToWire(senderInput)],
                    operatorInputs: [fundingInputToWire(operatorFundingInput(operatorCoin))],
                    serverUnrollScript: hex.encode(serverUnroll.script),
                    unsignedTxId: unsignedGraphId(source, []),
                    covenantOutputIndex: 0,
                    senderInputIndexes: [0],
                    operatorInputIndexes: [1],
                    assetUnits: "9007199254740993",
                    ...(fareSats > 0n ? { satsFarePayer: "sender" } : {}),
                }),
            ),
        );
    }
    const envelope = decodeLockupEnvelope(unsignedLockupTx);
    const source = Transaction.fromPSBT(base64.decode(envelope.arkTx));
    return advance({
        id: `recovery-${kind}`,
        ...(assetId ? { assetId, assetUnits: 9_007_199_254_740_993n } : {}),
        fare: base.fare,
        ...terms,
        locktime,
        recoveryLocktime: { kind: "time", value: locktime },
        covenantAddress: script.address(cfg.addressHrp, cfg.serverPubkey).encode(),
        unsignedLockupTx,
        unsignedLockupId: envelope.unsignedTxId,
        operatorInputs: [{ txid: operatorCoin.txid, vout: operatorCoin.vout }],
        outpoint: { txid: source.id, vout: 0 },
    });
};

const dbFile = () => {
    const directory = mkdtempSync(join(tmpdir(), "taxi-recovery-"));
    directories.push(directory);
    return join(directory, "taxi.db");
};
const open = (path: string) => {
    const database = openTestStore(path).db;
    databases.push(database);
    return database;
};

const digest = (intent: RecoveryIntent) =>
    createHash("sha256")
        .update(JSON.stringify({ arkTx: intent.arkTx, checkpoints: intent.checkpoints }))
        .digest("hex");

const mutateLockupGraph = (
    row: ReturnType<typeof sourceAdvance>,
    mutate: (arkTx: Transaction, checkpoints: Transaction[], operatorInputIndex: number) => void,
) => {
    const envelope = decodeLockupEnvelope(row.unsignedLockupTx);
    const arkTx = Transaction.fromPSBT(base64.decode(envelope.arkTx));
    const checkpoints = envelope.checkpoints.map((checkpoint) =>
        Transaction.fromPSBT(base64.decode(checkpoint)),
    );
    mutate(arkTx, checkpoints, envelope.operatorInputIndexes[0]!);
    const unsignedLockupId = unsignedGraphId(arkTx, checkpoints);
    return {
        ...row,
        unsignedLockupId,
        unsignedLockupTx: encodeLockupEnvelope({
            ...envelope,
            arkTx: base64.encode(arkTx.toPSBT()),
            checkpoints: checkpoints.map((checkpoint) => base64.encode(checkpoint.toPSBT())),
            unsignedTxId: unsignedLockupId,
        }),
        outpoint: { txid: arkTx.id, vout: envelope.covenantOutputIndex },
    };
};

const preparedRecovery = (row = sourceAdvance(), prevTx?: Uint8Array): Advance => {
    const intent = buildRecoveryIntent(row, config(), prevTx);
    return {
        ...row,
        state: "recovering",
        recoveryPhase: "prepared",
        recoveryGraphDigest: intent.digest,
        recoveryExpectedTxid: intent.expectedTxid,
        recoveryPreparedArkTx: intent.arkTx,
        recoveryPreparedCheckpoints: intent.checkpoints,
    };
};

const submittedRecovery = async (row = sourceAdvance(), prevTx?: Uint8Array): Promise<Advance> => {
    const prepared = preparedRecovery(row, prevTx);
    return {
        ...prepared,
        recoveryPhase: "submitted",
        recoveryTxid: prepared.recoveryExpectedTxid,
        recoverySubmittedAt: row.updatedAt,
    };
};

type AttemptPhase = "prepared" | "failed-before-prepare" | "failed-after-prepare" | "submitted";

const attemptedRecovery = async (phase: AttemptPhase): Promise<Advance> => {
    const failure = {
        recoveryAttempts: 1,
        recoveryLastAttemptAt: NOW,
        failureCode: "recovery_artifact_invalid",
        failureDetail: "retained",
    };
    if (phase === "prepared")
        return {
            ...preparedRecovery(),
            ...failure,
            recoveryNextAttemptAt: Number.MAX_SAFE_INTEGER,
        };
    if (phase === "submitted")
        return {
            ...(await submittedRecovery()),
            recoveryAttempts: 1,
            recoveryLastAttemptAt: NOW,
        };
    return {
        ...(phase === "failed-after-prepare" ? preparedRecovery() : sourceAdvance()),
        state: "recovering",
        recoveryPhase: "failed",
        ...failure,
    };
};

const startupError = (row: Advance): string | undefined => {
    try {
        assertRecoveryStartupInvariants([row], config());
        return undefined;
    } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause);
    }
};

const noIndexer = {
    getVirtualTxs: async () => ({ txs: [] as string[] }),
    getVtxos: async () => ({ vtxos: [] }),
};

const taxi = SingleKey.fromPrivateKey(operatorPrivkey);

/** The indexer after a lost reply: it serves exactly these coins. */
const ledger = (coins: Record<string, Partial<VirtualCoin>>) => ({
    ...noIndexer,
    getVtxos: vi.fn(async (options?: { outpoints?: { txid: string; vout: number }[] }) => ({
        vtxos: (options?.outpoints ?? []).flatMap(({ txid, vout }) => {
            const coin = coins[`${txid}:${vout}`];
            return coin ? [{ txid, vout, ...coin } as VirtualCoin] : [];
        }),
    })),
});

const point = (outpoint?: { txid: string; vout: number }) => `${outpoint!.txid}:${outpoint!.vout}`;

const unsigned = (psbt: string) => {
    const tx = Transaction.fromPSBT(base64.decode(psbt));
    tx.updateInput(0, { tapScriptSig: undefined });
    return base64.encode(tx.toPSBT());
};

/** Signs as the Taxi, then as arkd: the graph a one-shot reclaim leaves on the ledger. */
const reclaimedGraph = async (intent: RecoveryIntent) => {
    const sign = async (psbt: string) =>
        base64.encode((await taxi.sign(Transaction.fromPSBT(base64.decode(psbt)), [0])).toPSBT());
    return signingOperator().submitTx(
        await sign(intent.arkTx),
        await Promise.all(intent.checkpoints.map(sign)),
    );
};

/** A batch leaf holding the renewed covenant at vout 1, away from the lockup's vout 0. */
const renewedCoin = (
    row: Advance,
    leaf: { amount?: bigint; script?: Uint8Array; units?: bigint } = {},
) => {
    const covenant = new DustCovenantScript({
        serverKey,
        vtxoMinAmount: config().vtxoMinAmount,
        params: covenantParamsOf(row),
    });
    const tx = new Transaction({ version: 3, lockTime: 0 });
    tx.addInput({ txid: "77".repeat(32), index: 0, sequence: 0xffffffff });
    tx.addOutput({ amount: 1_000n, script: payoutPkScript(row.operatorKey, 1_000n, row.dust) });
    tx.addOutput({
        amount: leaf.amount ?? lockupSats(row),
        script: leaf.script ?? covenant.pkScript,
    });
    const units = leaf.units ?? row.assetUnits;
    if (units !== undefined)
        tx.addOutput(
            Extension.create([
                asset.Packet.create([
                    asset.AssetGroup.create(
                        asset.AssetId.create("12".repeat(32), 7),
                        null,
                        [],
                        [asset.AssetOutput.create(1, units)],
                        [],
                    ),
                ]),
            ]).txOut(),
        );
    tx.addOutput(P2A);
    return {
        renewed: { ...row, outpoint: { txid: tx.id, vout: 1 }, renewals: 1 },
        prevTx: tx.toBytes(),
        psbt: base64.encode(tx.toPSBT()),
    };
};

describe("recovery graph", () => {
    it.each(["height", "time"] as const)(
        "builds the exact recovery leaf graph over %s funding",
        (kind) => {
            const row = sourceAdvance(kind);
            const intent = buildRecoveryIntent(row, config());
            const arkTx = Transaction.fromPSBT(base64.decode(intent.arkTx));
            const checkpoint = Transaction.fromPSBT(base64.decode(intent.checkpoints[0]!));
            const lockup = lockupSats(row);

            expect(arkTx.lockTime).toBe(Number(row.locktime));
            expect(checkpoint.lockTime).toBe(Number(row.locktime));
            expect(arkTx.getInput(0).sequence).toBe(0xfffffffe);
            expect(arkTx.getOutput(0)).toEqual({
                amount: lockup,
                script: payoutPkScript(row.operatorKey, lockup, row.dust),
            });
            expect(Extension.fromTx(arkTx).getEmulatorPacket()?.entries).toMatchObject([
                { vin: 0 },
            ]);
            expect(arkTx.getOutput(2)).toEqual(P2A);
            expect(getArkPsbtFields(arkTx, 0, PrevArkTxField)).toHaveLength(1);
            expect(intent.expectedTxid).toBe(arkTx.id);
            expect(intent.digest).toBe(digest(intent));
        },
    );

    it("reclaims the covenant whole to the operator through the reclaim leaf", () => {
        const row = sourceAdvance("time", false, { topup: 330n, paymentSats: 20n });
        const intent = buildRecoveryIntent(row, config());
        const arkTx = Transaction.fromPSBT(base64.decode(intent.arkTx));
        const covenant = new DustCovenantScript({
            serverKey,
            vtxoMinAmount: config().vtxoMinAmount,
            params: covenantParamsOf(row),
        });

        expect(arkTx.outputsLength).toBe(3);
        expect(arkTx.getOutput(0)).toEqual({
            amount: 350n,
            script: payoutPkScript(row.operatorKey, 350n, row.dust),
        });
        expect(arkTx.getOutput(2)).toEqual(P2A);
        expect(
            Extension.fromTx(arkTx)
                .getEmulatorPacket()!
                .entries.map((e) => hex.encode(e.script)),
        ).toEqual([hex.encode(covenant.covenant.reclaim!)]);
        expect(hex.encode(covenant.covenant.reclaim!)).not.toBe(
            hex.encode(covenant.covenant.refund),
        );
        expect(intent.expectedTxid).toBe(arkTx.id);
    });

    it("round-trips a prepared reclaim through startup without quarantine", () => {
        const row = sourceAdvance("time", false, { topup: 330n, paymentSats: 20n });
        expect(() => assertRecoveryStartupInvariants([row], config())).not.toThrow();
        expect(() =>
            assertRecoveryStartupInvariants([preparedRecovery(row)], config()),
        ).not.toThrow();
        expect(startupError(preparedRecovery(row))).toBeUndefined();
    });

    it("holds the deadline to its own invariant, not the funding coins'", () => {
        const row = sourceAdvance("time", false, { topup: 330n, paymentSats: 20n });
        expect(() => assertRecoveryStartupInvariants([row], config())).not.toThrow();

        expect(() =>
            assertRecoveryStartupInvariants(
                [{ ...row, recoveryLocktime: { kind: "height", value: row.locktime } }],
                config(),
            ),
        ).toThrow(/a recovery locktime must be time-domain/);
        expect(() =>
            assertRecoveryStartupInvariants(
                [{ ...row, createdAt: Number(row.locktime) }],
                config(),
            ),
        ).toThrow(/the deadline must fall after the lockup/);
        expect(() =>
            assertRecoveryStartupInvariants(
                [{ ...row, batchExpiry: { kind: "time", value: row.locktime + 1n } }],
                config(),
            ),
        ).toThrow(/stores no batch expiry/);
    });

    it("moves a reclaim's whole asset holding to the operator output", () => {
        const row = sourceAdvance("time", true, { topup: 330n });
        const packet = Extension.fromTx(
            Transaction.fromPSBT(base64.decode(buildRecoveryIntent(row, config()).arkTx)),
        ).getAssetPacket()!.groups[0]!;

        expect(packet.inputs.map((input) => [input.vin, input.amount])).toEqual([
            [0, 9_007_199_254_740_993n],
        ]);
        expect(packet.outputs.map((output) => [output.vout, output.amount])).toEqual([
            [0, 9_007_199_254_740_993n],
        ]);
    });

    it("moves the exact persisted asset units to the reclaim output", () => {
        const intent = buildRecoveryIntent(sourceAdvance("height", true), config());
        const packet = Extension.fromTx(
            Transaction.fromPSBT(base64.decode(intent.arkTx)),
        ).getAssetPacket()!.groups[0]!;

        expect(packet.inputs.map((input) => [input.vin, input.amount])).toEqual([
            [0, 9_007_199_254_740_993n],
        ]);
        expect(packet.outputs.map((output) => [output.vout, output.amount])).toEqual([
            [0, 9_007_199_254_740_993n],
        ]);
    });

    it("rebuilds receiver-owned recycle recovery after restart", () => {
        const path = dbFile();
        const row = sourceAdvance("height", true, {
            recoveryRecipient: "receiver",
            claimMode: "recycle",
        });
        const first = open(path);
        new AdvanceRepository(first).insert(row);
        first.close();
        const persisted = new AdvanceRepository(open(path)).get(row.id)!;
        const expected = new DustCovenantScript({
            serverKey,
            vtxoMinAmount: config().vtxoMinAmount,
            params: {
                receiverKey: persisted.receiverKey,
                senderKey: persisted.senderKey,
                operatorKey: persisted.operatorKey,
                operatorSignerKey: persisted.operatorSignerKey,
                exitDelay: persisted.exitDelay,
                dust: persisted.dust,
                topup: persisted.topup,
                locktime: persisted.locktime,
                assetId: persisted.assetId,
                recoveryRecipient: "receiver",
                claimMode: "recycle",
            },
        });
        expect(persisted).toMatchObject({
            recoveryRecipient: "receiver",
            claimMode: "recycle",
            covenantAddress: expected.address(config().addressHrp, serverKey).encode(),
        });

        const intent = buildRecoveryIntent(persisted, config());
        const tx = Transaction.fromPSBT(base64.decode(intent.arkTx));
        const lockup = lockupSats(persisted);
        expect(tx.getOutput(0)).toEqual({
            amount: lockup,
            script: payoutPkScript(persisted.operatorKey, lockup, persisted.dust),
        });
        expect(tx.getOutput(0).script).not.toEqual(
            payoutPkScript(persisted.senderKey, lockup, persisted.dust),
        );
        expect(Extension.fromTx(tx).getAssetPacket()!.groups[0]!.outputs[0]).toMatchObject({
            vout: 0,
            amount: 9_007_199_254_740_993n,
        });
        expect(Extension.fromTx(tx).getEmulatorPacket()!.entries[0]!.script).toEqual(
            expected.covenant.reclaim,
        );
    });

    it.each([
        ["sender-paid", undefined],
        ["sats-fare", { currency: "sats", units: 7n }],
        ["asset-fare", { currency: "asset", units: 9n }],
    ] as const)("rebuilds the quoted covenant for a persisted %s advance", (_, receiverFare) => {
        const path = dbFile();
        const row = sourceAdvance("height", true, {
            recoveryRecipient: "receiver",
            claimMode: "recycle",
            ...(receiverFare ? { receiverFare } : {}),
        });
        const first = open(path);
        new AdvanceRepository(first).insert(row);
        first.close();
        const persisted = new AdvanceRepository(open(path)).get(row.id)!;
        expect(persisted.receiverFare).toEqual(receiverFare);
        const quoted = Transaction.fromPSBT(
            base64.decode(decodeLockupEnvelope(row.unsignedLockupTx).arkTx),
        ).getOutput(0).script;

        const intent = buildRecoveryIntent(persisted, config());
        const checkpoint = Transaction.fromPSBT(base64.decode(intent.checkpoints[0]!));
        expect(checkpoint.getInput(0).witnessUtxo!.script).toEqual(quoted);
    });

    it("rebuilds a stored advance at its own exit delay, not today's config", () => {
        const stored = sourceAdvance("height", false, {
            exitDelay: { value: 86_016n, type: "seconds" },
        });
        const cfg = config();
        const rebuilt = new DustCovenantScript({
            serverKey: cfg.serverPubkey,
            vtxoMinAmount: cfg.vtxoMinAmount,
            params: covenantParamsOf(stored),
        });
        const moved = { ...cfg, exitDelay: { value: 1024n, type: "seconds" as const } };
        expect(buildRecoveryIntent(stored, moved).expectedTxid).toBe(
            buildRecoveryIntent(stored, cfg).expectedTxid,
        );
        expect(rebuilt.pkScript).toEqual(
            new DustCovenantScript({
                serverKey: moved.serverPubkey,
                vtxoMinAmount: moved.vtxoMinAmount,
                params: covenantParamsOf(stored),
            }).pkScript,
        );
    });

    it("rejects drift in persisted operator funding and fare facts", () => {
        const row = sourceAdvance();
        expect(() =>
            buildRecoveryIntent(
                { ...row, operatorInputs: [{ txid: "ff".repeat(32), vout: 0 }] },
                config(),
            ),
        ).toThrow(/operator funding/);
        expect(() =>
            buildRecoveryIntent({ ...row, fare: { currency: "sats", units: 11n } }, config()),
        ).toThrow(/fare/);
    });

    it("rejects a direct positive sats fare with a missing payer at startup and recovery", () => {
        const row = sourceAdvance();
        const envelope = decodeLockupEnvelope(row.unsignedLockupTx);
        delete envelope.satsFarePayer;
        const invalid = { ...row, unsignedLockupTx: encodeLockupEnvelope(envelope) };
        expect(() => buildRecoveryIntent(invalid, config())).toThrow(/recovery graph is malformed/);
        expect(() => assertRecoveryStartupInvariants([invalid], config())).toThrow(
            /sats fare payer/,
        );
    });

    it("audits a lockup whose operator change rides on the fare output", () => {
        const operatorKey = operatorTree.tweakedPublicKey;
        const row = sourceAdvance("height", false, { operatorKey });
        const cfg = config({ operatorKey });
        const source = Transaction.fromPSBT(
            base64.decode(decodeLockupEnvelope(row.unsignedLockupTx).arkTx),
        );
        // Covenant, the merged operator payout, sender change, anchor — a separate
        // change output would make five and repeat output 1's script.
        expect(source.outputsLength).toBe(4);
        expect(source.getOutput(1).amount).toBe(20_000n - row.topup + row.fare.units);
        expect(() => buildRecoveryIntent(row, cfg)).not.toThrow();
        expect(() =>
            buildRecoveryIntent({ ...row, fare: { currency: "sats", units: 11n } }, cfg),
        ).toThrow(/fare/);
    });

    it("rejects a persisted unsigned graph id that does not commit to the graph", () => {
        const row = sourceAdvance();
        const envelope = decodeLockupEnvelope(row.unsignedLockupTx);
        const unsignedLockupId = "ff".repeat(32);
        expect(() =>
            buildRecoveryIntent(
                {
                    ...row,
                    unsignedLockupId,
                    unsignedLockupTx: encodeLockupEnvelope({
                        ...envelope,
                        unsignedTxId: unsignedLockupId,
                    }),
                },
                config(),
            ),
        ).toThrow(/unsigned graph/);
    });
});

describe("renewed covenant recovery", () => {
    it.each([false, true])("reclaims at the adopted successor (asset: %s)", (withAsset) => {
        const row = sourceAdvance("time", withAsset);
        const { renewed, prevTx } = renewedCoin(row);
        const intent = buildRecoveryIntent(renewed, config(), prevTx);
        const arkTx = Transaction.fromPSBT(base64.decode(intent.arkTx));
        const input = Transaction.fromPSBT(base64.decode(intent.checkpoints[0]!)).getInput(0);

        expect([hex.encode(input.txid!), input.index]).toEqual([renewed.outpoint.txid, 1]);
        expect(getArkPsbtFields(arkTx, 0, PrevArkTxField)).toEqual([prevTx]);
        expect(arkTx.getOutput(0)).toEqual({
            amount: lockupSats(row),
            script: payoutPkScript(row.operatorKey, lockupSats(row), row.dust),
        });
        expect(intent.expectedTxid).toBe(arkTx.id);
    });

    it.each([
        ["value", (row: Advance) => ({ amount: lockupSats(row) - 1n }), /renewed .* value/],
        [
            "script",
            (row: Advance) => ({ script: payoutPkScript(row.operatorKey, 1_000n, row.dust) }),
            /renewed covenant script/,
        ],
        ["assets", (row: Advance) => ({ units: row.assetUnits! - 1n }), /renewed .* holdings/],
    ])("refuses a successor whose %s differs", (_name, leaf, message) => {
        const row = sourceAdvance("time", true);
        const { renewed, prevTx } = renewedCoin(row, leaf(row));
        expect(() => buildRecoveryIntent(renewed, config(), prevTx)).toThrow(message);
    });

    it("refuses a missing or foreign successor transaction", () => {
        const row = sourceAdvance("time", true);
        const { renewed } = renewedCoin(row);
        const foreign = renewedCoin(row, { amount: lockupSats(row) + 1n }).prevTx;
        expect(() => buildRecoveryIntent(renewed, config())).toThrow(/source is missing/);
        expect(() => buildRecoveryIntent(renewed, config(), foreign)).toThrow(/not the successor/);
    });

    /** What the watcher makes of a signed reclaim of the advance's current coin. */
    const classifyReclaim = (
        advance: Advance,
        arkTx: string,
        checkpoint: string,
        assets?: VirtualCoin["assets"],
    ) => {
        const covenant = new DustCovenantScript({
            serverKey,
            vtxoMinAmount: config().vtxoMinAmount,
            params: covenantParamsOf(advance),
        });
        const coin = {
            ...advance.outpoint!,
            value: Number(lockupSats(advance)),
            script: hex.encode(covenant.pkScript),
            isSpent: true,
            spentBy: Transaction.fromPSBT(base64.decode(checkpoint)).id,
            arkTxId: Transaction.fromPSBT(base64.decode(arkTx)).id,
            assets,
        } as unknown as VirtualCoin;
        const indexer = {
            getVtxos: async () => ({ vtxos: [] }),
            getVirtualTxs: async () => ({ txs: [arkTx, checkpoint] }),
        };
        return classifyObservedSpend(
            advance,
            coin,
            { indexer, config: config() },
            { height: 700000, time: Number(advance.locktime) },
        );
    };

    it("has the watcher classify the signed reclaim of a successor as recovered", async () => {
        const { renewed, prevTx } = renewedCoin(sourceAdvance("time"));
        const intent = buildRecoveryIntent(renewed, config(), prevTx);
        const signed = await reclaimedGraph(intent);
        await expect(
            classifyReclaim(renewed, signed.finalArkTx, signed.signedCheckpointTxs[0]!),
        ).resolves.toEqual({ kind: "recovered", txid: intent.expectedTxid });
    });

    it("reclaims a renewed asset covenant through the runner, moving its whole holding", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance("time", true);
        advances.insert(row);
        const { renewed, psbt } = renewedCoin(row);
        expect(advances.recordCovenantRenewed(row.id, renewed.outpoint, NOW + 1)).toBe(true);
        const operator = signingOperator();
        await createRecoveryRunner({
            advances,
            ark: operator,
            indexer: { ...noIndexer, getVirtualTxs: async () => ({ txs: [psbt] }) },
            identity: taxi,
            config: config(),
            workerId: "worker",
            now: () => NOW + 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        }).recover(advances.get(row.id)!);

        const reclaimed = advances.get(row.id)!;
        expect(reclaimed).toMatchObject({ state: "recovering", recoveryPhase: "submitted" });
        const landed = await operator.submitTx.mock.results[0]!.value;
        const ark = Transaction.fromPSBT(base64.decode(landed.finalArkTx));
        const source = Transaction.fromRaw(getArkPsbtFields(ark, 0, PrevArkTxField)[0]!);
        const [held] = Extension.fromTx(source).getAssetPacket()!.groups;
        const [moved] = Extension.fromTx(ark).getAssetPacket()!.groups;
        const id = held!.assetId!.toString();
        expect(held!.outputs.filter(({ vout }) => vout === renewed.outpoint.vout)).toMatchObject([
            { amount: row.assetUnits },
        ]);
        expect(moved!.assetId!.toString()).toBe(id);
        expect(moved!.inputs.map(({ vin, amount }) => [vin, amount])).toEqual([
            [0, row.assetUnits],
        ]);
        expect(moved!.outputs.map(({ vout, amount }) => [vout, amount])).toEqual([
            [0, row.assetUnits],
        ]);
        await expect(
            classifyReclaim(reclaimed, landed.finalArkTx, landed.signedCheckpointTxs[0]!, [
                { assetId: id, amount: row.assetUnits! },
            ]),
        ).resolves.toEqual({ kind: "recovered", txid: ark.id });
    });

    // The asset fixture's hand-built graph never passes the startup lockup audit.
    it("starts with a renewed row locked, prepared and submitted", async () => {
        const { renewed, prevTx } = renewedCoin(sourceAdvance("time"));
        expect(startupError(renewed)).toBeUndefined();
        expect(startupError(preparedRecovery(renewed, prevTx))).toBeUndefined();
        expect(startupError(await submittedRecovery(renewed, prevTx))).toBeUndefined();
    });
});

describe("startup recovery invariant", () => {
    it("fails closed on persisted quotes bound to a different operator payout after restart", () => {
        const db = openTestStore(":memory:").db;
        databases.push(db);
        const advances = new AdvanceRepository(db);
        const row = sourceAdvance();
        advances.insert(row);
        const persisted = advances.get(row.id)!;
        expect(() => assertRecoveryStartupInvariants([persisted], config())).not.toThrow();
        expect(() =>
            assertRecoveryStartupInvariants(
                [persisted],
                config({ operatorKey: operatorTree.tweakedPublicKey }),
            ),
        ).toThrow(/persisted lockup graph/);
    });
    it.each([
        [
            "actual Arkade input",
            (arkTx: Transaction, _checkpoints: Transaction[], operatorInputIndex: number) =>
                arkTx.updateInput(operatorInputIndex, { txid: "ff".repeat(32) }),
        ],
        [
            "zero checkpoints",
            (_arkTx: Transaction, checkpoints: Transaction[]) => checkpoints.splice(0),
        ],
        [
            "missing checkpoint",
            (_arkTx: Transaction, checkpoints: Transaction[]) => checkpoints.pop(),
        ],
        [
            "reordered checkpoints",
            (_arkTx: Transaction, checkpoints: Transaction[]) => checkpoints.reverse(),
        ],
        [
            "checkpoint amount",
            (_arkTx: Transaction, checkpoints: Transaction[]) => {
                const input = checkpoints[0]!.getInput(0);
                checkpoints[0]!.updateInput(0, {
                    witnessUtxo: { ...input.witnessUtxo!, amount: input.witnessUtxo!.amount + 1n },
                });
            },
        ],
        [
            "checkpoint input",
            (_arkTx: Transaction, checkpoints: Transaction[]) =>
                checkpoints[0]!.updateInput(0, { index: 17 }),
        ],
    ] as const)("rejects a self-consistent graph with mutated %s", (_label, mutate) => {
        const row = mutateLockupGraph(sourceAdvance(), mutate);
        expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
            new RegExp(`${row.id}.*persisted lockup graph`),
        );
    });

    it("rejects a self-consistent graph with mutated checkpoint script", () => {
        const row = sourceAdvance();
        const envelope = decodeLockupEnvelope(row.unsignedLockupTx);
        const checkpoint = RawPSBTV0.decode(base64.decode(envelope.checkpoints[0]!));
        checkpoint.inputs[0]!.witnessUtxo!.script = new Uint8Array([0x51]);
        const checkpoints = [...envelope.checkpoints];
        checkpoints[0] = base64.encode(RawPSBTV0.encode(checkpoint));
        const corrupted = {
            ...row,
            unsignedLockupTx: encodeLockupEnvelope({ ...envelope, checkpoints }),
        };
        expect(() => assertRecoveryStartupInvariants([corrupted], config())).toThrow(
            new RegExp(`${row.id}.*persisted lockup graph`),
        );
    });

    it("proves every locked row can reconstruct its exact recovery graph", () => {
        const corrupt = { ...sourceAdvance(), unsignedLockupTx: "not-base64" };
        expect(() => assertRecoveryStartupInvariants([corrupt], config())).toThrow(
            /recovery-height.*persisted lockup graph is invalid/,
        );
        expect(() => assertRecoveryStartupInvariants([sourceAdvance()], config())).not.toThrow();
    });

    it.each([
        ["locking", { state: "locking", outpoint: undefined }],
        ["locked", { state: "locked" }],
    ] as const)("accepts a valid %s graph without recovery artifacts", (_label, patch) => {
        expect(() =>
            assertRecoveryStartupInvariants([{ ...sourceAdvance(), ...patch }], config()),
        ).not.toThrow();
    });

    it.each([
        ["phase", { recoveryPhase: "prepared" }],
        ["prepared graph", { recoveryGraphDigest: "aa".repeat(32) }],
        ["expected txid", { recoveryExpectedTxid: "aa".repeat(32) }],
        ["prepared Arkade transaction", { recoveryPreparedArkTx: "ark" }],
        ["prepared checkpoints", { recoveryPreparedCheckpoints: [] }],
        ["response Arkade transaction", { recoveryResponseArkTx: "ark" }],
        ["response checkpoints", { recoveryResponseCheckpoints: [] }],
        ["recovery txid", { recoveryTxid: "aa".repeat(32) }],
        ["submitted time", { recoverySubmittedAt: 10 }],
        ["lease", { recoveryLeaseOwner: "worker" }],
        ["attempt count", { recoveryAttempts: 1 }],
        ["attempt time", { recoveryLastAttemptAt: 10 }],
        ["backoff", { recoveryNextAttemptAt: 11 }],
    ] satisfies [string, Partial<Advance>][])(
        "rejects orphan %s facts before recovery",
        (_label, patch) => {
            const row = { ...sourceAdvance(), ...patch };
            expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
                new RegExp(`${row.id}.*before recovery`),
            );
        },
    );

    it.each([
        ["response", { recoveryResponseArkTx: "ark", recoveryResponseCheckpoints: [] }],
        ["txid", { recoveryTxid: "aa".repeat(32) }],
        ["submitted time", { recoverySubmittedAt: 10 }],
        ["partial lease", { recoveryLeaseOwner: "worker" }],
        ["attempt without time", { recoveryAttempts: 1 }],
        ["backoff without attempt", { recoveryNextAttemptAt: 11 }],
        [
            "failure code without detail",
            { recoveryAttempts: 1, recoveryLastAttemptAt: 10, failureCode: "retry" },
        ],
    ] satisfies [string, Partial<Advance>][])(
        "rejects contradictory prepared %s facts",
        (_label, patch) => {
            const row = { ...preparedRecovery(), ...patch };
            expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
                new RegExp(`${row.id}.*recovery`),
            );
        },
    );

    it("accepts prepared retry and lease states with internally complete facts", () => {
        const prepared = preparedRecovery();
        expect(() =>
            assertRecoveryStartupInvariants(
                [
                    {
                        ...prepared,
                        recoveryAttempts: 1,
                        recoveryLastAttemptAt: NOW,
                        recoveryNextAttemptAt: NOW + 1,
                        failureCode: "recovery_submission_ambiguous",
                        failureDetail: "retry retained",
                    },
                    {
                        ...prepared,
                        recoveryLeaseOwner: "worker",
                        recoveryLeaseToken: "token",
                        recoveryLeaseUntil: NOW,
                    },
                ],
                config(),
            ),
        ).not.toThrow();
    });

    it.each([
        ["negative", -1],
        ["NaN", Number.NaN],
        ["non-integer", 10.5],
    ] as const)("rejects a %s recovery submission timestamp", async (_label, timestamp) => {
        const row = { ...(await submittedRecovery()), recoverySubmittedAt: timestamp };
        expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
            new RegExp(`${row.id}.*recovery submission time`),
        );
    });

    it.each([
        [
            "negative lease",
            {
                recoveryLeaseOwner: "worker",
                recoveryLeaseToken: "token",
                recoveryLeaseUntil: -1,
            },
        ],
        [
            "NaN lease",
            {
                recoveryLeaseOwner: "worker",
                recoveryLeaseToken: "token",
                recoveryLeaseUntil: Number.NaN,
            },
        ],
        [
            "non-integer lease",
            {
                recoveryLeaseOwner: "worker",
                recoveryLeaseToken: "token",
                recoveryLeaseUntil: 10.5,
            },
        ],
        [
            "negative attempt",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: -1,
                recoveryNextAttemptAt: NOW + 1,
                failureCode: "retry",
                failureDetail: "retained",
            },
        ],
        [
            "NaN attempt",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: Number.NaN,
                recoveryNextAttemptAt: NOW + 1,
                failureCode: "retry",
                failureDetail: "retained",
            },
        ],
        [
            "non-integer attempt",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: 10.5,
                recoveryNextAttemptAt: NOW + 1,
                failureCode: "retry",
                failureDetail: "retained",
            },
        ],
        [
            "negative retry",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: 0,
                recoveryNextAttemptAt: -1,
                failureCode: "retry",
                failureDetail: "retained",
            },
        ],
        [
            "NaN retry",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: 0,
                recoveryNextAttemptAt: Number.NaN,
                failureCode: "retry",
                failureDetail: "retained",
            },
        ],
        [
            "non-integer retry",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: 0,
                recoveryNextAttemptAt: 10.5,
                failureCode: "retry",
                failureDetail: "retained",
            },
        ],
    ] satisfies [string, Partial<Advance>][])("rejects a %s timestamp", (_label, patch) => {
        const row = { ...preparedRecovery(), ...patch };
        expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
            new RegExp(`${row.id}.*recovery.*time`),
        );
    });

    it.each([
        ["advance creation", { recoverySubmittedAt: NOW - 1 }],
        [
            "last recovery attempt",
            {
                recoveryAttempts: 1,
                recoveryLastAttemptAt: NOW + 1,
                recoverySubmittedAt: NOW,
                updatedAt: NOW + 1,
            },
        ],
        ["persisted update", { recoverySubmittedAt: NOW + 1 }],
    ] satisfies [string, Partial<Advance>][])(
        "rejects a recovery submission before or beyond its %s chronology",
        async (_label, patch) => {
            const row = { ...(await submittedRecovery()), ...patch };
            expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
                new RegExp(`${row.id}.*recovery submission time`),
            );
        },
    );

    it.each([
        ["lease owner", { recoveryLeaseOwner: "   " }],
        ["lease token", { recoveryLeaseToken: "   " }],
    ] satisfies [string, Partial<Advance>][])(
        "rejects a whitespace-only recovery %s",
        (_label, patch) => {
            const row = {
                ...preparedRecovery(),
                recoveryLeaseOwner: "worker",
                recoveryLeaseToken: "token",
                recoveryLeaseUntil: NOW,
                ...patch,
            };
            expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
                new RegExp(`${row.id}.*recovery lease`),
            );
        },
    );

    it.each([
        ["prepared", "empty code", "", "detail"],
        ["prepared", "whitespace code", "   ", "detail"],
        ["prepared", "empty detail", "code", ""],
        ["prepared", "whitespace detail", "code", "   "],
        ["failed", "empty code", "", "detail"],
        ["failed", "whitespace code", "   ", "detail"],
        ["failed", "empty detail", "code", ""],
        ["failed", "whitespace detail", "code", "   "],
    ] as const)("rejects %s recovery with %s", (phase, _label, failureCode, failureDetail) => {
        const prepared = preparedRecovery();
        const row: Advance = {
            ...(phase === "prepared" ? prepared : sourceAdvance()),
            state: "recovering",
            recoveryPhase: phase,
            recoveryAttempts: 1,
            recoveryLastAttemptAt: NOW,
            ...(phase === "prepared" ? { recoveryNextAttemptAt: NOW + 1 } : {}),
            failureCode,
            failureDetail,
        };
        expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
            new RegExp(`${row.id}.*recovery failure facts`),
        );
    });

    it("accepts zero timestamp boundaries and trimmed non-empty failure facts", async () => {
        const base = sourceAdvance();
        const epoch = { ...base, createdAt: 0, updatedAt: 0 };
        const prepared = preparedRecovery(epoch);
        const submitted = {
            ...(await submittedRecovery(epoch)),
            recoveryAttempts: 1,
            recoveryLastAttemptAt: 0,
            recoverySubmittedAt: 0,
        };
        const failed: Advance = {
            ...epoch,
            state: "recovering",
            recoveryPhase: "failed",
            recoveryAttempts: 1,
            recoveryLastAttemptAt: 0,
            failureCode: " recovery_artifact_invalid ",
            failureDetail: " quarantined ",
        };
        expect(() =>
            assertRecoveryStartupInvariants(
                [
                    submitted,
                    failed,
                    {
                        ...prepared,
                        recoveryAttempts: 1,
                        recoveryLastAttemptAt: 0,
                        recoveryNextAttemptAt: 1,
                        failureCode: " recovery_submission_ambiguous ",
                        failureDetail: " retry retained ",
                    },
                    {
                        ...prepared,
                        recoveryLeaseOwner: " worker ",
                        recoveryLeaseToken: " token ",
                        recoveryLeaseUntil: 0,
                    },
                ],
                config(),
            ),
        ).not.toThrow();
    });

    describe.each([
        "prepared",
        "failed-before-prepare",
        "failed-after-prepare",
        "submitted",
    ] as const)("%s recovery attempt chronology", (phase) => {
        it.each([
            ["before creation", (row: Advance) => row.createdAt - 1],
            ["after update", (row: Advance) => row.updatedAt + 1],
        ] as const)("rejects a last attempt %s directly and after SQLite", async (_label, at) => {
            const valid = await attemptedRecovery(phase);
            const row = { ...valid, recoveryLastAttemptAt: at(valid) };
            const directError = startupError(row);
            const database = open(":memory:");
            const advances = new AdvanceRepository(database);
            advances.insert(row);
            const persistedError = startupError(advances.get(row.id)!);

            expect.soft(directError).toMatch(new RegExp(`${row.id}.*recovery attempt time`));
            expect.soft(persistedError).toMatch(new RegExp(`${row.id}.*recovery attempt time`));
        });
    });

    it("accepts maximum safe future retry and lease deadlines directly and after SQLite", () => {
        const prepared = preparedRecovery();
        const rows: Advance[] = [
            {
                ...prepared,
                recoveryAttempts: 1,
                recoveryLastAttemptAt: prepared.updatedAt,
                recoveryNextAttemptAt: Number.MAX_SAFE_INTEGER,
                failureCode: "recovery_submission_ambiguous",
                failureDetail: "retry retained",
            },
            {
                ...prepared,
                recoveryLeaseOwner: "worker",
                recoveryLeaseToken: "token",
                recoveryLeaseUntil: Number.MAX_SAFE_INTEGER,
            },
        ];
        for (const row of rows) {
            expect(startupError(row)).toBeUndefined();
            const database = open(":memory:");
            const advances = new AdvanceRepository(database);
            advances.insert(row);
            expect(startupError(advances.get(row.id)!)).toBeUndefined();
        }
    });

    it.each([
        ["response", { recoveryResponseArkTx: "ark", recoveryResponseCheckpoints: [] }],
        ["txid", { recoveryTxid: "aa".repeat(32) }],
        ["submitted time", { recoverySubmittedAt: 10 }],
        ["partial prepared", { recoveryGraphDigest: "aa".repeat(32) }],
        ["partial lease", { recoveryLeaseToken: "token" }],
    ] satisfies [string, Partial<Advance>][])(
        "rejects contradictory failed %s facts",
        (_label, patch) => {
            const row = {
                ...sourceAdvance(),
                state: "recovering" as const,
                recoveryPhase: "failed" as const,
                recoveryAttempts: 1,
                recoveryLastAttemptAt: 10,
                failureCode: "recovery_artifact_invalid",
                failureDetail: "quarantined",
                ...patch,
            };
            expect(() => assertRecoveryStartupInvariants([row], config())).toThrow(
                new RegExp(`${row.id}.*recovery`),
            );
        },
    );

    it("accepts exact prepared, submitted, and failed phase matrices", async () => {
        const prepared = preparedRecovery();
        const submitted = {
            ...prepared,
            recoveryPhase: "submitted" as const,
            recoveryTxid: prepared.recoveryExpectedTxid,
            recoverySubmittedAt: NOW,
        };
        const failed = {
            ...prepared,
            recoveryPhase: "failed" as const,
            recoveryAttempts: 1,
            recoveryLastAttemptAt: NOW,
            failureCode: "recovery_artifact_invalid",
            failureDetail: "quarantined",
        };
        const failedBeforePrepare = {
            ...sourceAdvance(),
            state: "recovering" as const,
            recoveryPhase: "failed" as const,
            recoveryAttempts: 1,
            recoveryLastAttemptAt: NOW,
            failureCode: "recovery_artifact_invalid",
            failureDetail: "preparation failed",
        };
        expect(() =>
            assertRecoveryStartupInvariants(
                [prepared, submitted, failed, failedBeforePrepare],
                config(),
            ),
        ).not.toThrow();
        expect(() =>
            assertRecoveryStartupInvariants(
                [
                    {
                        ...submitted,
                        recoveryAttempts: 1,
                        recoveryLastAttemptAt: NOW,
                        recoveryNextAttemptAt: NOW + 1,
                    },
                ],
                config(),
            ),
        ).toThrow(/completed recovery retains retry facts/);
    });

    it("rejects a missing or mismatched recovery locktime tag with the advance id", () => {
        const missing = { ...sourceAdvance(), recoveryLocktime: undefined };
        expect(() => assertRecoveryStartupInvariants([missing], config())).toThrow(
            /recovery-height.*recovery locktime/,
        );
        const mismatch = {
            ...sourceAdvance(),
            recoveryLocktime: { kind: "time" as const, value: 850_000n },
        };
        expect(() => assertRecoveryStartupInvariants([mismatch], config())).toThrow(
            /recovery-height.*value differs/,
        );
    });

    // The budget races the lockup, not a funding expiry the advance no longer
    // stores, so a stored expiry is itself the refusal.
    it.each(["height", "time"] as const)(
        "refuses a covenant advance that stored a %s batch expiry",
        (kind) => {
            const row = sourceAdvance(kind);
            const stored = { ...row, batchExpiry: { kind, value: row.locktime + 7_200n } };
            expect(() => assertRecoveryStartupInvariants([stored], config())).toThrow(
                new RegExp(`${row.id}.*stores no batch expiry`),
            );
        },
    );

    it("rejects an unknown recovery phase", () => {
        const invalid = {
            ...sourceAdvance(),
            state: "recovering" as const,
            recoveryPhase: "unknown",
        } as unknown as Advance;
        expect(() => assertRecoveryStartupInvariants([invalid], config())).toThrow(
            /recovery-height.*unknown recovery phase/,
        );
    });
});

/** The same bound fill with its covenant output swapped to `target`, every
 * vout-bearing fact remapped, the graph resealed and the preflight rebuilt. */
const movedCovenant = (advance: Advance, target: number, cfg: RuntimeConfig): Advance => {
    const swap = (vout: number): number => (vout === 0 ? target : vout === target ? 0 : vout);
    const moved = patchJointSource(advance, (source) => {
        const tx = Transaction.fromPSBT(base64.decode(source.graph.arkTx));
        const next = new Transaction({ version: 3, lockTime: 0 });
        for (let i = 0; i < tx.inputsLength; i++) next.addInput(tx.getInput(i));
        const outputs = Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i));
        const packet = Extension.fromTx(tx).getAssetPacket();
        const remapped =
            packet &&
            Extension.create([
                asset.Packet.create(
                    packet.groups.map((group) =>
                        asset.AssetGroup.create(
                            group.assetId,
                            group.controlAsset,
                            group.inputs,
                            group.outputs.map((output) =>
                                asset.AssetOutput.create(swap(output.vout), output.amount),
                            ),
                            [],
                        ),
                    ),
                ),
            ]).txOut();
        for (let i = 0; i < outputs.length; i++) {
            const output = outputs[swap(i)]!;
            const isPacket = output.script && Extension.isExtension(output.script);
            next.addOutput(isPacket && remapped ? remapped : output);
        }
        source.graph = sealGraph({ ...source.graph, arkTx: base64.encode(next.toPSBT()) });
        source.covenantOutputIndex = target;
        source.operatorPayouts = source.operatorPayouts.map((payout) => ({
            ...payout,
            vout: swap(payout.vout),
        }));
    });
    const graphId = readFundingSource(moved.unsignedLockupTx);
    const rebound: Advance = {
        ...moved,
        unsignedLockupId: graphId.kind === "fill" ? graphId.graphId : advance.unsignedLockupId,
    };
    const preflight = buildRecoveryIntent(
        {
            ...rebound,
            outpoint: {
                txid: graphId.kind === "fill" ? graphId.covenantOutpoint.txid : "",
                vout: target,
            },
        },
        cfg,
    );
    return patchJointSource(rebound, (source) => {
        source.recoveryPreflight = {
            digest: preflight.digest,
            expectedTxid: preflight.expectedTxid,
            arkTx: preflight.arkTx,
            checkpoints: [...preflight.checkpoints],
        };
    });
};

describe("joint-fill startup invariants", () => {
    let world: BoundJointFill;

    beforeAll(async () => {
        world = await createBoundJointFill();
    });
    afterAll(() => world.close());

    it("takes the covenant outpoint from the tagged source for a locking advance", () => {
        expect(world.advance.state).toBe("locking");
        expect(world.advance.outpoint).toBeUndefined();
        expect(() => buildRecoveryIntent(world.advance, world.config)).toThrow(
            /covenant outpoint is missing/,
        );
        expect(() => assertRecoveryStartupInvariants([world.advance], world.config)).not.toThrow();
    });

    it("keeps the legacy lockup validator off a joint-fill source", () => {
        expect(() => validatePersistedLockupGraph(world.advance, world.config)).toThrow();
        expect(() => assertRecoveryStartupInvariants([world.advance], world.config)).not.toThrow();
    });

    it("rejects a joint preflight that no longer rebuilds from the persisted facts", () => {
        const drifted = patchJointSource(world.advance, (source) => {
            source.recoveryPreflight = foreignRecoveryPreflight();
        });
        expect(() => assertRecoveryStartupInvariants([drifted], world.config)).toThrow(
            /receive-1.*joint recovery preflight drifted/,
        );
    });

    // OD-4: the covenant sits where the fill declares, not at output 0. Only a
    // non-zero index surviving a rebuild from persisted bytes proves that.
    it("rebuilds the recovery intent for a covenant recorded away from output 0", () => {
        const moved = movedCovenant(world.advance, 2, world.config);
        const source = readFundingSource(moved.unsignedLockupTx);
        expect(source.kind).toBe("fill");
        if (source.kind !== "fill") return;
        expect(source.source.covenantOutputIndex).toBe(2);
        expect(source.covenantOutpoint.vout).toBe(2);

        const intent = buildRecoveryIntent(
            { ...moved, outpoint: source.covenantOutpoint },
            world.config,
        );
        const checkpoint = Transaction.fromPSBT(base64.decode(intent.checkpoints[0]!));
        expect(checkpoint.getInput(0).index).toBe(2);
        expect(() => assertRecoveryStartupInvariants([moved], world.config)).not.toThrow();
    });

    it("holds a renewed covenant's joint preflight to its lockup", () => {
        const renewed = {
            ...world.advance,
            state: "locked" as const,
            outpoint: { txid: "ab".repeat(32), vout: 1 },
            renewals: 1,
        };
        expect(() => assertRecoveryStartupInvariants([renewed], world.config)).not.toThrow();
        const drifted = patchJointSource(renewed, (source) => {
            source.recoveryPreflight = foreignRecoveryPreflight();
        });
        expect(() => assertRecoveryStartupInvariants([drifted], world.config)).toThrow(
            /joint recovery preflight drifted/,
        );
    });

    it("fails closed on an unreadable joint tag instead of retrying it as legacy", () => {
        const unknown = {
            ...world.advance,
            unsignedLockupTx: 'taxi-source:{"tag":"fill","version":9}',
        };
        expect(() => assertRecoveryStartupInvariants([unknown], world.config)).toThrow(
            /receive-1.*persisted lockup graph is invalid/,
        );
    });
});

describe("durable recovery runner", () => {
    it("stops heartbeat ownership without waiting for a hung arkd response", async () => {
        vi.useFakeTimers();
        try {
            const database = open(":memory:");
            const advances = new AdvanceRepository(database);
            const row = sourceAdvance();
            advances.insert(row);
            let reject!: (error: Error) => void;
            const response = new Promise<never>((_, fail) => {
                reject = fail;
            });
            const ark = { submitTx: vi.fn(() => response) } as unknown as Pick<
                ArkProvider,
                "submitTx"
            >;
            const runner = createRecoveryRunner({
                advances,
                ark,
                indexer: noIndexer,
                identity: taxi,
                config: config(),
                workerId: "worker",
                now: () => 100,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });
            const pending = runner.recover(row);
            await vi.waitFor(() => expect(ark.submitTx).toHaveBeenCalledOnce());
            expect(vi.getTimerCount()).toBeGreaterThan(0);
            runner.stop();
            expect(vi.getTimerCount()).toBe(0);
            reject(new Error("late transport failure"));
            await expect(pending).resolves.toBeUndefined();
            await expect(runner.recover(row)).resolves.toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    it("quarantines a deterministic preparation failure before any network effect", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = { ...sourceAdvance(), unsignedLockupTx: "not-base64" };
        advances.insert(row);
        const ark = { submitTx: vi.fn() } as unknown as Pick<ArkProvider, "submitTx"> & {
            submitTx: ReturnType<typeof vi.fn>;
        };
        const runner = createRecoveryRunner({
            advances,
            ark,
            indexer: noIndexer,
            identity: taxi,
            config: config(),
            workerId: "worker",
            now: () => 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        await expect(runner.recover(row)).rejects.toThrow(/recovery/);
        expect(ark.submitTx).not.toHaveBeenCalled();
        expect(advances.get(row.id)).toMatchObject({
            state: "recovering",
            recoveryPhase: "failed",
            failureCode: "recovery_artifact_invalid",
            recoveryLastAttemptAt: 100,
        });
        expect(new PolicyRepository(database).get().paused).toBe(true);
    });

    it("reveals the four other covenant scripts on the reclaim's Ark input", () => {
        const row = sourceAdvance();
        const intent = buildRecoveryIntent(row, config());
        const script = new DustCovenantScript({
            serverKey: config().serverPubkey,
            vtxoMinAmount: config().vtxoMinAmount,
            params: covenantParamsOf(row),
        });
        const ark = Transaction.fromPSBT(base64.decode(intent.arkTx));
        expect(getArkPsbtFields(ark, 0, OperatorKeyTweak)[0]!.map((h) => hex.encode(h))).toEqual(
            script.operatorKeyTweaks(Leaf.Recovery).map((h) => hex.encode(h)),
        );
    });

    it("signs Arkade input 0 and checkpoint 0 with the Taxi key and submits once", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance();
        advances.insert(row);
        const { submitTx } = signingOperator();
        const submitted = await createRecoveryRunner({
            advances,
            ark: { submitTx },
            indexer: noIndexer,
            identity: taxi,
            config: config(),
            workerId: "worker",
            now: () => NOW + 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        }).recover(row);

        expect(submitTx).toHaveBeenCalledOnce();
        const [arkTx, checkpoints] = submitTx.mock.calls[0]!;
        expect(checkpoints).toHaveLength(1);
        for (const psbt of [arkTx, ...checkpoints])
            expect(
                (Transaction.fromPSBT(base64.decode(psbt)).getInput(0).tapScriptSig ?? []).map(
                    ([meta]) => hex.encode(meta.pubKey),
                ),
            ).toEqual([hex.encode(operatorKey)]);
        const txid = buildRecoveryIntent(row, config()).expectedTxid;
        expect(submitted).toEqual({ txid, submittedAt: NOW + 100, alreadyKnown: false });
        expect(advances.get(row.id)).toMatchObject({
            recoveryPhase: "submitted",
            recoveryTxid: txid,
            recoverySubmittedAt: NOW + 100,
        });
    });

    it("settles a refused or lost reply by the indexed payout, never by the error", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance();
        advances.insert(row);
        const txid = buildRecoveryIntent(row, config()).expectedTxid;
        const ark = {
            submitTx: vi.fn(async () => {
                throw new ArkError(1, `duplicated offchain tx ${txid}`, "INVALID_ARK_PSBT");
            }),
        };
        const indexer = ledger({ [`${txid}:0`]: { isSpent: false } });
        await createRecoveryRunner({
            advances,
            ark,
            indexer,
            identity: taxi,
            config: config(),
            workerId: "worker",
            now: () => NOW + 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        }).recover(row);

        expect(ark.submitTx).toHaveBeenCalledOnce();
        expect(indexer.getVtxos).toHaveBeenCalledWith({ outpoints: [{ txid, vout: 0 }] });
        expect(advances.get(row.id)).toMatchObject({
            state: "recovering",
            recoveryPhase: "submitted",
            recoveryTxid: txid,
        });
    });

    it.each([
        ["unspent", () => ({ isSpent: false }), "recovery_submission_ambiguous"],
        [
            "spent by this reclaim",
            (txid: string) => ({ isSpent: true, arkTxId: txid }),
            "recovery_submission_pending_unfinalized",
        ],
        [
            "spent by another transaction",
            () => ({ isSpent: true, arkTxId: "ab".repeat(32) }),
            "recovery_input_conflict",
        ],
    ] as const)(
        "backs off without pausing when a lost reply leaves the covenant %s",
        async (_name, coin, code) => {
            const database = open(":memory:");
            const advances = new AdvanceRepository(database);
            const policy = new PolicyRepository(database);
            policy.update({ paused: false }, "setup");
            const row = sourceAdvance();
            advances.insert(row);
            const txid = buildRecoveryIntent(row, config()).expectedTxid;
            const lost = {
                submitTx: vi.fn(async () => {
                    throw new Error("reply lost");
                }),
            };
            await expect(
                createRecoveryRunner({
                    advances,
                    ark: lost,
                    indexer: ledger({ [point(row.outpoint)]: coin(txid) }),
                    identity: taxi,
                    config: config(),
                    workerId: "worker",
                    now: () => NOW + 100,
                    leaseSeconds: 30,
                    backoffSeconds: 1,
                }).recover(row),
            ).rejects.toThrow();
            expect(lost.submitTx).toHaveBeenCalledOnce();
            expect(advances.get(row.id)).toMatchObject({
                state: "recovering",
                recoveryPhase: "prepared",
                failureCode: code,
                recoveryNextAttemptAt: NOW + 101,
            });
            expect(policy.get().paused).toBe(false);
        },
    );

    it("leaves a reclaim another spend beat recovering for the watcher, blocking nothing", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const policy = new PolicyRepository(database);
        policy.update({ paused: false }, "setup");
        const row = sourceAdvance();
        advances.insert(row);
        const sweeper = createSweeper({
            advances,
            recovery: createRecoveryRunner({
                advances,
                ark: { submitTx: vi.fn(async () => Promise.reject(new Error("refused"))) },
                indexer: ledger({
                    [point(row.outpoint)]: { isSpent: true, arkTxId: "ab".repeat(32) },
                }),
                identity: taxi,
                config: config(),
                workerId: "worker",
                now: () => NOW + 100,
                leaseSeconds: 30,
                backoffSeconds: 1,
            }),
            now: () => NOW + 100,
            config: config(),
            policy,
            observed: () => ({
                swept: false,
                expiry: { kind: "time", value: row.locktime + 86_400n },
            }),
        });

        await sweeper.tick(null, row.locktime);
        await vi.waitFor(() =>
            expect(advances.get(row.id)?.failureCode).toBe("recovery_input_conflict"),
        );
        await sweeper.tick(null, row.locktime);
        expect(advances.get(row.id)).toMatchObject({
            state: "recovering",
            recoveryPhase: "prepared",
        });
        expect(sweeper.status().blockers).toEqual([]);
        expect(policy.get().paused).toBe(false);
    });

    it("resumes a submitted row from its txid alone", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = await submittedRecovery();
        expect(startupError(row)).toBeUndefined();
        advances.insert(row);
        const ark = signingOperator();
        await expect(
            createRecoveryRunner({
                advances,
                ark,
                indexer: noIndexer,
                identity: taxi,
                config: config(),
                workerId: "worker",
                now: () => NOW + 100,
                leaseSeconds: 30,
                backoffSeconds: 1,
            }).recover(row),
        ).resolves.toEqual({
            txid: row.recoveryTxid,
            submittedAt: row.recoverySubmittedAt,
            alreadyKnown: true,
        });
        expect(ark.submitTx).not.toHaveBeenCalled();
    });

    it("reopens after an ambiguous submit and retries byte-identical persisted artifacts", async () => {
        const path = dbFile();
        const firstDb = open(path);
        const firstRepo = new AdvanceRepository(firstDb);
        const row = sourceAdvance();
        firstRepo.insert(row);
        const calls: [string, string[]][] = [];
        const ambiguous = {
            submitTx: vi.fn(async (arkTx: string, checkpoints: string[]) => {
                calls.push([arkTx, checkpoints]);
                throw new Error("response lost");
            }),
        } as unknown as Pick<ArkProvider, "submitTx">;
        const first = createRecoveryRunner({
            advances: firstRepo,
            ark: ambiguous,
            indexer: noIndexer,
            identity: taxi,
            config: config(),
            workerId: randomUUID(),
            now: () => NOW + 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        await expect(first.recover(row)).rejects.toThrow();
        const prepared = firstRepo.get(row.id)!;
        expect(prepared).toMatchObject({
            state: "recovering",
            recoveryPhase: "prepared",
            failureCode: "recovery_submission_ambiguous",
        });
        expect(prepared.recoveryTxid).toBeUndefined();
        firstDb.close();

        const secondDb = open(path);
        const secondRepo = new AdvanceRepository(secondDb);
        const response = signingOperator();
        const second = createRecoveryRunner({
            advances: secondRepo,
            ark: response,
            indexer: noIndexer,
            identity: taxi,
            config: config(),
            workerId: randomUUID(),
            now: () => NOW + 102,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });
        const submitted = await second.recover(secondRepo.get(row.id)!);

        const [arkTx, checkpoints] = response.submitTx.mock.calls[0]!;
        expect([unsigned(arkTx), checkpoints.map(unsigned)]).toEqual([
            unsigned(calls[0]![0]),
            calls[0]![1].map(unsigned),
        ]);
        expect(submitted).toMatchObject({
            txid: prepared.recoveryExpectedTxid,
            alreadyKnown: false,
        });
        const persisted = secondRepo.get(row.id)!;
        expect(persisted).toMatchObject({
            state: "recovering",
            recoveryPhase: "submitted",
            recoveryTxid: prepared.recoveryExpectedTxid,
            recoverySubmittedAt: NOW + 102,
        });
        expect(persisted.recoveryNextAttemptAt).toBeUndefined();
        expect(() =>
            assertRecoveryStartupInvariants(
                [{ ...persisted, recoveryTxid: "00".repeat(32) }],
                config(),
            ),
        ).toThrow(/recovery-height.*submitted recovery facts/);
        secondDb.close();
    });

    it("allows one arkd effect across concurrent database connections", async () => {
        const path = dbFile();
        const dbA = open(path);
        const dbB = open(path);
        const repoA = new AdvanceRepository(dbA);
        const repoB = new AdvanceRepository(dbB);
        const row = sourceAdvance();
        repoA.insert(row);
        let release!: () => void;
        const wait = new Promise<void>((resolve) => (release = resolve));
        const ark = signingOperator(wait);
        const make = (advances: AdvanceRepository, workerId: string) =>
            createRecoveryRunner({
                advances,
                ark,
                indexer: noIndexer,
                identity: taxi,
                config: config(),
                workerId,
                now: () => 100,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });

        const first = make(repoA, "worker-a").recover(row);
        await vi.waitFor(() => expect(ark.submitTx).toHaveBeenCalledTimes(1));
        const second = await make(repoB, "worker-b").recover(repoB.get(row.id)!);
        expect(second).toBeUndefined();
        release();
        await first;
        expect(ark.submitTx).toHaveBeenCalledTimes(1);
        dbA.close();
        dbB.close();
    });

    it("heartbeats an in-flight arkd effect so an expired initial lease is not stolen", async () => {
        vi.useFakeTimers();
        try {
            const path = dbFile();
            const dbA = open(path);
            const dbB = open(path);
            const repoA = new AdvanceRepository(dbA);
            const repoB = new AdvanceRepository(dbB);
            const row = sourceAdvance();
            repoA.insert(row);
            let now = 100;
            let release!: () => void;
            const wait = new Promise<void>((resolve) => (release = resolve));
            const ark = signingOperator(wait);
            const make = (advances: AdvanceRepository, workerId: string) =>
                createRecoveryRunner({
                    advances,
                    ark,
                    indexer: noIndexer,
                    identity: taxi,
                    config: config(),
                    workerId,
                    now: () => now,
                    leaseSeconds: 1,
                    backoffSeconds: 1,
                });

            const first = make(repoA, "worker-a").recover(row);
            await vi.waitFor(() => expect(ark.submitTx).toHaveBeenCalledTimes(1));
            for (const current of [100.5, 101, 101.5]) {
                now = current;
                await vi.advanceTimersByTimeAsync(400);
            }
            now = 101.6;

            expect(await make(repoB, "worker-b").recover(repoB.get(row.id)!)).toBeUndefined();
            expect(ark.submitTx).toHaveBeenCalledTimes(1);
            release();
            await first;
        } finally {
            vi.useRealTimers();
        }
    });

    it("quarantines a signer that changes the graph, before any network effect", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance();
        advances.insert(row);
        database
            .prepare(
                `INSERT INTO operator_input_reservations
                 (outpoint_txid, outpoint_vout, advance_id, batch_expiry_kind,
                  batch_expiry_value, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run("aa".repeat(32), 0, row.id, null, null, 1);
        const ark = signingOperator();
        const runner = createRecoveryRunner({
            advances,
            ark,
            indexer: noIndexer,
            identity: {
                sign: (tx: Transaction, indexes?: number[]) => {
                    tx.updateInput(0, { sequence: 0xfffffffd });
                    return taxi.sign(tx, indexes);
                },
            },
            config: config(),
            workerId: "worker",
            now: () => 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        await expect(runner.recover(row)).rejects.toThrow(/changed the prepared recovery graph/);
        expect(ark.submitTx).not.toHaveBeenCalled();
        expect(advances.get(row.id)).toMatchObject({
            state: "recovering",
            recoveryPhase: "failed",
            failureCode: "recovery_artifact_invalid",
        });
        expect(new PolicyRepository(database).get().paused).toBe(true);
        expect(
            database
                .prepare(
                    "SELECT count(*) AS total FROM operator_input_reservations WHERE advance_id = ?",
                )
                .get(row.id),
        ).toEqual({ total: 1n });
    });

    it("leaves a swept row recovering and submitted, written by the runner alone", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance();
        advances.insert(row);
        const runner = createRecoveryRunner({
            advances,
            ark: signingOperator(),
            indexer: noIndexer,
            identity: taxi,
            config: config(),
            workerId: "worker",
            now: () => NOW + 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });
        const read = new Set<string>();
        let recovered: Promise<unknown> | undefined;
        const sweeper = createSweeper({
            advances: new Proxy(advances, {
                get: (target, key) => {
                    read.add(String(key));
                    const value = Reflect.get(target, key);
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
            recovery: { recover: (advance) => (recovered = runner.recover(advance)) },
            now: () => NOW + 100,
            config: config(),
        });

        await sweeper.tick(null, row.locktime);
        await recovered;

        expect(advances.get(row.id)).toMatchObject({
            state: "recovering",
            recoveryPhase: "submitted",
            recoveryTxid: buildRecoveryIntent(row, config()).expectedTxid,
            recoverySubmittedAt: NOW + 100,
        });
        expect([...read].sort()).toEqual(["byState", "get"]);
    });

    it("reclaims a renewed covenant at its successor, fetched once across a retry", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance();
        advances.insert(row);
        const { renewed, psbt } = renewedCoin(row);
        expect(advances.recordCovenantRenewed(row.id, renewed.outpoint, NOW + 1)).toBe(true);
        const indexer = { ...noIndexer, getVirtualTxs: vi.fn(async () => ({ txs: [psbt] })) };
        let now = NOW + 100;
        const runner = (ark: Pick<ArkProvider, "submitTx">) =>
            createRecoveryRunner({
                advances,
                ark,
                indexer,
                identity: taxi,
                config: config(),
                workerId: randomUUID(),
                now: () => now,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });
        const lost = {
            submitTx: vi.fn(async () => {
                throw new Error("response lost");
            }),
        } as unknown as Pick<ArkProvider, "submitTx">;

        await expect(runner(lost).recover(advances.get(row.id)!)).rejects.toThrow();
        const prepared = advances.get(row.id)!;
        expect(prepared).toMatchObject({ state: "recovering", recoveryPhase: "prepared" });
        expect(startupError(prepared)).toBeUndefined();
        now = NOW + 102;
        const ark = signingOperator();
        const submitted = await runner(ark).recover(prepared);

        expect(indexer.getVirtualTxs).toHaveBeenCalledOnce();
        expect(indexer.getVirtualTxs).toHaveBeenCalledWith([renewed.outpoint.txid]);
        const [, checkpoints] = ark.submitTx.mock.calls[0]!;
        const input = Transaction.fromPSBT(base64.decode(checkpoints[0]!)).getInput(0);
        expect([hex.encode(input.txid!), input.index]).toEqual([renewed.outpoint.txid, 1]);
        const persisted = advances.get(row.id)!;
        expect(persisted).toMatchObject({
            state: "recovering",
            recoveryPhase: "submitted",
            recoveryTxid: submitted!.txid,
        });
        expect(startupError(persisted)).toBeUndefined();
    });

    it.each([
        [
            "an indexer outage",
            async (): Promise<{ txs: string[] }> => {
                throw new Error("indexer down");
            },
            /indexer down/,
        ],
        ["a successor it does not serve", async () => ({ txs: [] }), /previous transaction/],
    ])("leaves a renewed covenant locked through %s", async (_name, getVirtualTxs, message) => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const row = sourceAdvance();
        advances.insert(row);
        const { renewed } = renewedCoin(row);
        advances.recordCovenantRenewed(row.id, renewed.outpoint, NOW + 1);
        const policy = new PolicyRepository(database);
        policy.update({ paused: false }, "setup");
        const ark = signingOperator();
        const runner = createRecoveryRunner({
            advances,
            ark,
            indexer: { ...noIndexer, getVirtualTxs },
            identity: taxi,
            config: config(),
            workerId: "worker",
            now: () => NOW + 100,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        await expect(runner.recover(advances.get(row.id)!)).rejects.toThrow(message);
        expect(ark.submitTx).not.toHaveBeenCalled();
        expect(advances.get(row.id)).toMatchObject({ state: "locked", outpoint: renewed.outpoint });
        expect(advances.get(row.id)!.failureCode).toBeUndefined();
        expect(policy.get().paused).toBe(false);
    });

    it("alarms a renewed covenant whose source the indexer never serves, up to its deadline", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const policy = new PolicyRepository(database);
        policy.update({ paused: false }, "setup");
        const row = sourceAdvance();
        advances.insert(row);
        advances.recordCovenantRenewed(row.id, renewedCoin(row).renewed.outpoint, NOW + 1);
        const indexer = { ...noIndexer, getVirtualTxs: vi.fn(noIndexer.getVirtualTxs) };
        let expiry = 0n;
        const sweeper = createSweeper({
            advances,
            recovery: createRecoveryRunner({
                advances,
                ark: signingOperator(),
                indexer,
                identity: taxi,
                config: config(),
                workerId: "worker",
                now: () => NOW + 100,
                leaseSeconds: 30,
                backoffSeconds: 1,
            }),
            now: () => NOW + 100,
            config: config(),
            policy,
            observed: () => ({ swept: false, expiry: { kind: "time", value: expiry } }),
        });

        let release = () => {};
        for (const [headroom, severity, code, paused, pending] of [
            [86_400n, "eligible", "recovery_source_unavailable", false, false],
            [86_400n, "eligible", "recovery_source_unavailable", false, true],
            [43_200n, "warning", "recovery_source_unavailable", false, false],
            [7_200n, "critical", "covenant_renewal_stopped", true, false],
        ] as const) {
            if (pending)
                indexer.getVirtualTxs.mockImplementationOnce(
                    () =>
                        new Promise<{ txs: string[] }>(
                            (resolve) => (release = () => resolve({ txs: [] })),
                        ),
                );
            expiry = row.locktime + headroom;
            await sweeper.tick(null, row.locktime);
            expect(sweeper.status().blockers).toEqual([
                expect.objectContaining({ advanceId: row.id, severity, code }),
            ]);
            expect(policy.get().paused).toBe(paused);
            release();
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(indexer.getVirtualTxs).toHaveBeenCalledTimes(4);
        expect(sweeper.status().lastRecoveryError).toMatchObject({
            advanceId: row.id,
            code: "recovery_source_unavailable",
        });
        expect(advances.get(row.id)).toMatchObject({ state: "locked" });
        expect(advances.get(row.id)!.failureCode).toBeUndefined();
    });

    it("clears the source alarm on the sweep after the indexer serves the renewed coin's source", async () => {
        const database = open(":memory:");
        const advances = new AdvanceRepository(database);
        const policy = new PolicyRepository(database);
        policy.update({ paused: false }, "setup");
        const row = sourceAdvance();
        advances.insert(row);
        const { renewed, psbt } = renewedCoin(row);
        advances.recordCovenantRenewed(row.id, renewed.outpoint, NOW + 1);
        const indexer = { ...noIndexer, getVirtualTxs: vi.fn(noIndexer.getVirtualTxs) };
        const sweeper = createSweeper({
            advances,
            recovery: createRecoveryRunner({
                advances,
                ark: signingOperator(),
                indexer,
                identity: taxi,
                config: config(),
                workerId: "worker",
                now: () => NOW + 100,
                leaseSeconds: 30,
                backoffSeconds: 1,
            }),
            now: () => NOW + 100,
            config: config(),
            policy,
            observed: () => ({
                swept: false,
                expiry: { kind: "time", value: row.locktime + 86_400n },
            }),
        });

        await sweeper.tick(null, row.locktime);
        expect(sweeper.status().blockers).toEqual([
            expect.objectContaining({ advanceId: row.id, code: "recovery_source_unavailable" }),
        ]);

        indexer.getVirtualTxs.mockImplementation(async () => ({ txs: [psbt] }));
        await sweeper.tick(null, row.locktime);
        expect(advances.get(row.id)).toMatchObject({
            state: "recovering",
            recoveryPhase: "submitted",
        });
        // A tick reports the blockers it found before sweeping, so the reclaim it just submitted shows next tick.
        await sweeper.tick(null, row.locktime);
        expect(sweeper.status().blockers).toEqual([]);
        expect(indexer.getVirtualTxs).toHaveBeenCalledTimes(2);
        expect(policy.get().paused).toBe(false);
    });
});

const bytesToNumber = (bytes: Uint8Array): bigint => BigInt(`0x${hex.encode(bytes)}`);
const numberToBytes = (value: bigint): Uint8Array =>
    hex.decode(value.toString(16).padStart(64, "0"));
const operatorIdentity = (script: Uint8Array): SingleKey => {
    const curve = secp256k1.Point.CURVE();
    const original = bytesToNumber(new Uint8Array(32).fill(4));
    const point = secp256k1.Point.BASE.multiply(original);
    const normalized = (point.y & 1n) === 0n ? original : curve.n - original;
    return SingleKey.fromPrivateKey(
        numberToBytes((normalized + bytesToNumber(arkade.arkadeScriptHash(script))) % curve.n),
    );
};

function signingOperator(wait?: Promise<void>) {
    return {
        submitTx: vi.fn(async (arkTx: string, checkpoints: string[]) => {
            await wait;
            const unsignedArk = Transaction.fromPSBT(base64.decode(arkTx));
            const script = Extension.fromTx(unsignedArk).getEmulatorPacket()!.entries[0]!.script;
            const signedArk = await operatorIdentity(script).sign(unsignedArk, [0]);
            const signedCheckpoints = await Promise.all(
                checkpoints.map(async (encoded) => {
                    const checkpoint = await operatorIdentity(script).sign(
                        Transaction.fromPSBT(base64.decode(encoded)),
                        [0],
                    );
                    return base64.encode(checkpoint.toPSBT());
                }),
            );
            return {
                arkTxid: unsignedArk.id,
                finalArkTx: base64.encode(signedArk.toPSBT()),
                signedCheckpointTxs: signedCheckpoints,
            };
        }),
    } as unknown as Pick<ArkProvider, "submitTx"> & {
        submitTx: ReturnType<typeof vi.fn<ArkProvider["submitTx"]>>;
    };
}
