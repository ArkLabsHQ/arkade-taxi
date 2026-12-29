import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import {
    SingleKey,
    Transaction,
    asset,
    getArkPsbtFields,
    OperatorKeyTweak,
    verifyTapscriptSignatures,
    type ArkProvider,
    type GetVtxosOptions,
    type Identity,
    type Outpoint,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import type { Advance } from "@arkade-taxi/core";
import { DustCovenantScript } from "@arkade-taxi/covenant";
import { AdvanceRepository, PolicyRepository, ReservationRepository } from "@arkade-taxi/db";
import { openTestStore } from "@arkade-taxi/db/testing";
import { buildLockupEnvelope } from "../../src/arkade/lockupBuilder";
import {
    createLockupSubmitter,
    createSubmissionResumer,
    productionLockupSubmitter,
    validateLockupSubmission,
    validatePersistedLockupGraph,
    type ObservedSubmission,
    type ValidatedLockupSubmission,
} from "../../src/arkade/submit";
import { decodeLockupEnvelope, encodeLockupEnvelope } from "../../src/arkade/psbt";
import { createLockupReconciler } from "../../src/reconciler";
import {
    config,
    NOW,
    operatorKey,
    policy as basePolicy,
    receiverKey,
    senderKey,
    serverKey,
} from "../fixtures";
import { buildRequest, operatorTree, receiverPays, unroll } from "./lockupFixtures";

// Let Vitest receive task updates between CPU-bound submission cases.
afterEach(() => yieldToEventLoop());

const openDatabase = (path: string) => openTestStore(path).db;

const senderIdentity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(2));
const operatorIdentity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(3));
const serverIdentity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(4));

const unsigned = () => buildLockupEnvelope(buildRequest(), config(), unroll);

const signedEnvelope = async (encoded = unsigned()): Promise<string> => {
    const envelope = decodeLockupEnvelope(encoded);
    const arkTx = await senderIdentity.sign(
        Transaction.fromPSBT(base64.decode(envelope.arkTx)),
        envelope.senderInputIndexes,
    );
    const checkpoints = await Promise.all(
        envelope.checkpoints.map(async (encoded, index) =>
            envelope.senderInputIndexes.includes(index)
                ? base64.encode(
                      (
                          await senderIdentity.sign(
                              Transaction.fromPSBT(base64.decode(encoded)),
                              [0],
                          )
                      ).toPSBT(),
                  )
                : encoded,
        ),
    );
    return encodeLockupEnvelope({ ...envelope, arkTx: base64.encode(arkTx.toPSBT()), checkpoints });
};

const advance = (): Advance => {
    const request = buildRequest();
    const encoded = unsigned();
    return {
        id: request.advanceId,
        state: "quoted",
        receiverKey,
        senderKey,
        operatorKey,
        operatorSignerKey: config().operatorSignerKey,
        exitDelay: config().exitDelay,
        dust: request.params.dust,
        topup: request.params.topup,
        locktime: request.params.locktime,
        claimMode: request.params.claimMode,
        covenantAddress: request.covenantAddress,
        fare: request.fare,
        recoveryLocktime: { kind: "time", value: request.params.locktime },
        operatorInputs: request.funding.inputs.map(({ txid, vout }) => ({ txid, vout })),
        unsignedLockupTx: encoded,
        unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
        createdAt: NOW,
        updatedAt: NOW,
        expiresAt: NOW + 60,
    };
};

const provider = () => {
    const submitTx = vi.fn<ArkProvider["submitTx"]>(async (ark, checkpoints) => {
        const tx = Transaction.fromPSBT(base64.decode(ark));
        const finalArkTx = await serverIdentity.sign(
            tx,
            Array.from({ length: tx.inputsLength }, (_, index) => index),
        );
        const signedCheckpointTxs = await Promise.all(
            checkpoints.map(async (encoded) =>
                base64.encode(
                    (
                        await serverIdentity.sign(Transaction.fromPSBT(base64.decode(encoded)), [0])
                    ).toPSBT(),
                ),
            ),
        );
        return {
            arkTxid: tx.id,
            finalArkTx: base64.encode(finalArkTx.toPSBT()),
            signedCheckpointTxs,
        };
    });
    return { submitTx };
};

/** A fake indexer answering only for the outpoints it was told about. */
const ledger = () => {
    const coins = new Map<string, VirtualCoin>();
    const getVtxos = vi.fn(async (opts?: GetVtxosOptions) => ({
        vtxos: (opts?.outpoints ?? [])
            .map((o) => coins.get(`${o.txid}:${o.vout}`))
            .filter((coin): coin is VirtualCoin => coin !== undefined),
    }));
    return {
        indexer: { getVtxos },
        getVtxos,
        put(o: Outpoint, facts: Partial<VirtualCoin> = {}) {
            coins.set(`${o.txid}:${o.vout}`, {
                txid: o.txid,
                vout: o.vout,
                isUnrolled: false,
                ...facts,
            } as VirtualCoin);
        },
    };
};

const graphInputs = (validated: { unsignedCheckpoints: Transaction[] }): Outpoint[] =>
    validated.unsignedCheckpoints.map((checkpoint) => {
        const input = checkpoint.getInput(0);
        return { txid: hex.encode(input.txid!), vout: input.index! };
    });

