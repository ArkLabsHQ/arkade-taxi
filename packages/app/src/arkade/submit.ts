import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { advanceKind, covenantParamsOf, type Advance, type Outpoint } from "@arkade-taxi/core";
import type { AdvanceRepository } from "@arkade-taxi/db";
import {
    DustCovenantScript,
    signerTransaction as readSignerTransaction,
} from "@arkade-taxi/covenant";
import { fundingInputFromWire, fundingInputToWire } from "@arkade-taxi/protocol";
import {
    Transaction,
    ArkAddress,
    CSVMultisigTapscript,
    VtxoScript,
    assertAllowedSighashTypes,
    verifyTapscriptSignatures,
    type ArkProvider,
    type Identity,
    type ExtendedVirtualCoin,
    type IndexerProvider,
    type Outpoint as ArkOutpoint,
} from "@arkade-os/sdk";
import { observeSubmission, type SubmissionOutcome } from "@arkade-taxi/client";
import { base64, hex } from "@scure/base";
import type { RuntimeConfig } from "../config";
import { sanitizeOperationalError } from "../errors";
import { LockupShapeError } from "../lockup";
import {
    decodeBase64,
    decodeLockupEnvelope,
    encodeLockupEnvelope,
    unsignedGraphId,
    type LockupEnvelope,
} from "./psbt";
import { buildLockupEnvelope } from "./lockupBuilder";
import { canonicalCheckpointPsbt } from "./tapTree";
import {
    buildSponsoredEnvelope,
    sponsoredGraphId,
    type SponsoredBuildRequest,
} from "./sponsoredBuilder";
import type { LockupBuildRequest } from "../quotes";

export interface ValidatedLockupSubmission {
    encoded: string;
    digest: string;
    unsignedTxId: string;
    arkTx: Transaction;
    checkpoints: Transaction[];
    unsignedCheckpoints: Transaction[];
    senderInputIndexes: number[];
    operatorInputIndexes: number[];
    senderKey: Uint8Array;
    operatorSignerKey: Uint8Array;
    outpoint: Outpoint;
}

export interface LockupSubmitter {
    validate(advance: Advance, encoded: string): ValidatedLockupSubmission;
    prepare(validated: ValidatedLockupSubmission): Promise<PreparedLockupSubmission>;
    submitPrepared(
        validated: ValidatedLockupSubmission,
        prepared: PreparedLockupSubmission,
    ): Promise<ObservedSubmission>;
    submit(validated: ValidatedLockupSubmission): Promise<{ arkTxid: string; outpoint: Outpoint }>;
}

/** The ledger's outcome decides; `refusal` is what arkd's submit threw, kept to explain it. */
export interface ObservedSubmission {
    outcome: SubmissionOutcome;
    refusal?: unknown;
}

export interface PreparedLockupSubmission {
    arkTx: string;
    ownerCheckpoints: string[];
}

export class SubmissionAttemptError extends Error {
    constructor(
        readonly stage: "prepare" | "submit",
        readonly arkTxid: string | undefined,
        cause: unknown,
        readonly permanentCode?: string,
    ) {
        super(
            permanentCode && cause instanceof Error
                ? cause.message
                : `lockup ${stage} outcome requires reconciliation`,
            { cause },
        );
        this.name = "SubmissionAttemptError";
    }
}

/**
 * An observed outcome that is not `finalized`; each retries without pausing admission. A
 * `conflict` here touches an operator input, which the reconciler reads for its pause.
 */
export class SubmissionOutcomeError extends SubmissionAttemptError {
    constructor(
        readonly outcome: Exclude<SubmissionOutcome, "finalized">,
        refusal?: unknown,
    ) {
        super("submit", undefined, new Error(`lockup submission observed as ${outcome}`));
        this.name = "SubmissionOutcomeError";
        if (refusal instanceof Error)
            this.message = `lockup submission observed as ${outcome}; arkd answered ${String(refusal)}`;
    }
}

/** The sender moved a coin it signed over, so only this advance ends; pausing would hand
 * every quote-taker a kill switch. */
export class SenderInputSpentError extends SubmissionAttemptError {
    constructor() {
        super("submit", undefined, new Error("a sender input was spent by another transaction"));
        this.name = "SenderInputSpentError";
    }
}

const OUTCOME_CODES: Record<Exclude<SubmissionOutcome, "finalized">, string | undefined> = {
    absent: undefined,
    pending: "lockup_submission_pending_unfinalized",
    conflict: "lockup_submission_input_conflict",
};

class PermanentPreparationError extends SubmissionAttemptError {
    constructor(cause: unknown) {
        super("prepare", undefined, cause, "lockup_submission_invalid_prepared_artifact");
        this.name = "PermanentPreparationError";
    }
}

const DEFAULT_SIGHASH = 0;
const INTENT_SIGHASH_ALL = 1;

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index]);

const unsignedCopy = (tx: Transaction): Transaction => {
    const copy = Transaction.fromPSBT(tx.toPSBT());
    for (let index = 0; index < copy.inputsLength; index++)
        copy.updateInput(index, { tapScriptSig: undefined });
    return copy;
};

const assertCanonical = (tx: Transaction, label: string): void => {
    try {
        assertAllowedSighashTypes(tx, [DEFAULT_SIGHASH]);
    } catch (cause) {
        throw new LockupShapeError(
            `${label} has a non-DEFAULT signature: ${cause instanceof Error ? cause.message : "signature validation failed"}`,
        );
    }
    for (let index = 0; index < tx.inputsLength; index++)
        for (const [, signature] of tx.getInput(index).tapScriptSig ?? [])
            if (signature.length !== 64)
                throw new LockupShapeError(
                    `${label} input ${index} signature is not canonical DEFAULT`,
                );
};

const signaturesFor = (tx: Transaction, index: number, key: Uint8Array) =>
    (tx.getInput(index).tapScriptSig ?? []).filter(([metadata]) => sameBytes(metadata.pubKey, key));

const verifySignatures = (
    tx: Transaction,
    index: number,
    owners: Uint8Array[],
    label: string,
): void => {
    try {
        verifyTapscriptSignatures(
            tx,
            index,
            owners.map((owner) => hex.encode(owner)),
            [],
            [DEFAULT_SIGHASH],
        );
    } catch (cause) {
        throw new LockupShapeError(
            `${label} signature verification failed: ${cause instanceof Error ? cause.message : "invalid signature"}`,
        );
    }
};

const signedTransaction = (value: unknown, label: string): Transaction => {
    try {
        return readSignerTransaction(value, label);
    } catch (cause) {
        throw new LockupShapeError(
            cause instanceof Error ? cause.message : `${label} signer output validation failed`,
        );
    }
};

const verifyOnlyOwner = (
    tx: Transaction,
    index: number,
    owner: Uint8Array,
    label: string,
): void => {
    const signatures = tx.getInput(index).tapScriptSig;
    if (!signatures || signatures.length !== 1 || signaturesFor(tx, index, owner).length !== 1)
        throw new LockupShapeError(`${label} sender signature is missing or has the wrong owner`);
    verifySignatures(tx, index, [owner], label);
};

const verifyOwnerCheckpoints = (
    validated: ValidatedLockupSubmission,
    ownerCheckpoints: readonly Transaction[],
): void =>
    ownerCheckpoints.forEach((checkpoint, index) => {
        assertCanonical(checkpoint, `owner checkpoint ${index}`);
        if (
            !sameBytes(
                canonicalCheckpointPsbt(unsignedCopy(checkpoint)),
                canonicalCheckpointPsbt(validated.unsignedCheckpoints[index]!),
            )
        )
            throw new LockupShapeError(`owner signer changed checkpoint ${index}`);
        const owner = validated.senderInputIndexes.includes(index)
            ? validated.senderKey
            : validated.operatorSignerKey;
        verifyOnlyOwner(checkpoint, 0, owner, `checkpoint ${index}`);
    });

const exactSignature = (
    before: Transaction,
    after: Transaction,
    index: number,
    key: Uint8Array,
    label: string,
): void => {
    const expected = signaturesFor(before, index, key);
    const actual = signaturesFor(after, index, key);
    if (!isDeepStrictEqual(actual, expected))
        throw new LockupShapeError(`${label} signature was not preserved byte for byte`);
};