describe("persisted-fact submission validation", () => {
    it("reconstructs receiver-owned asset recovery terms", async () => {
        const request = buildRequest();
        const sdkAsset = asset.AssetId.create("12".repeat(32), 7);
        const assetId = {
            txid: Uint8Array.from(sdkAsset.txid).reverse(),
            groupIndex: sdkAsset.groupIndex,
        };
        request.params.assetId = assetId;
        request.params.recoveryRecipient = "receiver";
        request.assetUnits = 5n;
        request.senderInputs[0]!.assetPacket = asset.Packet.create([
            asset.AssetGroup.create(
                sdkAsset,
                null,
                [],
                [asset.AssetOutput.create(request.senderInputs[0]!.vout, 5n)],
                [],
            ),
        ]).serialize();
        request.covenantAddress = new DustCovenantScript({
            params: request.params,
            serverKey: config().serverPubkey,
            vtxoMinAmount: config().vtxoMinAmount,
        })
            .address(config().addressHrp, config().serverPubkey)
            .encode();
        const encoded = buildLockupEnvelope(request, config(), unroll);
        const persisted = {
            ...advance(),
            assetId,
            assetUnits: 5n,
            recoveryRecipient: "receiver" as const,
            covenantAddress: request.covenantAddress,
            unsignedLockupTx: encoded,
            unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
        };
        const signed = await signedEnvelope(encoded);
        expect(() => validateLockupSubmission(persisted, signed, config())).not.toThrow();
    });

    it("keeps a sender contract coin's revealed hashes from quote through submission", async () => {
        const tweaks = [new Uint8Array(32).fill(7)];
        const request = buildRequest();
        request.senderInputs[0]!.operatorKeyTweaks = tweaks;
        const encoded = buildLockupEnvelope(request, config(), unroll);
        const persisted: Advance = {
            ...advance(),
            unsignedLockupTx: encoded,
            unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
        };
        expect(() => validatePersistedLockupGraph(persisted, config())).not.toThrow();
        const validated = validateLockupSubmission(
            persisted,
            await signedEnvelope(encoded),
            config(),
        );
        expect(getArkPsbtFields(validated.arkTx, 0, OperatorKeyTweak)).toEqual([tweaks]);
        expect(getArkPsbtFields(validated.checkpoints[0]!, 0, OperatorKeyTweak)).toEqual([]);
    });

    it.each([
        ["sender-paid", undefined],
        ["sats-fare", { currency: "sats", units: 7n }],
        ["asset-fare", { currency: "asset", units: 9n }],
    ] as const)("rebuilds the quoted covenant for a %s advance", async (_, receiverFare) => {
        const request = buildRequest();
        const sdkAsset = asset.AssetId.create("12".repeat(32), 7);
        request.params.assetId = {
            txid: Uint8Array.from(sdkAsset.txid).reverse(),
            groupIndex: sdkAsset.groupIndex,
        };
        request.params.recoveryRecipient = "receiver";
        if (receiverFare) receiverPays(request, receiverFare);
        request.assetUnits = 5n;
        request.senderInputs[0]!.assetPacket = asset.Packet.create([
            asset.AssetGroup.create(
                sdkAsset,
                null,
                [],
                [asset.AssetOutput.create(request.senderInputs[0]!.vout, 5n)],
                [],
            ),
        ]).serialize();
        const quoted = new DustCovenantScript({
            params: request.params,
            serverKey: config().serverPubkey,
            vtxoMinAmount: config().vtxoMinAmount,
        });
        request.covenantAddress = quoted.address(config().addressHrp, serverKey).encode();
        const encoded = buildLockupEnvelope(request, config(), unroll);
        const persisted: Advance = {
            ...advance(),
            ...request.params,
            assetUnits: 5n,
            covenantAddress: request.covenantAddress,
            unsignedLockupTx: encoded,
            unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
        };

        expect(() => validatePersistedLockupGraph(persisted, config())).not.toThrow();
        const signed = await signedEnvelope(encoded);
        expect(() => validateLockupSubmission(persisted, signed, config())).not.toThrow();
    });

    it("round-trips canonical payout facts while signing only with the separate operator identity", async () => {
        const cfg = config({ operatorKey: operatorTree.tweakedPublicKey });
        const request = buildRequest();
        request.params.operatorKey = cfg.operatorKey;
        request.funding.totalValue = request.params.topup + request.fare.units;
        request.funding.inputs[0]!.value = Number(request.funding.totalValue);
        request.covenantAddress = new DustCovenantScript({
            params: request.params,
            serverKey: cfg.serverPubkey,
            vtxoMinAmount: cfg.vtxoMinAmount,
        })
            .address(cfg.addressHrp, cfg.serverPubkey)
            .encode();
        const encoded = buildLockupEnvelope(request, cfg, unroll);
        const row = {
            ...advance(),
            operatorKey: cfg.operatorKey,
            covenantAddress: request.covenantAddress,
            unsignedLockupTx: encoded,
            unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
        };
        const db = openDatabase(":memory:");
        try {
            const advances = new AdvanceRepository(db);
            advances.insert(row);
            const persisted = advances.get(row.id)!;
            expect(persisted.operatorKey).toEqual(cfg.operatorKey);
            const validated = validateLockupSubmission(
                persisted,
                await signedEnvelope(encoded),
                cfg,
            );
            expect(validated.operatorSignerKey).toEqual(await operatorIdentity.xOnlyPublicKey());
            expect(validated.operatorSignerKey).not.toEqual(persisted.operatorKey);
            const external = provider();
            const submitter = productionLockupSubmitter(
                cfg,
                operatorIdentity,
                external,
                ledger().indexer,
            );
            const prepared = await submitter.prepare(validated);
            const signed = Transaction.fromPSBT(base64.decode(prepared.arkTx));
            expect(signed.getInput(1).tapScriptSig!.map(([key]) => hex.encode(key.pubKey))).toEqual(
                [hex.encode(cfg.operatorSignerKey)],
            );
            await submitter.submitPrepared(validated, prepared);
            expect(external.submitTx).toHaveBeenCalledTimes(1);
        } finally {
            db.close();
        }
    });
    it("digests exactly the canonical bytes returned for persistence", async () => {
        const signed = await signedEnvelope();
        const value = JSON.parse(new TextDecoder().decode(base64.decode(signed)));
        const pretty = base64.encode(
            new TextEncoder().encode(` \r\n${JSON.stringify(value, null, 4)}\n`),
        );

        const validated = validateLockupSubmission(advance(), pretty, config());
        expect(validated.encoded).not.toBe(pretty);
        expect(validated.digest).toBe(
            createHash("sha256").update(base64.decode(validated.encoded)).digest("hex"),
        );
    });

    it("rejects duplicate envelope keys even when the final JSON value is unchanged", async () => {
        const signed = await signedEnvelope();
        const json = new TextDecoder().decode(base64.decode(signed));
        const duplicate = base64.encode(
            new TextEncoder().encode(json.replace("{", `{"unsignedTxId":"${"00".repeat(32)}",`)),
        );

        expect(() => validateLockupSubmission(advance(), duplicate, config())).toThrow(
            /duplicate/i,
        );
    });

    it("normalizes a valid unpadded outer base64 envelope with transport whitespace", async () => {
        const signed = await signedEnvelope();
        const variant = `\r\n${signed.replace(/=+$/, "")} \n`;

        const validated = validateLockupSubmission(advance(), variant, config());
        expect(validated.encoded).toBe(encodeLockupEnvelope(decodeLockupEnvelope(signed)));
    });

    it("accepts the exact persisted earliest expiry when the sender expires first", async () => {
        const request = buildRequest();
        const earliest = request.funding.batchExpiry.value;
        request.senderInputs[0]!.expiry.value = earliest;
        request.funding.inputs[0]!.expiresAt = new Date(Number(earliest + 10_000n) * 1000);
        request.funding.batchExpiry.value = earliest + 10_000n;
        const encoded = buildLockupEnvelope(request, config(), unroll);
        const persisted = advance();
        persisted.unsignedLockupTx = encoded;
        persisted.unsignedLockupId = decodeLockupEnvelope(encoded).unsignedTxId;
        const signed = await signedEnvelope(encoded);

        expect(() => validateLockupSubmission(persisted, signed, config())).not.toThrow();
    });

    it.each(["kept", "stripped"])(
        "rebuilds a sender-paid graph from the %s envelope",
        async (discriminator) => {
            const request = buildRequest();
            request.params.topup = 330n;
            request.senderSats = 700n;
            request.senderInputs[0]!.value = 700n;
            request.satsFarePayer = "sender";
            request.covenantAddress = new DustCovenantScript({
                params: request.params,
                serverKey: config().serverPubkey,
                vtxoMinAmount: config().vtxoMinAmount,
            })
                .address(config().addressHrp, config().serverPubkey)
                .encode();
            const encoded = buildLockupEnvelope(request, config(), unroll);
            const persisted = {
                ...advance(),
                topup: 330n,
                covenantAddress: request.covenantAddress,
                unsignedLockupTx: encoded,
                unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
            };
            if (discriminator === "stripped") {
                const wire = decodeLockupEnvelope(encoded);
                delete wire.satsFarePayer;
                persisted.unsignedLockupTx = encodeLockupEnvelope(wire);
            }
            const signed = await signedEnvelope(encoded);
            const validate = () => validateLockupSubmission(persisted, signed, config());
            if (discriminator === "stripped")
                expect(validate).toThrow("a positive sats fare requires a sender sats fare payer");
            else expect(validate).not.toThrow();
        },
    );

    it("rejects when the persisted fare no longer matches the original unsigned graph", async () => {
        const request = buildRequest();
        request.senderSats = request.senderInputs[0]!.value = 1_000n;
        const unsigned = buildLockupEnvelope(request, config(), unroll);
        const persisted = {
            ...advance(),
            unsignedLockupTx: unsigned,
            unsignedLockupId: decodeLockupEnvelope(unsigned).unsignedTxId,
        };
        const encoded = await signedEnvelope(unsigned);
        expect(() => validateLockupSubmission(persisted, encoded, config())).not.toThrow();
        persisted.fare = { currency: "sats", units: persisted.fare.units + 1n };
        expect(() => validateLockupSubmission(persisted, encoded, config())).toThrow(
            /fare|persisted|graph/,
        );
    });

    it("rejects a missing sender signature before returning a submission digest", () => {
        expect(() => validateLockupSubmission(advance(), unsigned(), config())).toThrow(
            /sender signature/,
        );
    });

    it("rejects a changed checkpoint signature owner", async () => {
        const encoded = await signedEnvelope();
        const envelope = decodeLockupEnvelope(encoded);
        envelope.checkpoints[1] = base64.encode(
            (
                await operatorIdentity.sign(
                    Transaction.fromPSBT(base64.decode(envelope.checkpoints[1])),
                    [0],
                )
            ).toPSBT(),
        );
        expect(() =>
            validateLockupSubmission(advance(), encodeLockupEnvelope(envelope), config()),
        ).toThrow(/operator checkpoint/);
    });
});