function assertPersistedFacts(advance: Advance, envelope: LockupEnvelope): void {
    if (envelope.unsignedTxId !== advance.unsignedLockupId)
        throw new LockupShapeError("persisted unsigned transaction id mismatch");
    const operatorInputs = envelope.operatorInputs.map((input) =>
        fundingInputToWire(fundingInputFromWire(input)),
    );
    const outpoints = operatorInputs.map(({ txid, vout }) => ({ txid, vout }));
    if (!isDeepStrictEqual(outpoints, advance.operatorInputs))
        throw new LockupShapeError("persisted operator funding mismatch");
    const expiries = [...envelope.senderInputs, ...operatorInputs].map((input) => input.expiry);
    // A v2 advance stores no expiry, so only the inputs' agreement is checkable.
    const snapshot = advance.batchExpiry;
    if (
        expiries.some(
            (expiry) =>
                expiry.kind !== (snapshot?.kind ?? expiries[0]!.kind) ||
                (snapshot !== undefined && BigInt(expiry.value) <= advance.locktime),
        ) ||
        (snapshot !== undefined &&
            expiries.reduce(
                (minimum, input) => (BigInt(input.value) < minimum ? BigInt(input.value) : minimum),
                BigInt(expiries[0]!.value),
            ) !== snapshot.value)
    )
        throw new LockupShapeError("persisted funding expiry mismatch");
}

function assertPersistedGraph(
    advance: Advance,
    envelope: LockupEnvelope,
    config: RuntimeConfig,
): void {
    const senderInputs = envelope.senderInputs.map((input) => fundingInputFromWire(input));
    const operatorInputs = envelope.operatorInputs.map((input) => fundingInputFromWire(input));
    const funding = operatorInputs.map((input) => {
        const tree = VtxoScript.decode(input.tapTree);
        const leaf = tree.findLeaf(hex.encode(input.spendLeaf));
        return {
            txid: input.txid,
            vout: input.vout,
            value: Number(input.value),
            script: hex.encode(tree.pkScript),
            tapTree: input.tapTree,
            forfeitTapLeafScript: leaf,
            intentTapLeafScript: leaf,
            isPreconfirmed: true,
            ...(input.expiry.kind === "height"
                ? { expiresAtHeight: Number(input.expiry.value) }
                : { expiresAt: new Date(Number(input.expiry.value) * 1000) }),
        } as ExtendedVirtualCoin;
    });
    const request: LockupBuildRequest = {
        advanceId: advance.id,
        senderInputs,
        senderSats: senderInputs.reduce((sum, input) => sum + input.value, 0n),
        ...(envelope.assetUnits === undefined ? {} : { assetUnits: BigInt(envelope.assetUnits) }),
        funding: {
            inputs: funding,
            totalValue: operatorInputs.reduce((sum, input) => sum + input.value, 0n),
            batchExpiry: {
                kind: advance.batchExpiry?.kind ?? operatorInputs[0]!.expiry.kind,
                value: operatorInputs.reduce(
                    (minimum, input) =>
                        input.expiry.value < minimum ? input.expiry.value : minimum,
                    operatorInputs[0]!.expiry.value,
                ),
            },
        },
        params: covenantParamsOf(advance),
        covenantAddress: advance.covenantAddress,
        fare: advance.fare,
        ...(envelope.satsFarePayer === undefined ? {} : { satsFarePayer: envelope.satsFarePayer }),
        ...(advance.extraPacket ? { extraPacket: advance.extraPacket } : {}),
    };
    const unroll = CSVMultisigTapscript.decode(hex.decode(envelope.serverUnrollScript));
    const rebuilt =
        advanceKind(advance) === "sponsored"
            ? decodeLockupEnvelope(
                  buildSponsoredEnvelope(sponsoredRequest(advance, request), config, unroll),
              )
            : decodeLockupEnvelope(buildLockupEnvelope(request, config, unroll));
    if (!isDeepStrictEqual(rebuilt, envelope))
        throw new LockupShapeError("persisted unsigned graph differs from persisted advance facts");
}