describe("public provider submission", () => {
    const oneShot = (
        external: ReturnType<typeof provider>,
        indexer: ReturnType<typeof ledger>["indexer"],
        identity: Identity = operatorIdentity,
    ) => createLockupSubmitter({ identity, provider: { submitTx: external.submitTx }, indexer });

    it("hands arkd the sender's revealed Arkade Script hashes", async () => {
        const tweaks = [new Uint8Array(32).fill(7)];
        const request = buildRequest();
        request.senderInputs[0]!.operatorKeyTweaks = tweaks;
        const encoded = buildLockupEnvelope(request, config(), unroll);
        const persisted: Advance = {
            ...advance(),
            unsignedLockupTx: encoded,
            unsignedLockupId: decodeLockupEnvelope(encoded).unsignedTxId,
        };
        const external = provider();
        const submitter = oneShot(external, ledger().indexer);
        const validated = validateLockupSubmission(
            persisted,
            await signedEnvelope(encoded),
            config(),
        );
        const prepared = await submitter.prepare(validated);
        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "finalized",
        });
        const [arkTx] = external.submitTx.mock.calls[0]!;
        const submittedTx = Transaction.fromPSBT(base64.decode(arkTx));
        expect(getArkPsbtFields(submittedTx, 0, OperatorKeyTweak)).toEqual([tweaks]);
        expect(getArkPsbtFields(submittedTx, 1, OperatorKeyTweak)).toEqual([]);
    });

    it("submits the prepared owner checkpoints", async () => {
        const external = provider();
        const led = ledger();
        const submitter = oneShot(external, led.indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);

        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "finalized",
        });
        expect(external.submitTx).toHaveBeenCalledTimes(1);
        const [arkTx, checkpoints] = external.submitTx.mock.calls[0]!;
        expect(arkTx).toBe(prepared.arkTx);
        expect(checkpoints).toEqual(prepared.ownerCheckpoints);
        checkpoints.forEach((encoded, index) => {
            const checkpoint = Transaction.fromPSBT(base64.decode(encoded));
            const owner = validated.senderInputIndexes.includes(index) ? senderKey : operatorKey;
            expect(checkpoint.getInput(0).tapScriptSig).toHaveLength(1);
            verifyTapscriptSignatures(checkpoint, 0, [hex.encode(owner)], [], [0]);
        });
        expect(led.getVtxos).not.toHaveBeenCalled();
    });

    it("signs only independently derived operator ownership and submits once", async () => {
        const external = provider();
        const sign = vi.fn(operatorIdentity.sign.bind(operatorIdentity));
        const identity = Object.assign(Object.create(operatorIdentity), { sign }) as Identity;
        const submitter = oneShot(external, ledger().indexer, identity);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());

        const result = await submitter.submit(validated);

        expect(sign.mock.calls[0]?.[1]).toEqual(validated.operatorInputIndexes);
        expect(sign.mock.calls.slice(1).map((call) => call[1])).toEqual([[0]]);
        expect(external.submitTx).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ arkTxid: validated.outpoint.txid, outpoint: validated.outpoint });
    });

    it("finalizes a lost reply whose output is indexed without resubmitting", async () => {
        const external = provider();
        const led = ledger();
        external.submitTx.mockRejectedValue(new Error("socket hang up"));
        const submitter = oneShot(external, led.indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);
        led.put(validated.outpoint);

        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "finalized",
        });
        expect(external.submitTx).toHaveBeenCalledTimes(1);
    });

    it("reads unspent inputs as absent and resubmits the identical payload", async () => {
        const external = provider();
        const led = ledger();
        external.submitTx.mockRejectedValue(new Error("timeout"));
        const submitter = oneShot(external, led.indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);
        for (const input of graphInputs(validated)) led.put(input);

        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "absent",
        });
        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "absent",
        });
        expect(external.submitTx.mock.calls[0]).toEqual(external.submitTx.mock.calls[1]);
    });

    it("reads inputs spent by the expected txid as pending", async () => {
        const external = provider();
        const led = ledger();
        external.submitTx.mockRejectedValue(new Error("timeout"));
        const submitter = oneShot(external, led.indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);
        for (const input of graphInputs(validated))
            led.put(input, { isSpent: true, arkTxId: validated.outpoint.txid });

        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "pending",
        });
    });

    it("reads an input spent by another txid as a conflict", async () => {
        const external = provider();
        const led = ledger();
        external.submitTx.mockRejectedValue(new Error("VTXO_ALREADY_SPENT"));
        const submitter = oneShot(external, led.indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);
        const inputs = graphInputs(validated);
        led.put(inputs[0]!, { isSpent: true, arkTxId: validated.outpoint.txid });
        led.put(inputs[1]!, { isSpent: true, arkTxId: "ff".repeat(32) });

        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "conflict",
        });
        await expect(submitter.submit(validated)).rejects.toMatchObject({
            outcome: "conflict",
            permanentCode: undefined,
        });
    });

    it("treats a reply naming another txid as an observation, not a response failure", async () => {
        const external = provider();
        const led = ledger();
        external.submitTx.mockResolvedValue({
            arkTxid: "ff".repeat(32),
            finalArkTx: "bad",
            signedCheckpointTxs: [],
        });
        const submitter = oneShot(external, led.indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);
        for (const input of graphInputs(validated)) led.put(input);

        await expect(submitter.submitPrepared(validated, prepared)).resolves.toMatchObject({
            outcome: "absent",
        });
    });

    it("turns a failing observation into an ambiguous attempt with no permanent code", async () => {
        const external = provider();
        external.submitTx.mockRejectedValue(new Error("timeout"));
        const submitter = oneShot(external, ledger().indexer);
        const validated = validateLockupSubmission(advance(), await signedEnvelope(), config());
        const prepared = await submitter.prepare(validated);

        await expect(submitter.submitPrepared(validated, prepared)).rejects.toMatchObject({
            stage: "submit",
            permanentCode: undefined,
        });
    });
});