function sponsoredRequest(advance: Advance, request: LockupBuildRequest): SponsoredBuildRequest {
    return {
        advanceId: request.advanceId,
        senderInputs: request.senderInputs,
        senderSats: request.senderSats,
        ...(request.assetUnits === undefined ? {} : { assetUnits: request.assetUnits }),
        funding: request.funding,
        params: {
            receiverKey: advance.receiverKey,
            senderKey: advance.senderKey,
            operatorKey: advance.operatorKey,
            dust: advance.dust,
            contribution: advance.topup,
            ...(advance.paymentSats !== undefined ? { paymentSats: advance.paymentSats } : {}),
            ...(advance.assetId ? { assetId: advance.assetId } : {}),
            ...(advance.extraPacket ? { extraPacket: advance.extraPacket } : {}),
        },
        receiverAddress: advance.covenantAddress,
        fare: advance.fare,
        ...(request.satsFarePayer === undefined ? {} : { satsFarePayer: request.satsFarePayer }),
    };
}

export function validatePersistedLockupGraph(
    advance: Advance,
    config: RuntimeConfig,
): LockupEnvelope {
    const envelope = decodeLockupEnvelope(advance.unsignedLockupTx);
    assertPersistedFacts(advance, envelope);
    assertPersistedGraph(advance, envelope, config);
    return envelope;
}

export function validateLockupSubmission(
    advance: Advance,
    encoded: string,
    config: RuntimeConfig,
): ValidatedLockupSubmission {
    const baseline = validatePersistedLockupGraph(advance, config);
    const envelope = decodeLockupEnvelope(encoded);
    const {
        arkTx: _baselineArk,
        checkpoints: _baselineCheckpoints,
        ...baselineCommitments
    } = baseline;
    const { arkTx: _signedArk, checkpoints: _signedCheckpoints, ...signedCommitments } = envelope;
    if (!isDeepStrictEqual(signedCommitments, baselineCommitments))
        throw new LockupShapeError("signed lockup commitments differ from persisted quote");

    const unsignedArk = Transaction.fromPSBT(decodeBase64(baseline.arkTx));
    const unsignedCheckpoints = baseline.checkpoints.map((checkpoint) =>
        Transaction.fromPSBT(decodeBase64(checkpoint)),
    );
    const unsignedId =
        advanceKind(advance) === "sponsored"
            ? sponsoredGraphId(unsignedArk, unsignedCheckpoints)
            : unsignedGraphId(unsignedArk, unsignedCheckpoints);
    if (unsignedId !== advance.unsignedLockupId)
        throw new LockupShapeError("persisted unsigned transaction graph mismatch");
    if (advanceKind(advance) === "sponsored") {
        assertSponsoredPaymentOutput(advance, unsignedArk, envelope.covenantOutputIndex, config);
    } else {
        const covenant = new DustCovenantScript({
            serverKey: config.serverPubkey,
            vtxoMinAmount: config.vtxoMinAmount,
            params: covenantParamsOf(advance),
        });
        if (
            covenant.address(config.addressHrp, config.serverPubkey).encode() !==
            advance.covenantAddress
        )
            throw new LockupShapeError("persisted covenant output mismatch");
        const covenantScript = unsignedArk.getOutput(envelope.covenantOutputIndex).script;
        if (!covenantScript || !sameBytes(covenantScript, covenant.pkScript))
            throw new LockupShapeError("persisted covenant output mismatch");
    }

    const arkTx = Transaction.fromPSBT(decodeBase64(envelope.arkTx));
    assertCanonical(arkTx, "signed Arkade transaction");
    if (!sameBytes(unsignedCopy(arkTx).toPSBT(), unsignedArk.toPSBT()))
        throw new LockupShapeError(
            "signed Arkade transaction differs from persisted unsigned transaction",
        );
    const senderSet = new Set(baseline.senderInputIndexes);
    const operatorSet = new Set(baseline.operatorInputIndexes);
    for (let index = 0; index < arkTx.inputsLength; index++) {
        if (senderSet.has(index))
            verifyOnlyOwner(arkTx, index, advance.senderKey, `Arkade input ${index}`);
        else if (operatorSet.has(index) && arkTx.getInput(index).tapScriptSig?.length)
            throw new LockupShapeError(`operator input ${index} was signed by the request`);
        else if (!operatorSet.has(index))
            throw new LockupShapeError(`Arkade input ${index} has no persisted owner`);
    }

    const checkpoints = envelope.checkpoints.map((checkpoint) =>
        Transaction.fromPSBT(decodeBase64(checkpoint)),
    );
    if (checkpoints.length !== unsignedCheckpoints.length)
        throw new LockupShapeError("signed checkpoint count mismatch");
    checkpoints.forEach((checkpoint, index) => {
        assertCanonical(checkpoint, `checkpoint ${index}`);
        if (
            !sameBytes(
                canonicalCheckpointPsbt(unsignedCopy(checkpoint)),
                canonicalCheckpointPsbt(unsignedCheckpoints[index]!),
            )
        )
            throw new LockupShapeError(
                `checkpoint ${index} differs from persisted unsigned transaction`,
            );
        if (senderSet.has(index))
            verifyOnlyOwner(checkpoint, 0, advance.senderKey, `checkpoint ${index}`);
        else if (operatorSet.has(index) && checkpoint.getInput(0).tapScriptSig?.length)
            throw new LockupShapeError(`operator checkpoint ${index} was signed by the request`);
    });

    const canonical = encodeLockupEnvelope(envelope);
    const digest = createHash("sha256").update(decodeBase64(canonical)).digest("hex");
    return {
        encoded: canonical,
        digest,
        unsignedTxId: advance.unsignedLockupId,
        arkTx,
        checkpoints,
        unsignedCheckpoints,
        senderInputIndexes: [...baseline.senderInputIndexes],
        operatorInputIndexes: [...baseline.operatorInputIndexes],
        senderKey: advance.senderKey,
        operatorSignerKey: config.operatorSignerKey,
        outpoint: { txid: arkTx.id, vout: envelope.covenantOutputIndex },
    };
}