const claimedAdvance = async (transportEnvelope?: string): Promise<Advance> => {
    const persisted = advance();
    const signed = transportEnvelope ?? (await signedEnvelope());
    const validated = validateLockupSubmission(persisted, signed, config());
    return {
        ...persisted,
        state: "locking",
        submissionKey: `lockup:${persisted.id}:${persisted.unsignedLockupId}`,
        signedEnvelopeDigest: validated.digest,
        signedLockupEnvelope: validated.encoded,
        submissionPhase: "claimed",
        submittedAt: NOW,
    };
};

describe("durable submission resumption", () => {
    it("sanitizes provider credentials before persisting an ambiguous failure", async () => {
        const external = provider();
        external.submitTx.mockRejectedValue(new Error("Authorization: Bearer ghp_PRIVATE_TOKEN"));
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        const claimed = await claimedAdvance();
        advances.insert(claimed);
        const resumer = createSubmissionResumer({
            advances,
            submitter: productionLockupSubmitter(
                config(),
                operatorIdentity,
                external,
                ledger().indexer,
            ),
            workerId: "sanitizer-worker",
            now: () => NOW + 1,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        await resumer.resume(claimed.id);

        expect(advances.get(claimed.id)?.failureDetail).toBe(
            "lockup submit outcome requires reconciliation",
        );
        db.close();
    });

    it.each(["local Uint8Array", "cross-realm Uint8Array", "Buffer"] as const)(
        "accepts signer PSBT bytes from a %s through the durable resumer",
        async (source) => {
            const external = provider();
            const sign = vi.fn<Identity["sign"]>(async (tx, inputIndexes) => {
                const signed = await operatorIdentity.sign(tx, inputIndexes);
                const bytes = signed.toPSBT();
                const result =
                    source === "cross-realm Uint8Array"
                        ? runInNewContext(
                              "const data = Uint8Array.from(bytes); const backing = new Uint8Array(data.length + 7); backing.set(data, 3); backing.subarray(3, 3 + data.length)",
                              { bytes: [...bytes] },
                          )
                        : source === "Buffer"
                          ? Buffer.from(bytes)
                          : (() => {
                                const backing = new Uint8Array(bytes.length + 7);
                                backing.set(bytes, 3);
                                return backing.subarray(3, 3 + bytes.length);
                            })();
                return { toPSBT: () => result } as Transaction;
            });
            const identity = Object.assign(Object.create(operatorIdentity), { sign }) as Identity;
            const db = openDatabase(":memory:");
            const advances = new AdvanceRepository(db);
            const claimed = await claimedAdvance();
            advances.insert(claimed);
            const resumer = createSubmissionResumer({
                advances,
                submitter: productionLockupSubmitter(
                    config(),
                    identity,
                    external,
                    ledger().indexer,
                ),
                workerId: `byte-source-${source}`,
                now: () => NOW + 1,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });

            expect(await resumer.resume(claimed.id)).toBe(true);
            expect(advances.get(claimed.id)?.submissionPhase).toBe("finalized");
            expect(external.submitTx).toHaveBeenCalledTimes(1);
            db.close();
        },
    );

    it.each([
        "non-default signature",
        "invalid signature",
        "undefined transaction",
        "malformed transaction",
        "DataView bytes",
        "Uint16Array bytes",
        "spoofed byte view",
        "accessor byte view",
        "proxied byte view",
        "unsigned mutation",
        "signer rejection",
    ] as const)(
        "permanently quarantines a deterministic %s across ticks and restart",
        async (failure) => {
            const directory = mkdtempSync(join(tmpdir(), "taxi-signer-failure-"));
            const path = join(directory, "state.sqlite");
            const external = provider();
            let byteViewReads = 0;
            const sign = vi.fn<Identity["sign"]>(async (tx, inputIndexes) => {
                if (failure === "signer rejection") throw new Error("operator HSM rejected");
                if (failure === "undefined transaction") return undefined as unknown as Transaction;
                if (failure === "malformed transaction")
                    return { toPSBT: () => new Uint8Array() } as unknown as Transaction;
                if (failure === "DataView bytes")
                    return {
                        toPSBT: () => new DataView(new ArrayBuffer(4)),
                    } as unknown as Transaction;
                if (failure === "Uint16Array bytes")
                    return { toPSBT: () => new Uint16Array(2) } as unknown as Transaction;
                if (failure === "spoofed byte view")
                    return {
                        toPSBT: () => ({
                            [Symbol.toStringTag]: "Uint8Array",
                            byteOffset: 0,
                            byteLength: 4,
                            0: 0x70,
                        }),
                    } as unknown as Transaction;
                if (failure === "accessor byte view")
                    return {
                        toPSBT: () =>
                            Object.defineProperties(
                                {},
                                {
                                    [Symbol.toStringTag]: {
                                        get: () => {
                                            byteViewReads++;
                                            return "Uint8Array";
                                        },
                                    },
                                    byteOffset: {
                                        get: () => {
                                            byteViewReads++;
                                            return 0;
                                        },
                                    },
                                    byteLength: {
                                        get: () => {
                                            byteViewReads++;
                                            return 4;
                                        },
                                    },
                                },
                            ),
                    } as unknown as Transaction;
                if (failure === "proxied byte view")
                    return {
                        toPSBT: () =>
                            new Proxy(new Uint8Array(4), {
                                get: (target, key, receiver) => {
                                    byteViewReads++;
                                    return Reflect.get(target, key, receiver);
                                },
                            }),
                    } as unknown as Transaction;

                const signed = await operatorIdentity.sign(tx, inputIndexes);
                const index = inputIndexes?.[0] ?? 0;
                if (failure === "unsigned mutation") {
                    signed.updateInput(index, { tapScriptSig: undefined });
                    const input = signed.getInput(index);
                    signed.updateInput(index, {
                        witnessUtxo: {
                            ...input.witnessUtxo!,
                            amount: input.witnessUtxo!.amount + 1n,
                        },
                    });
                    return operatorIdentity.sign(signed, inputIndexes);
                }

                const signatures = structuredClone(signed.getInput(index).tapScriptSig!);
                if (failure === "non-default signature")
                    signatures[0]![1] = Uint8Array.from([...signatures[0]![1], 1]);
                else signatures[0]![1][0] ^= 1;
                signed.updateInput(index, { tapScriptSig: undefined });
                signed.updateInput(index, { tapScriptSig: signatures });
                return signed;
            });
            const identity = Object.assign(Object.create(operatorIdentity), { sign }) as Identity;
            let db: ReturnType<typeof openDatabase> | undefined;
            try {
                db = openDatabase(path);
                let advances = new AdvanceRepository(db);
                let policy = new PolicyRepository(db);
                let reservations = new ReservationRepository(db);
                policy.update(basePolicy(), "test");
                const persisted = advance();
                reservations.reserveQuote({
                    advance: persisted,
                    expectedPolicyRevision: policy.getSnapshot().revision,
                    recoveryExecutionBudget: { kind: "time", value: 1n },
                });
                const validated = validateLockupSubmission(
                    persisted,
                    await signedEnvelope(),
                    config(),
                );
                reservations.claimLockup(
                    persisted.id,
                    validated.unsignedTxId,
                    validated.digest,
                    validated.encoded,
                    () => NOW + 1,
                );
                const make = (now: number) =>
                    createSubmissionResumer({
                        advances,
                        submitter: productionLockupSubmitter(
                            config(),
                            identity,
                            external,
                            ledger().indexer,
                        ),
                        workerId: `failed-signer-${failure}`,
                        now: () => now,
                        leaseSeconds: 30,
                        backoffSeconds: 1,
                    });

                expect(await make(NOW + 2).resume(persisted.id)).toBe(false);
                db.close();
                db = openDatabase(path);
                advances = new AdvanceRepository(db);
                policy = new PolicyRepository(db);
                reservations = new ReservationRepository(db);
                expect(await make(NOW + 1_000).resume(persisted.id)).toBe(false);

                expect(sign).toHaveBeenCalledTimes(1);
                if (failure === "accessor byte view" || failure === "proxied byte view")
                    expect(byteViewReads).toBe(0);
                expect(external.submitTx).not.toHaveBeenCalled();
                expect(advances.get(persisted.id)).toMatchObject({
                    submissionPhase: "failed",
                    failureCode: "lockup_submission_invalid_prepared_artifact",
                });
                expect(reservations.listForAdvance(persisted.id)).toEqual(persisted.operatorInputs);
                expect(policy.get().paused).toBe(true);
                const reconciler = createLockupReconciler({
                    advances,
                    reservations,
                    policy,
                    submission: make(NOW + 1_000),
                    indexer: { getVtxos: async () => ({ vtxos: [] }) },
                    now: () => NOW + 1_000,
                    clock: () => ({ height: 700_000, timestamp: new Date(NOW * 1_000) }),
                });
                expect(reconciler.status().blockers).toEqual([
                    "lockup_submission_invalid_prepared_artifact",
                ]);
                db.close();
                db = undefined;
            } finally {
                db?.close();
                rmSync(directory, { recursive: true, force: true });
            }
        },
    );

    it("persists and resumes canonical bytes from a pretty transport envelope", async () => {
        const signed = await signedEnvelope();
        const pretty = base64.encode(
            new TextEncoder().encode(
                JSON.stringify(
                    JSON.parse(new TextDecoder().decode(base64.decode(signed))),
                    null,
                    2,
                ),
            ),
        );
        const directory = mkdtempSync(join(tmpdir(), "taxi-canonical-"));
        const path = join(directory, "state.sqlite");
        const external = provider();
        try {
            let db = openDatabase(path);
            const claimed = await claimedAdvance(pretty);
            expect(claimed.signedLockupEnvelope).not.toBe(pretty);
            new AdvanceRepository(db).insert(claimed);
            db.close();
            db = openDatabase(path);
            const advances = new AdvanceRepository(db);
            const resumer = createSubmissionResumer({
                advances,
                submitter: productionLockupSubmitter(
                    config(),
                    operatorIdentity,
                    external,
                    ledger().indexer,
                ),
                workerId: "canonical-worker",
                now: () => NOW + 1,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });
            expect(await resumer.resume(claimed.id)).toBe(true);
            expect(advances.get(claimed.id)?.submissionPhase).toBe("finalized");
            db.close();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it("heartbeats a slow provider phase so another connection cannot take over", async () => {
        const directory = mkdtempSync(join(tmpdir(), "taxi-heartbeat-"));
        const path = join(directory, "state.sqlite");
        const external = provider();
        const implementation = external.submitTx.getMockImplementation()!;
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started!: () => void;
        const submitted = new Promise<void>((resolve) => {
            started = resolve;
        });
        external.submitTx.mockImplementation(async (...args) => {
            started();
            await blocked;
            return implementation(...args);
        });
        let dbA: ReturnType<typeof openDatabase> | undefined;
        let dbB: ReturnType<typeof openDatabase> | undefined;
        try {
            dbA = openDatabase(path);
            dbB = openDatabase(path);
            const advancesA = new AdvanceRepository(dbA);
            advancesA.insert(await claimedAdvance());
            const submitter = productionLockupSubmitter(
                config(),
                operatorIdentity,
                external,
                ledger().indexer,
            );
            const make = (advances: AdvanceRepository, workerId: string) =>
                createSubmissionResumer({
                    advances,
                    submitter,
                    workerId,
                    now: () => Date.now() / 1000,
                    leaseSeconds: 1,
                    backoffSeconds: 1,
                });

            vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
            const first = make(advancesA, "slow-worker").resume(buildRequest().advanceId);
            await expect(Promise.race([submitted, first])).resolves.toBeUndefined();
            await vi.advanceTimersByTimeAsync(1_200);
            const second = make(new AdvanceRepository(dbB), "takeover-worker").resume(
                buildRequest().advanceId,
            );
            await vi.advanceTimersByTimeAsync(100);
            const callsBeforeRelease = external.submitTx.mock.calls.length;
            release();
            const results = await Promise.all([first, second]);
            expect(callsBeforeRelease).toBe(1);
            expect(results).toEqual([true, false]);
            dbA.close();
            dbB.close();
            dbA = undefined;
            dbB = undefined;
        } finally {
            vi.useRealTimers();
            release();
            dbA?.close();
            dbB?.close();
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it("heartbeats a slow signer so another connection cannot prepare", async () => {
        const directory = mkdtempSync(join(tmpdir(), "taxi-signer-heartbeat-"));
        const path = join(directory, "state.sqlite");
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started!: () => void;
        const signing = new Promise<void>((resolve) => {
            started = resolve;
        });
        const sign = vi.fn<Identity["sign"]>(async (...args) => {
            if (sign.mock.calls.length === 1) {
                started();
                await blocked;
            }
            return operatorIdentity.sign(...args);
        });
        const identity = Object.assign(Object.create(operatorIdentity), { sign }) as Identity;
        let dbA: ReturnType<typeof openDatabase> | undefined;
        let dbB: ReturnType<typeof openDatabase> | undefined;
        try {
            dbA = openDatabase(path);
            dbB = openDatabase(path);
            const advancesA = new AdvanceRepository(dbA);
            advancesA.insert(await claimedAdvance());
            const submitter = productionLockupSubmitter(
                config(),
                identity,
                provider(),
                ledger().indexer,
            );
            const make = (advances: AdvanceRepository, workerId: string) =>
                createSubmissionResumer({
                    advances,
                    submitter,
                    workerId,
                    now: () => Date.now() / 1000,
                    leaseSeconds: 1,
                    backoffSeconds: 1,
                });
            vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
            const first = make(advancesA, "slow-signer").resume(buildRequest().advanceId);
            await expect(Promise.race([signing, first])).resolves.toBeUndefined();
            await vi.advanceTimersByTimeAsync(1_200);
            const second = make(new AdvanceRepository(dbB), "signer-takeover").resume(
                buildRequest().advanceId,
            );
            await vi.advanceTimersByTimeAsync(100);
            const callsBeforeRelease = sign.mock.calls.length;
            release();
            expect(await Promise.all([first, second])).toEqual([true, false]);
            expect(callsBeforeRelease).toBe(1);
            dbA.close();
            dbB.close();
            dbA = undefined;
            dbB = undefined;
        } finally {
            vi.useRealTimers();
            release();
            dbA?.close();
            dbB?.close();
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it("resumes a claimed envelope after a real SQLite restart", async () => {
        const directory = mkdtempSync(join(tmpdir(), "taxi-submit-"));
        const path = join(directory, "state.sqlite");
        const external = provider();
        try {
            let db = openDatabase(path);
            new AdvanceRepository(db).insert(await claimedAdvance());
            db.close();
            db = openDatabase(path);
            const advances = new AdvanceRepository(db);
            const submitter = productionLockupSubmitter(
                config(),
                operatorIdentity,
                external,
                ledger().indexer,
            );
            const resumer = createSubmissionResumer({
                advances,
                submitter,
                workerId: "restart-worker",
                now: () => NOW + 1,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });

            await expect(resumer.resume(buildRequest().advanceId)).resolves.toBe(true);
            expect(advances.get(buildRequest().advanceId)).toMatchObject({
                submissionPhase: "finalized",
                preparedArkTx: expect.any(String),
                preparedCheckpoints: expect.any(Array),
                arkTxid: expect.any(String),
                finalizedAt: NOW + 1,
            });
            expect(external.submitTx).toHaveBeenCalledTimes(1);
            db.close();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it("retries the exact prepared payload after a submit effect loses its response", async () => {
        const external = provider();
        const implementation = external.submitTx.getMockImplementation()!;
        let response: Awaited<ReturnType<ArkProvider["submitTx"]>> | undefined;
        external.submitTx.mockImplementation(async (...args) => {
            response ??= await implementation(...args);
            if (external.submitTx.mock.calls.length <= 4) throw new Error("response lost");
            return response;
        });
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        advances.insert(await claimedAdvance());
        const submitter = productionLockupSubmitter(
            config(),
            operatorIdentity,
            external,
            ledger().indexer,
        );
        let now = NOW + 1;
        const resumer = createSubmissionResumer({
            advances,
            submitter,
            workerId: "retry-worker",
            now: () => now,
            leaseSeconds: 30,
            backoffSeconds: 1,
            maxBackoffSeconds: 4,
        });

        expect(await resumer.resume(buildRequest().advanceId)).toBe(false);
        expect(advances.get(buildRequest().advanceId)?.submissionNextAttemptAt).toBe(NOW + 2);
        now = NOW + 2;
        expect(await resumer.resume(buildRequest().advanceId)).toBe(false);
        expect(advances.get(buildRequest().advanceId)?.submissionNextAttemptAt).toBe(NOW + 4);
        now = NOW + 4;
        expect(await resumer.resume(buildRequest().advanceId)).toBe(false);
        expect(advances.get(buildRequest().advanceId)?.submissionNextAttemptAt).toBe(NOW + 8);
        now = NOW + 8;
        expect(await resumer.resume(buildRequest().advanceId)).toBe(false);
        expect(advances.get(buildRequest().advanceId)?.submissionNextAttemptAt).toBe(NOW + 12);
        now = NOW + 12;
        expect(await resumer.resume(buildRequest().advanceId)).toBe(true);
        expect(external.submitTx).toHaveBeenCalledTimes(5);
        for (const call of external.submitTx.mock.calls.slice(1))
            expect(call).toEqual(external.submitTx.mock.calls[0]);
        expect(advances.get(buildRequest().advanceId)?.submissionPhase).toBe("finalized");
        db.close();
    });

    const observed = async (
        workerId: string,
        facts: (validated: ValidatedLockupSubmission) => Partial<VirtualCoin>,
        reply?: Awaited<ReturnType<ArkProvider["submitTx"]>>,
        only?: number[],
        refusal = new Error("timeout"),
    ) => {
        const external = provider();
        if (reply) external.submitTx.mockResolvedValue(reply);
        else external.submitTx.mockRejectedValue(refusal);
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        const policy = new PolicyRepository(db);
        const claimed = await claimedAdvance();
        advances.insert(claimed);
        // A fresh policy starts paused, so an unpause makes the assertion discriminating.
        policy.update({ paused: false }, "test");
        const led = ledger();
        const submitter = productionLockupSubmitter(
            config(),
            operatorIdentity,
            external,
            led.indexer,
        );
        const validated = submitter.validate(claimed, claimed.signedLockupEnvelope!);
        const inputs = graphInputs(validated);
        for (const [index, input] of inputs.entries())
            led.put(input, only === undefined || only.includes(index) ? facts(validated) : {});
        const resumer = createSubmissionResumer({
            advances,
            submitter,
            workerId,
            now: () => NOW + 1,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });
        expect(await resumer.resume(claimed.id)).toBe(false);
        return { advances, policy, db, id: claimed.id, external, validated };
    };

    it("retries a reply naming another txid without pausing admission", async () => {
        const x = await observed("wrong-txid-worker", () => ({}), {
            arkTxid: "ff".repeat(32),
            finalArkTx: "invalid",
            signedCheckpointTxs: [],
        });
        expect(x.advances.get(x.id)).toMatchObject({
            submissionPhase: "prepared",
            failureCode: "lockup_submission_prepared_ambiguous",
        });
        expect(x.policy.get().paused).toBe(false);
        x.db.close();
    });

    it("keeps arkd's refusal as the detail of an absent attempt it did not decide", async () => {
        const x = await observed("refused-worker", () => ({}));
        expect(x.advances.get(x.id)).toMatchObject({
            submissionPhase: "prepared",
            failureCode: "lockup_submission_prepared_ambiguous",
            failureDetail: "lockup submission observed as absent; arkd answered Error: timeout",
        });
        x.db.close();
    });

    it("redacts credentials from arkd's refusal before persisting it", async () => {
        const refusal = new Error("Authorization: Bearer ghp_PRIVATE_TOKEN");
        const x = await observed("redacting-worker", () => ({}), undefined, undefined, refusal);
        expect(x.advances.get(x.id)?.failureDetail).toBe(
            "lockup submission observed as absent; arkd answered Error: Authorization=[redacted]",
        );
        x.db.close();
    });

    it("names a pending residual with its own failure code and keeps admission open", async () => {
        const x = await observed("pending-worker", (validated) => ({
            isSpent: true,
            arkTxId: validated.outpoint.txid,
        }));
        expect(x.advances.get(x.id)).toMatchObject({
            submissionPhase: "prepared",
            failureCode: "lockup_submission_pending_unfinalized",
        });
        expect(x.policy.get().paused).toBe(false);
        x.db.close();
    });

    it("names an input conflict with its own failure code", async () => {
        const x = await observed("conflict-worker", () => ({
            isSpent: true,
            arkTxId: "ff".repeat(32),
        }));
        expect(x.advances.get(x.id)).toMatchObject({
            failureCode: "lockup_submission_input_conflict",
        });
        x.db.close();
    });

    it("ends only this advance when a sender input was spent elsewhere", async () => {
        const x = await observed(
            "sender-conflict-worker",
            () => ({ isSpent: true, arkTxId: "ff".repeat(32) }),
            undefined,
            [0],
        );
        expect(x.validated.senderInputIndexes).toContain(0);
        expect(x.advances.get(x.id)).toMatchObject({
            state: "expired",
            failureCode: "lockup_sender_input_spent",
        });
        expect(x.policy.get().paused).toBe(false);
        x.db.close();
    });

    it("keeps retrying when only an operator input was spent elsewhere", async () => {
        const claimed = await claimedAdvance();
        const operator = productionLockupSubmitter(
            config(),
            operatorIdentity,
            provider(),
            ledger().indexer,
        ).validate(claimed, claimed.signedLockupEnvelope!).operatorInputIndexes;
        const x = await observed(
            "operator-conflict-worker",
            () => ({ isSpent: true, arkTxId: "ff".repeat(32) }),
            undefined,
            operator,
        );
        expect(x.advances.get(x.id)).toMatchObject({
            state: "locking",
            failureCode: "lockup_submission_input_conflict",
        });
        expect(x.policy.get().paused).toBe(false);
        x.db.close();
    });
    it("does not persist a provider result after heartbeat renewal loses its token", async () => {
        const external = provider();
        const implementation = external.submitTx.getMockImplementation()!;
        let submitStarted = false;
        let releaseSubmit!: () => void;
        const submitResponse = new Promise<void>((resolve) => {
            releaseSubmit = resolve;
        });
        external.submitTx.mockImplementation(async (...args) => {
            submitStarted = true;
            await submitResponse;
            return implementation(...args);
        });
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        advances.insert(await claimedAdvance());
        const store = {
            get: advances.get.bind(advances),
            claimSubmissionLease: advances.claimSubmissionLease.bind(advances),
            renewSubmissionLease: (
                ...args: Parameters<AdvanceRepository["renewSubmissionLease"]>
            ) => {
                if (args[3] === "prepared" && submitStarted) {
                    releaseSubmit();
                    return false;
                }
                return advances.renewSubmissionLease(...args);
            },
            recordPreparedSubmission: advances.recordPreparedSubmission.bind(advances),
            recordSubmissionFinalized: advances.recordSubmissionFinalized.bind(advances),
            recordSubmissionAttemptFailure: advances.recordSubmissionAttemptFailure.bind(advances),
            recordPermanentSubmissionFailure:
                advances.recordPermanentSubmissionFailure.bind(advances),
            cancelSubmission: advances.cancelSubmission.bind(advances),
        };
        const resumer = createSubmissionResumer({
            advances: store,
            submitter: productionLockupSubmitter(
                config(),
                operatorIdentity,
                external,
                ledger().indexer,
            ),
            workerId: "lost-renewal-worker",
            now: () => NOW + 1,
            leaseSeconds: 0.15,
            backoffSeconds: 1,
        });

        expect(await resumer.resume(buildRequest().advanceId)).toBe(false);
        expect(advances.get(buildRequest().advanceId)).toMatchObject({
            submissionPhase: "prepared",
        });
        expect(advances.get(buildRequest().advanceId)?.arkTxid).toBeUndefined();
        expect(external.submitTx).toHaveBeenCalledTimes(1);
        db.close();
    });

    it("does not start or persist when the initial lease renewal cannot be confirmed", async () => {
        const external = provider();
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        advances.insert(await claimedAdvance());
        const store = {
            get: advances.get.bind(advances),
            claimSubmissionLease: advances.claimSubmissionLease.bind(advances),
            renewSubmissionLease: () => {
                throw new Error("sqlite unavailable");
            },
            recordPreparedSubmission: advances.recordPreparedSubmission.bind(advances),
            recordSubmissionFinalized: advances.recordSubmissionFinalized.bind(advances),
            recordSubmissionAttemptFailure: advances.recordSubmissionAttemptFailure.bind(advances),
            recordPermanentSubmissionFailure:
                advances.recordPermanentSubmissionFailure.bind(advances),
            cancelSubmission: advances.cancelSubmission.bind(advances),
        };
        const resumer = createSubmissionResumer({
            advances: store,
            submitter: productionLockupSubmitter(
                config(),
                operatorIdentity,
                external,
                ledger().indexer,
            ),
            workerId: "renewal-error-worker",
            now: () => NOW + 1,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        expect(await resumer.resume(buildRequest().advanceId)).toBe(false);
        expect(advances.get(buildRequest().advanceId)?.submissionPhase).toBe("claimed");
        expect(advances.get(buildRequest().advanceId)?.submissionAttempts).toBeUndefined();
        expect(advances.get(buildRequest().advanceId)?.failureCode).toBeUndefined();
        expect(external.submitTx).not.toHaveBeenCalled();
        db.close();
    });

    it("does not re-sign a prepared payload after a real SQLite restart", async () => {
        const directory = mkdtempSync(join(tmpdir(), "taxi-prepared-"));
        const path = join(directory, "state.sqlite");
        const external = provider();
        const sign = vi.fn(operatorIdentity.sign.bind(operatorIdentity));
        const identity = Object.assign(Object.create(operatorIdentity), { sign }) as Identity;
        const submitter = productionLockupSubmitter(config(), identity, external, ledger().indexer);
        try {
            let db = openDatabase(path);
            let advances = new AdvanceRepository(db);
            const claimed = await claimedAdvance();
            advances.insert(claimed);
            expect(
                advances.claimSubmissionLease(
                    claimed.id,
                    "prepare-worker",
                    "prepare-token",
                    NOW,
                    NOW + 30,
                ),
            ).toBeDefined();
            const validated = submitter.validate(claimed, claimed.signedLockupEnvelope!);
            const prepared = await submitter.prepare(validated);
            expect(
                advances.recordPreparedSubmission(
                    claimed.id,
                    "prepare-worker",
                    "prepare-token",
                    prepared.arkTx,
                    prepared.ownerCheckpoints,
                    NOW,
                ),
            ).toBe(true);
            const callsAfterPrepare = sign.mock.calls.length;
            db.close();

            db = openDatabase(path);
            advances = new AdvanceRepository(db);
            const resumer = createSubmissionResumer({
                advances,
                submitter,
                workerId: "restart-worker",
                now: () => NOW + 31,
                leaseSeconds: 30,
                backoffSeconds: 1,
            });
            expect(await resumer.resume(claimed.id)).toBe(true);
            expect(sign).toHaveBeenCalledTimes(callsAfterPrepare);
            expect(external.submitTx.mock.calls[0]?.[0]).toBe(prepared.arkTx);
            expect(advances.get(claimed.id)?.submissionPhase).toBe("finalized");
            db.close();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it("resumes a prepared row after a crash when arkd refuses the duplicate", async () => {
        const external = provider();
        const led = ledger();
        external.submitTx.mockRejectedValue(new Error("duplicated offchain tx"));
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        const claimed = await claimedAdvance();
        advances.insert(claimed);
        const submitter = productionLockupSubmitter(
            config(),
            operatorIdentity,
            external,
            led.indexer,
        );
        let now = NOW + 1;
        const resumer = createSubmissionResumer({
            advances,
            submitter,
            workerId: "crash-worker",
            now: () => now,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        expect(await resumer.resume(claimed.id)).toBe(false);
        expect(advances.get(claimed.id)?.submissionPhase).toBe("prepared");

        const validated = submitter.validate(claimed, claimed.signedLockupEnvelope!);
        led.put(validated.outpoint);
        now = NOW + 10;

        expect(await resumer.resume(claimed.id)).toBe(true);
        expect(advances.get(claimed.id)).toMatchObject({
            submissionPhase: "finalized",
            arkTxid: validated.outpoint.txid,
        });
        expect(external.submitTx).toHaveBeenCalledTimes(2);
        db.close();
    });

    it("does not write a late submit outcome after shutdown starts", async () => {
        const external = provider();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const implementation = external.submitTx.getMockImplementation()!;
        external.submitTx.mockImplementation(async (...args) => {
            await gate;
            return implementation(...args);
        });
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        const claimed = await claimedAdvance();
        advances.insert(claimed);
        const resumer = createSubmissionResumer({
            advances,
            submitter: productionLockupSubmitter(
                config(),
                operatorIdentity,
                external,
                ledger().indexer,
            ),
            workerId: "shutdown-worker",
            now: () => NOW + 1,
            leaseSeconds: 30,
            backoffSeconds: 1,
        });

        const pending = resumer.resume(claimed.id);
        await vi.waitFor(() => expect(external.submitTx).toHaveBeenCalledOnce());
        resumer.stop();
        const draining = resumer.drain();
        release();

        await expect(pending).resolves.toBe(false);
        await expect(draining).resolves.toBeUndefined();
        expect(advances.get(claimed.id)?.submissionPhase).toBe("prepared");
        db.close();
    });
});

describe("prompt submission work", () => {
    const setup = async (count = 1) => {
        const db = openDatabase(":memory:");
        const advances = new AdvanceRepository(db);
        const claimed = await claimedAdvance();
        const validated = validateLockupSubmission(
            claimed,
            claimed.signedLockupEnvelope!,
            config(),
        );
        const ids = Array.from({ length: count }, (_, index) => `prompt-${index}`);
        for (const id of ids) advances.insert({ ...claimed, id });
        const submitter = {
            validate: vi.fn(() => validated),
            prepare: vi.fn(async () => ({ arkTx: "prepared", ownerCheckpoints: [] })),
            submitPrepared: vi.fn(async (): Promise<ObservedSubmission> => ({
                outcome: "finalized",
            })),
            submit: vi.fn(),
        };
        let now = NOW + 1;
        const onPromptComplete = vi.fn(async () => {});
        const onPromptError = vi.fn();
        const resumer = createSubmissionResumer({
            advances,
            submitter,
            workerId: "prompt",
            now: () => now,
            leaseSeconds: 30,
            backoffSeconds: 1,
            onPromptComplete,
            onPromptError,
        });
        return {
            db,
            advances,
            ids,
            submitter,
            resumer,
            onPromptComplete,
            onPromptError,
            advanceClock: () => now++,
        };
    };

    it("starts promptly, coalesces duplicates with a periodic resume, and drains observation", async () => {
        const x = await setup();
        let release!: () => void;
        const gate = new Promise<ObservedSubmission>((resolve) => {
            release = () => resolve({ outcome: "finalized" });
        });
        x.submitter.submitPrepared.mockImplementation(() => gate);
        x.resumer.prompt(x.ids[0]!);
        x.resumer.prompt(x.ids[0]!);
        await vi.waitFor(() => expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(1));
        const periodic = x.resumer.resume(x.ids[0]!);
        let drained = false;
        const drain = x.resumer.drain().then(() => {
            drained = true;
        });
        await Promise.resolve();
        expect(drained).toBe(false);
        release();
        await drain;
        await expect(periodic).resolves.toBe(true);
        expect(x.onPromptComplete).toHaveBeenCalledTimes(1);
        expect(x.advances.get(x.ids[0]!)?.submissionPhase).toBe("finalized");
        x.db.close();
    });

    it("bounds prompt concurrency and serves every distinct durable claim in FIFO order", async () => {
        const x = await setup(9);
        const releases: Array<() => void> = [];
        x.submitter.submitPrepared.mockImplementation(
            () =>
                new Promise<ObservedSubmission>((resolve) => {
                    releases.push(() => resolve({ outcome: "finalized" }));
                }),
        );
        for (const id of x.ids) {
            x.resumer.prompt(id);
            x.resumer.prompt(id);
        }
        await vi.waitFor(() => expect(releases).toHaveLength(4));
        for (let index = 0; index < x.ids.length; index++) {
            expect(x.advances.get(x.ids[index]!)?.submissionPhase).toBe("prepared");
            releases[index]!();
            await vi.waitFor(() =>
                expect(releases).toHaveLength(Math.min(x.ids.length, 5 + index)),
            );
        }
        await x.resumer.drain();
        expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(9);
        expect(x.onPromptComplete).toHaveBeenCalledTimes(9);
        x.db.close();
    });

    it("does not strand a claim arriving while all prompt workers finish", async () => {
        const x = await setup(5);
        x.onPromptComplete.mockImplementationOnce(() => {
            queueMicrotask(() => queueMicrotask(() => x.resumer.prompt(x.ids[4]!)));
            return Promise.resolve();
        });
        for (const id of x.ids.slice(0, 4)) x.resumer.prompt(id);
        await vi.waitFor(() =>
            expect(x.advances.get(x.ids[4]!)?.submissionPhase).toBe("finalized"),
        );
        await x.resumer.drain();
        expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(5);
        x.db.close();
    });

    it("drains an observation callback already running when shutdown starts", async () => {
        const x = await setup();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        x.onPromptComplete.mockImplementationOnce(() => gate);
        x.resumer.prompt(x.ids[0]!);
        await vi.waitFor(() => expect(x.onPromptComplete).toHaveBeenCalledTimes(1));
        x.resumer.stop();
        let drained = false;
        const drain = x.resumer.drain().then(() => {
            drained = true;
        });
        await Promise.resolve();
        expect(drained).toBe(false);
        release();
        await drain;
        expect(drained).toBe(true);
        x.db.close();
    });

    it("retains retry backoff after provider failure and catches observation failures", async () => {
        const x = await setup();
        x.submitter.submitPrepared.mockRejectedValueOnce(new Error("timeout"));
        x.onPromptComplete.mockRejectedValueOnce(new Error("indexer offline"));
        x.resumer.prompt(x.ids[0]!);
        await x.resumer.drain();
        expect(x.advances.get(x.ids[0]!)?.submissionNextAttemptAt).toBe(NOW + 2);
        x.resumer.prompt(x.ids[0]!);
        await x.resumer.drain();
        expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(1);
        x.advanceClock();
        x.resumer.prompt(x.ids[0]!);
        await x.resumer.drain();
        expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(2);
        expect(x.advances.get(x.ids[0]!)?.submissionPhase).toBe("finalized");
        expect(x.onPromptError).toHaveBeenCalledWith(x.ids[0], expect.any(Error));
        x.db.close();
    });

    it("stops queued claims and drains in-flight work before database disposal", async () => {
        const x = await setup(6);
        let release!: () => void;
        const gate = new Promise<ObservedSubmission>((resolve) => {
            release = () => resolve({ outcome: "finalized" });
        });
        x.submitter.submitPrepared.mockImplementation(() => gate);
        for (const id of x.ids) x.resumer.prompt(id);
        await vi.waitFor(() => expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(4));
        x.resumer.stop();
        x.resumer.prompt("late");
        const drain = x.resumer.drain();
        release();
        await drain;
        expect(x.onPromptComplete).not.toHaveBeenCalled();
        expect(x.submitter.submitPrepared).toHaveBeenCalledTimes(4);
        expect(x.advances.get(x.ids[4]!)?.submissionPhase).toBe("claimed");
        expect(x.advances.get(x.ids[0]!)?.submissionPhase).toBe("prepared");
        x.db.close();
    });
});