function assertSponsoredPaymentOutput(
    advance: Advance,
    unsignedArk: Transaction,
    paymentOutputIndex: number,
    config: RuntimeConfig,
): void {
    let receiver: ArkAddress;
    try {
        receiver = ArkAddress.decode(advance.covenantAddress);
    } catch {
        throw new LockupShapeError("persisted receiver address is invalid");
    }
    if (
        receiver.encode() !== advance.covenantAddress ||
        receiver.hrp !== config.addressHrp ||
        !sameBytes(receiver.serverPubKey, config.serverPubkey) ||
        !sameBytes(receiver.vtxoTaprootKey, advance.receiverKey)
    )
        throw new LockupShapeError("persisted payment output mismatch");
    const paymentScript = unsignedArk.getOutput(paymentOutputIndex).script;
    if (!paymentScript || !sameBytes(paymentScript, receiver.pkScript))
        throw new LockupShapeError("persisted payment output mismatch");
}

type SubmissionProvider = Pick<ArkProvider, "submitTx">;

/** The coins the graph spends: Ark input i spends checkpoint i, which spends the coin. */
const graphInputs = (validated: ValidatedLockupSubmission): ArkOutpoint[] =>
    validated.unsignedCheckpoints.map((checkpoint, index) => {
        const input = checkpoint.getInput(0);
        if (!input?.txid || input.index === undefined)
            throw new LockupShapeError(`checkpoint ${index} does not spend exactly one outpoint`);
        return { txid: hex.encode(input.txid), vout: input.index };
    });

export function createLockupSubmitter(deps: {
    identity: Identity;
    provider: SubmissionProvider;
    indexer: Pick<IndexerProvider, "getVtxos">;
}): Omit<LockupSubmitter, "validate"> {
    const readPrepared = (
        validated: ValidatedLockupSubmission,
        prepared: PreparedLockupSubmission,
    ): { ownerArk: Transaction; ownerCheckpoints: Transaction[] } => {
        const ownerArk = Transaction.fromPSBT(decodeBase64(prepared.arkTx));
        const ownerCheckpoints = prepared.ownerCheckpoints.map((checkpoint) =>
            Transaction.fromPSBT(decodeBase64(checkpoint)),
        );
        assertCanonical(ownerArk, "co-signed Arkade transaction");
        if (!sameBytes(unsignedCopy(ownerArk).toPSBT(), unsignedCopy(validated.arkTx).toPSBT()))
            throw new LockupShapeError("prepared Arkade transaction changed unsigned fields");
        for (const index of validated.senderInputIndexes) {
            exactSignature(
                validated.arkTx,
                ownerArk,
                index,
                validated.senderKey,
                `sender input ${index}`,
            );
            verifyOnlyOwner(ownerArk, index, validated.senderKey, `sender input ${index}`);
        }
        for (const index of validated.operatorInputIndexes)
            verifyOnlyOwner(
                ownerArk,
                index,
                validated.operatorSignerKey,
                `operator input ${index}`,
            );
        if (ownerCheckpoints.length !== validated.unsignedCheckpoints.length)
            throw new LockupShapeError("prepared checkpoint count mismatch");
        verifyOwnerCheckpoints(validated, ownerCheckpoints);
        return { ownerArk, ownerCheckpoints };
    };

    const adapter: Omit<LockupSubmitter, "validate"> = {
        async prepare(validated) {
            try {
                const ownerArk = signedTransaction(
                    await deps.identity.sign(Transaction.fromPSBT(validated.arkTx.toPSBT()), [
                        ...validated.operatorInputIndexes,
                    ]),
                    "operator Arkade transaction",
                );
                assertCanonical(ownerArk, "co-signed Arkade transaction");
                if (
                    !sameBytes(
                        unsignedCopy(ownerArk).toPSBT(),
                        unsignedCopy(validated.arkTx).toPSBT(),
                    )
                )
                    throw new LockupShapeError("operator signer changed the Arkade transaction");
                for (const index of validated.senderInputIndexes)
                    exactSignature(
                        validated.arkTx,
                        ownerArk,
                        index,
                        validated.senderKey,
                        `sender input ${index}`,
                    );
                for (const index of validated.operatorInputIndexes) {
                    const signatures = signaturesFor(ownerArk, index, validated.operatorSignerKey);
                    if (signatures.length !== 1)
                        throw new LockupShapeError(
                            `operator input ${index} was not signed by the operator`,
                        );
                    verifySignatures(
                        ownerArk,
                        index,
                        [validated.operatorSignerKey],
                        `operator input ${index}`,
                    );
                }
                const ownerCheckpoints = await Promise.all(
                    validated.checkpoints.map(async (checkpoint, index) => {
                        if (!validated.operatorInputIndexes.includes(index))
                            return Transaction.fromPSBT(checkpoint.toPSBT());
                        return signedTransaction(
                            await deps.identity.sign(
                                Transaction.fromPSBT(checkpoint.toPSBT()),
                                [0],
                            ),
                            `operator checkpoint ${index}`,
                        );
                    }),
                );
                verifyOwnerCheckpoints(validated, ownerCheckpoints);
                return {
                    arkTx: base64.encode(ownerArk.toPSBT()),
                    ownerCheckpoints: ownerCheckpoints.map((checkpoint) =>
                        base64.encode(checkpoint.toPSBT()),
                    ),
                };
            } catch (cause) {
                throw new PermanentPreparationError(cause);
            }
        },

        async submitPrepared(validated, prepared) {
            try {
                readPrepared(validated, prepared);
            } catch (cause) {
                throw new SubmissionAttemptError(
                    "submit",
                    undefined,
                    cause,
                    "lockup_submission_invalid_prepared_artifact",
                );
            }
            const expected = validated.outpoint.txid.toLowerCase();
            let refusal: unknown;
            try {
                const reply = await deps.provider.submitTx(
                    prepared.arkTx,
                    prepared.ownerCheckpoints,
                );
                if (reply?.arkTxid?.toLowerCase() === expected) return { outcome: "finalized" };
            } catch (cause) {
                // No error decides anything; the ledger does.
                refusal = cause;
            }
            const observe = (inputs: ArkOutpoint[]) =>
                observeSubmission(deps.indexer, {
                    txid: expected,
                    vout: validated.outpoint.vout,
                    inputs,
                });
            let outcome: SubmissionOutcome;
            let senderSpent = false;
            try {
                const inputs = graphInputs(validated);
                outcome = await observe(inputs);
                // Operator inputs intact means the conflicting input is the sender's.
                senderSpent =
                    outcome === "conflict" &&
                    (await observe(
                        validated.operatorInputIndexes.map((index) => inputs[index]!),
                    )) === "absent";
            } catch (cause) {
                throw new SubmissionAttemptError("submit", undefined, cause);
            }
            if (senderSpent) throw new SenderInputSpentError();
            return { outcome, refusal };
        },

        async submit(validated) {
            const prepared = await adapter.prepare(validated);
            const { outcome, refusal } = await adapter.submitPrepared(validated, prepared);
            if (outcome !== "finalized") throw new SubmissionOutcomeError(outcome, refusal);
            return { arkTxid: validated.outpoint.txid, outpoint: validated.outpoint };
        },
    };
    return adapter;
}

export interface SubmissionResumer {
    prompt(id: string): void;
    resume(id: string): Promise<boolean>;
    stop(): void;
    drain(): Promise<void>;
}

type SubmissionStore = Pick<
    AdvanceRepository,
    | "get"
    | "claimSubmissionLease"
    | "renewSubmissionLease"
    | "recordPreparedSubmission"
    | "recordSubmissionFinalized"
    | "recordSubmissionAttemptFailure"
    | "recordPermanentSubmissionFailure"
    | "cancelSubmission"
>;

class SubmissionLeaseLostError extends Error {}

class SubmissionValidationError extends Error {
    constructor(
        readonly failureCode: string,
        cause: unknown,
    ) {
        super(cause instanceof Error ? cause.message : "submission validation failed", { cause });
    }
}

export function createSubmissionResumer(deps: {
    advances: SubmissionStore;
    submitter: LockupSubmitter;
    workerId: string;
    now(): number;
    leaseSeconds: number;
    backoffSeconds: number;
    maxBackoffSeconds?: number;
    onPromptComplete?(): Promise<void>;
    onPromptError?(id: string, error: unknown): void;
}): SubmissionResumer {
    let stopped = false;
    const active = new Map<string, Promise<boolean>>();
    const queued = new Set<string>();
    const prompted = new Set<string>();
    const promptWorkers = new Set<Promise<void>>();
    const run = async (id: string): Promise<boolean> => {
        if (stopped) return false;
        const started = deps.now();
        const leaseToken = randomUUID();
        let advance = deps.advances.claimSubmissionLease(
            id,
            deps.workerId,
            leaseToken,
            started,
            started + deps.leaseSeconds,
        );
        if (!advance) return false;
        try {
            const runLeased = async <T>(
                phase: "claimed" | "prepared",
                work: () => Promise<T>,
            ): Promise<T> => {
                let lost = false;
                const renew = (): boolean =>
                    !stopped &&
                    deps.advances.renewSubmissionLease(
                        id,
                        deps.workerId,
                        leaseToken,
                        phase,
                        deps.now(),
                        deps.now() + deps.leaseSeconds,
                    );
                const assertRenewed = (): void => {
                    try {
                        if (!renew()) throw new SubmissionLeaseLostError();
                    } catch {
                        throw new SubmissionLeaseLostError();
                    }
                };
                assertRenewed();
                const timer = setInterval(
                    () => {
                        try {
                            if (!renew()) lost = true;
                        } catch {
                            lost = true;
                        }
                    },
                    Math.max(25, Math.floor((deps.leaseSeconds * 1000) / 3)),
                );
                try {
                    const result = await work();
                    if (lost) throw new SubmissionLeaseLostError();
                    assertRenewed();
                    return result;
                } finally {
                    clearInterval(timer);
                }
            };
            if (!advance.signedLockupEnvelope || !advance.signedEnvelopeDigest)
                throw new LockupShapeError("claimed submission is missing its signed envelope");
            let validated: ValidatedLockupSubmission;
            try {
                validated = deps.submitter.validate(advance, advance.signedLockupEnvelope);
            } catch (cause) {
                throw new SubmissionValidationError(
                    "lockup_submission_invalid_persisted_envelope",
                    cause,
                );
            }
            if (validated.digest !== advance.signedEnvelopeDigest)
                throw new LockupShapeError("persisted signed envelope digest mismatch");
            if (advance.submissionPhase === "claimed") {
                const prepared = await runLeased("claimed", () =>
                    deps.submitter.prepare(validated),
                );
                if (
                    !deps.advances.recordPreparedSubmission(
                        id,
                        deps.workerId,
                        leaseToken,
                        prepared.arkTx,
                        prepared.ownerCheckpoints,
                        deps.now(),
                    )
                )
                    return false;
                advance = deps.advances.get(id)!;
            }
            if (advance.submissionPhase === "prepared") {
                if (!advance.preparedArkTx || !advance.preparedCheckpoints)
                    throw new LockupShapeError("prepared submission artifacts are missing");
                const prepared = {
                    arkTx: advance.preparedArkTx,
                    ownerCheckpoints: advance.preparedCheckpoints,
                };
                const { outcome, refusal } = await runLeased("prepared", () =>
                    deps.submitter.submitPrepared(validated, prepared),
                );
                if (outcome !== "finalized") throw new SubmissionOutcomeError(outcome, refusal);
                return deps.advances.recordSubmissionFinalized(
                    id,
                    deps.workerId,
                    leaseToken,
                    validated.outpoint.txid,
                    deps.now(),
                );
            }
            return advance.submissionPhase === "finalized";
        } catch (cause) {
            if (stopped || cause instanceof SubmissionLeaseLostError) return false;
            const at = deps.now();
            if (cause instanceof SenderInputSpentError) {
                deps.advances.cancelSubmission(
                    id,
                    deps.workerId,
                    leaseToken,
                    "lockup_sender_input_spent",
                    sanitizeOperationalError(cause, "sender input spent"),
                    at,
                );
                return false;
            }
            const phase = advance.submissionPhase ?? "claimed";
            const permanentCode =
                cause instanceof SubmissionAttemptError
                    ? cause.permanentCode
                    : cause instanceof SubmissionValidationError
                      ? cause.failureCode
                      : cause instanceof LockupShapeError
                        ? "lockup_submission_invalid_persisted_envelope"
                        : undefined;
            if (permanentCode) {
                deps.advances.recordPermanentSubmissionFailure(
                    id,
                    deps.workerId,
                    leaseToken,
                    permanentCode,
                    sanitizeOperationalError(cause, "permanent submission failure"),
                    at,
                );
                return false;
            }
            const exponent = Math.min(30, advance.submissionAttempts ?? 0);
            const maximum = deps.maxBackoffSeconds ?? deps.backoffSeconds * 32;
            const delay = Math.min(maximum, deps.backoffSeconds * 2 ** exponent);
            deps.advances.recordSubmissionAttemptFailure(
                id,
                deps.workerId,
                leaseToken,
                // An observed outcome names itself, so a residual only arkd can cause is
                // distinguishable from an ordinary ambiguous attempt.
                (cause instanceof SubmissionOutcomeError
                    ? OUTCOME_CODES[cause.outcome]
                    : undefined) ?? `lockup_submission_${phase}_ambiguous`,
                sanitizeOperationalError(cause, "submission attempt failed"),
                at,
                at + delay,
            );
            return false;
        }
    };
    const resume = (id: string): Promise<boolean> => {
        if (stopped) return Promise.resolve(false);
        const existing = active.get(id);
        if (existing) return existing;
        const work = run(id).finally(() => active.delete(id));
        active.set(id, work);
        return work;
    };
    const startPromptWorker = (): void => {
        if (stopped || queued.size === 0 || promptWorkers.size >= 4) return;
        const worker = Promise.resolve()
            .then(async () => {
                while (!stopped && queued.size > 0) {
                    const next = queued.values().next().value!;
                    queued.delete(next);
                    try {
                        await resume(next);
                        if (!stopped) await deps.onPromptComplete?.();
                    } catch (error) {
                        try {
                            deps.onPromptError?.(next, error);
                        } catch {}
                    } finally {
                        prompted.delete(next);
                    }
                }
            })
            .finally(() => {
                promptWorkers.delete(worker);
                startPromptWorker();
            });
        promptWorkers.add(worker);
    };
    return {
        resume,
        prompt(id) {
            if (stopped || prompted.has(id)) return;
            prompted.add(id);
            queued.add(id);
            startPromptWorker();
        },
        stop() {
            stopped = true;
            queued.clear();
            prompted.clear();
        },
        async drain() {
            await Promise.allSettled([...promptWorkers, ...active.values()]);
        },
    };
}

export function productionLockupSubmitter(
    config: RuntimeConfig,
    identity: Identity,
    provider: SubmissionProvider,
    indexer: Pick<IndexerProvider, "getVtxos">,
): LockupSubmitter {
    return {
        validate: (advance, encoded) => validateLockupSubmission(advance, encoded, config),
        ...createLockupSubmitter({ identity, provider, indexer }),
    };
}
