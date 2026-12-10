import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { covenantParamsOf, type Advance } from "@arkade-taxi/core";
import type { AdvanceRepository, PreparedRecoveryRecord } from "@arkade-taxi/db";
import {
    DustCovenantScript,
    Leaf,
    covenantSpendInput,
    lockupSats,
    payoutPkScript,
} from "@arkade-taxi/covenant";
import {
    CLTVMultisigTapscript,
    EmulatorPacket,
    Extension,
    OperatorKeyTweak,
    P2A,
    PrevArkTxField,
    Transaction,
    CSVMultisigTapscript,
    VtxoScript,
    VtxoTaprootTree,
    asset,
    assertAllowedSighashTypes,
    getArkPsbtFields,
    resolvePrevTxs,
    setArkPsbtField,
    scriptFromTapLeafScript,
    isArkError,
    verifyTapscriptSignatures,
    type ArkProvider,
    type IndexerProvider,
    type PrevTxSource,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { fundingInputFromWire } from "@arkade-taxi/protocol";
import { submitToOperator, type SubmittedGraph } from "@arkade-taxi/client";
import type { RuntimeConfig } from "../config";
import { sanitizeOperationalError } from "../errors";
import { decodeBase64, decodeLockupEnvelope, unsignedGraphId } from "./psbt";
import { operatorPayoutSats } from "../lockup";
import { validatePersistedLockupGraph } from "./submit";
import { readFundingSource } from "./fundingSource";
import { senderPaysSatsFare } from "./lockupBuilder";

const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset;

export interface RecoveryIntent extends PreparedRecoveryRecord {}

export interface RecoverySubmission {
    txid: string;
    submittedAt: number;
    alreadyKnown: boolean;
}

export class RecoveryArtifactError extends Error {
    readonly code = "recovery_artifact_invalid";
}

export class RecoverySourceUnavailableError extends Error {
    readonly code = "recovery_source_unavailable";
}

/** arkd accepted a submission whose answer never arrived, so the Taxi holds none of its
 * signed checkpoints and cannot finalize it; arkd refuses the same graph until it drops it. */
export class RecoveryResponseLostError extends Error {
    readonly code = "recovery_response_lost";
}

/** arkd's refusal of a graph it already holds. It has no error name of its own, so the
 * sweeper-recovery-after-locktime e2e pins this wording against the pinned arkd. */
export const isDuplicatedOffchainTx = (cause: unknown): boolean =>
    isArkError(cause) &&
    cause.name === "INVALID_ARK_PSBT" &&
    cause.message.includes("duplicated offchain tx");

/** The transaction that created a renewed covenant's coin, which its reclaim attaches. */
export async function renewedCovenantSource(
    outpoint: { txid: string },
    indexer: PrevTxSource,
): Promise<Uint8Array> {
    try {
        const raw = (await resolvePrevTxs([outpoint.txid], indexer)).get(outpoint.txid);
        if (!raw) throw new Error(`the indexer did not return ${outpoint.txid}`);
        return raw;
    } catch (cause) {
        throw new RecoverySourceUnavailableError(
            cause instanceof Error ? cause.message : String(cause),
            { cause },
        );
    }
}

function fail(message: string): never {
    throw new RecoveryArtifactError(message);
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index]);

const exactBase64 = (value: string): Transaction => Transaction.fromPSBT(decodeBase64(value));

const recoveryDigest = (arkTx: string, checkpoints: readonly string[]): string => {
    return createHash("sha256").update(JSON.stringify({ arkTx, checkpoints })).digest("hex");
};

const assetId = (advance: Advance): string | undefined =>
    advance.assetId
        ? AssetId.create(
              hex.encode(Uint8Array.from(advance.assetId.txid).reverse()),
              advance.assetId.groupIndex,
          ).toString()
        : undefined;

function covenantScript(advance: Advance, config: RuntimeConfig): DustCovenantScript {
    return new DustCovenantScript({
        serverKey: config.serverPubkey,
        vtxoMinAmount: config.vtxoMinAmount,
        params: covenantParamsOf(advance),
    });
}

function assertTaggedLocktime(advance: Advance): NonNullable<Advance["recoveryLocktime"]> {
    const locktime = advance.recoveryLocktime;
    if (!locktime) fail(`advance ${advance.id}: missing tagged recovery locktime`);
    // The deadline stores no batch expiry to agree with, so it carries its own.
    if (locktime.kind !== "time")
        fail(`advance ${advance.id}: a recovery locktime must be time-domain`);
    if (advance.batchExpiry !== undefined)
        fail(`advance ${advance.id}: a covenant advance stores no batch expiry`);
    if (locktime.value !== advance.locktime)
        fail(`advance ${advance.id}: recovery locktime value differs from covenant locktime`);
    if (locktime.value < 500_000_000n || locktime.value > 0xffff_ffffn)
        fail(`advance ${advance.id}: recovery locktime is outside the time domain`);
    return locktime;
}

function lockupOutpoint(advance: Advance): { txid: string; vout: number } {
    const tagged = readFundingSource(advance.unsignedLockupTx);
    if (tagged.kind === "fill") return tagged.covenantOutpoint;
    const envelope = decodeLockupEnvelope(advance.unsignedLockupTx);
    return { txid: exactBase64(envelope.arkTx).id, vout: envelope.covenantOutputIndex };
}

/** Offline, a renewed row's successor transaction is unknown, so startup audits its lockup. */
function startupRecoveryAdvance(advance: Advance): Advance {
    const renewed = (advance.renewals ?? 0) > 0;
    if (!renewed && (advance.outpoint || advance.state !== "locking")) return advance;
    try {
        return { ...advance, outpoint: lockupOutpoint(advance), renewals: 0 };
    } catch {
        return fail(`advance ${advance.id}: persisted recovery graph is malformed`);
    }
}

export const txidOf = (raw: Uint8Array): string =>
    hex.encode(
        createHash("sha256").update(createHash("sha256").update(raw).digest()).digest().reverse(),
    );

const assetPacketOf = (tx: Transaction) =>
    Array.from({ length: tx.outputsLength }, (_, index) => tx.getOutput(index)).some(
        (output) => output.script && Extension.isExtension(output.script),
    )
        ? Extension.fromTx(tx).getAssetPacket()
        : undefined;

const holdingsAt = (packet: ReturnType<typeof assetPacketOf>, vout: number) =>
    packet?.groups.flatMap((group) =>
        group.outputs
            .filter((output) => output.vout === vout)
            .map((output) => ({
                id: group.assetId?.toString() ?? "issuance",
                amount: output.amount,
            })),
    ) ?? [];

const present = (value: unknown): boolean => value !== undefined;

const nonBlank = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;

function assertTimestamp(advance: Advance, value: number | undefined, label: string): void {
    if (present(value) && (!Number.isSafeInteger(value) || value! < 0))
        fail(`advance ${advance.id}: ${label} is invalid`);
}

function assertAttemptFacts(
    advance: Advance,
    phase: "prepared" | "responded" | "submitted" | "failed",
): void {
    const attempts = advance.recoveryAttempts ?? 0;
    const hasLast = present(advance.recoveryLastAttemptAt);
    const hasNext = present(advance.recoveryNextAttemptAt);
    const hasFailure = present(advance.failureCode) || present(advance.failureDetail);
    if (!Number.isSafeInteger(attempts) || attempts < 0)
        fail(`advance ${advance.id}: recovery attempt count is invalid`);
    if (present(advance.failureCode) !== present(advance.failureDetail))
        fail(`advance ${advance.id}: recovery failure facts are incomplete`);
    if (hasFailure && (!nonBlank(advance.failureCode) || !nonBlank(advance.failureDetail)))
        fail(`advance ${advance.id}: recovery failure facts are invalid`);
    assertTimestamp(advance, advance.recoveryLastAttemptAt, "recovery attempt time");
    assertTimestamp(advance, advance.recoveryNextAttemptAt, "recovery retry time");
    if (
        hasLast &&
        (advance.recoveryLastAttemptAt! < advance.createdAt ||
            advance.recoveryLastAttemptAt! > advance.updatedAt)
    )
        fail(`advance ${advance.id}: recovery attempt time is outside advance chronology`);
    if (attempts === 0 && (hasLast || hasNext || hasFailure))
        fail(`advance ${advance.id}: recovery attempt facts are orphaned`);
    if (attempts > 0 && !hasLast) fail(`advance ${advance.id}: recovery attempt time is missing`);
    if (phase === "prepared" || phase === "responded") {
        if (attempts > 0 && (!hasNext || !hasFailure))
            fail(`advance ${advance.id}: prepared recovery retry facts are incomplete`);
        if (hasNext && advance.recoveryNextAttemptAt! <= advance.recoveryLastAttemptAt!)
            fail(`advance ${advance.id}: recovery retry backoff is invalid`);
    } else if (hasNext || (phase === "submitted" && hasFailure)) {
        fail(`advance ${advance.id}: completed recovery retains retry facts`);
    } else if (phase === "failed" && (attempts === 0 || !hasFailure)) {
        fail(`advance ${advance.id}: recovery quarantine facts are incomplete`);
    }
}

function assertRecoveryPhaseMatrix(advance: Advance): void {
    const prepared = [
        advance.recoveryGraphDigest,
        advance.recoveryExpectedTxid,
        advance.recoveryPreparedArkTx,
        advance.recoveryPreparedCheckpoints,
    ];
    const response = [advance.recoveryResponseArkTx, advance.recoveryResponseCheckpoints];
    const submitted = [advance.recoveryTxid, advance.recoverySubmittedAt];
    const lease = [
        advance.recoveryLeaseOwner,
        advance.recoveryLeaseToken,
        advance.recoveryLeaseUntil,
    ];
    assertTimestamp(advance, advance.createdAt, "advance creation time");
    assertTimestamp(advance, advance.updatedAt, "advance update time");
    if (advance.updatedAt < advance.createdAt)
        fail(`advance ${advance.id}: advance timestamp chronology is invalid`);
    if (advance.state !== "recovering") {
        const attemptFacts = [
            advance.recoveryLastAttemptAt,
            advance.recoveryNextAttemptAt,
            (advance.recoveryAttempts ?? 0) === 0 ? undefined : advance.recoveryAttempts,
        ];
        if (
            [
                advance.recoveryPhase,
                ...prepared,
                ...response,
                ...submitted,
                ...lease,
                ...attemptFacts,
            ].some(present)
        )
            fail(`advance ${advance.id}: recovery facts exist before recovery`);
        return;
    }
    if (
        !advance.recoveryPhase ||
        !["prepared", "responded", "submitted", "failed"].includes(advance.recoveryPhase)
    )
        fail(`advance ${advance.id}: unknown recovery phase cannot be resumed`);
    if (lease.some(present) !== lease.every(present))
        fail(`advance ${advance.id}: recovery lease facts are incomplete`);
    assertTimestamp(advance, advance.recoveryLeaseUntil, "recovery lease time");
    if (
        lease.every(present) &&
        (!nonBlank(advance.recoveryLeaseOwner) ||
            !nonBlank(advance.recoveryLeaseToken) ||
            advance.recoveryLeaseUntil! < advance.createdAt)
    )
        fail(`advance ${advance.id}: recovery lease facts are invalid`);
    if (prepared.some(present) !== prepared.every(present))
        fail(`advance ${advance.id}: recovery preparation facts are incomplete`);
    if (response.some(present) !== response.every(present))
        fail(`advance ${advance.id}: recovery response facts are incomplete`);
    if (submitted.some(present) !== submitted.every(present))
        fail(`advance ${advance.id}: recovery submission facts are incomplete`);
    assertTimestamp(advance, advance.recoverySubmittedAt, "recovery submission time");
    if (advance.recoveryPhase === "prepared") {
        if (!prepared.every(present))
            fail(`advance ${advance.id}: prepared recovery artifacts are missing`);
        if ([...response, ...submitted].some(present))
            fail(`advance ${advance.id}: prepared recovery has response or submission facts`);
    } else if (advance.recoveryPhase === "responded") {
        if (!prepared.every(present) || !response.every(present))
            fail(`advance ${advance.id}: responded recovery artifacts are missing`);
        if (submitted.some(present))
            fail(`advance ${advance.id}: responded recovery has submission facts`);
    } else {
        if (lease.some(present))
            fail(`advance ${advance.id}: completed recovery phase retains a lease`);
        if (advance.recoveryPhase === "submitted") {
            if (!prepared.every(present) || !response.every(present) || !submitted.every(present))
                fail(`advance ${advance.id}: submitted recovery facts are incomplete`);
        } else if (response.some(present) || submitted.some(present)) {
            fail(`advance ${advance.id}: failed recovery retains response or submission facts`);
        }
    }
    assertAttemptFacts(advance, advance.recoveryPhase as NonNullable<Advance["recoveryPhase"]>);
    if (
        advance.recoveryPhase === "submitted" &&
        (advance.recoverySubmittedAt! < advance.createdAt ||
            advance.recoverySubmittedAt! > advance.updatedAt ||
            (present(advance.recoveryLastAttemptAt) &&
                advance.recoverySubmittedAt! < advance.recoveryLastAttemptAt!))
    )
        fail(`advance ${advance.id}: recovery submission time is inconsistent`);
}

export function assertRecoveryStartupInvariants(
    advances: readonly Advance[],
    config: RuntimeConfig,
): void {
    for (const advance of advances) {
        if (!["locking", "locked", "recovering"].includes(advance.state)) continue;
        const locktime = assertTaggedLocktime(advance);
        // The race the deadline must win is the lockup, not the funding coins.
        if (locktime.value <= BigInt(advance.createdAt))
            fail(`advance ${advance.id}: the deadline must fall after the lockup`);
        try {
            const source = readFundingSource(advance.unsignedLockupTx);
            if (source.kind === "direct") validatePersistedLockupGraph(advance, config);
        } catch (cause) {
            fail(
                `advance ${advance.id}: persisted lockup graph is invalid: ${cause instanceof Error ? cause.message : "validation failed"}`,
            );
        }
        const preflight = buildRecoveryIntent(startupRecoveryAdvance(advance), config);
        const source = readFundingSource(advance.unsignedLockupTx);
        if (
            source.kind === "fill" &&
            (source.source.recoveryPreflight.digest !== preflight.digest ||
                source.source.recoveryPreflight.expectedTxid !== preflight.expectedTxid ||
                source.source.recoveryPreflight.arkTx !== preflight.arkTx ||
                !isDeepStrictEqual(
                    source.source.recoveryPreflight.checkpoints,
                    preflight.checkpoints,
                ))
        )
            fail(`advance ${advance.id}: joint recovery preflight drifted from persisted facts`);
        assertRecoveryPhaseMatrix(advance);
        if (advance.state !== "recovering") {
            continue;
        }
        if (advance.recoveryPhase === "failed") {
            const preparedFacts = [
                advance.recoveryGraphDigest,
                advance.recoveryExpectedTxid,
                advance.recoveryPreparedArkTx,
                advance.recoveryPreparedCheckpoints,
            ];
            if (preparedFacts.every((fact) => fact !== undefined)) persistedIntent(advance, config);
            continue;
        }
        const intent = persistedIntent(advance, config);
        if (advance.recoveryPhase === "submitted" || advance.recoveryPhase === "responded") {
            if (
                (advance.recoveryPhase === "submitted" &&
                    (advance.recoveryTxid !== intent.expectedTxid ||
                        advance.recoverySubmittedAt === undefined)) ||
                !advance.recoveryResponseArkTx ||
                !advance.recoveryResponseCheckpoints
            )
                fail(
                    `advance ${advance.id}: ${advance.recoveryPhase} recovery facts are incomplete`,
                );
            validateRecoveryResponse(
                advance,
                intent,
                {
                    signedArkTx: advance.recoveryResponseArkTx,
                    signedCheckpointTxs: advance.recoveryResponseCheckpoints,
                },
                config,
            );
        }
    }
}

function buildRecoveryIntentUnchecked(
    advance: Advance,
    config: RuntimeConfig,
    renewedSource?: Uint8Array,
): RecoveryIntent {
    assertTaggedLocktime(advance);
    if (!advance.outpoint) fail(`advance ${advance.id}: covenant outpoint is missing`);
    const current = advance.outpoint;
    const renewed = (advance.renewals ?? 0) > 0;
    // The lockup graph is audited at its own covenant output; a renewal only moved the coin.
    const outpoint = renewed ? lockupOutpoint(advance) : current;
    const tagged = readFundingSource(advance.unsignedLockupTx);
    const fareHosting =
        advance.fare.units === 0n
            ? 0n
            : advance.fare.currency === "sats"
              ? advance.fare.units
              : config.dust;
    if (advance.fare.units < 0n) fail(`advance ${advance.id}: persisted fare is negative`);
    let source: Transaction;
    let serverUnrollScript: string;
    let units: bigint | undefined;
    let farePayout = fareHosting;
    if (tagged.kind === "fill") {
        if (
            tagged.source.receiveQuoteId !== advance.id ||
            tagged.source.graph.graphId !== advance.unsignedLockupId ||
            tagged.covenantOutpoint.txid !== outpoint.txid ||
            tagged.covenantOutpoint.vout !== outpoint.vout ||
            tagged.source.covenantSats !== advance.dust.toString(10) ||
            tagged.assetUnits !== advance.assetUnits
        )
            fail(`advance ${advance.id}: persisted fill commitments are inconsistent`);
        const operatorOutpoints = tagged.source.inputs
            .filter((input) => input.role === "taxi")
            .map(({ txid, vout }) => ({ txid, vout }));
        if (!isDeepStrictEqual(operatorOutpoints, advance.operatorInputs))
            fail(`advance ${advance.id}: persisted operator funding mismatch`);
        source = exactBase64(tagged.source.graph.arkTx);
        serverUnrollScript = tagged.source.serverUnrollScript;
        units = tagged.assetUnits;
    } else {
        const envelope = decodeLockupEnvelope(advance.unsignedLockupTx);
        let operatorFunding: ReturnType<typeof fundingInputFromWire>[];
        try {
            operatorFunding = envelope.operatorInputs.map((input) => fundingInputFromWire(input));
        } catch {
            return fail(`advance ${advance.id}: persisted operator funding is malformed`);
        }
        const operatorOutpoints = operatorFunding.map(({ txid, vout }) => ({ txid, vout }));
        if (!isDeepStrictEqual(operatorOutpoints, advance.operatorInputs))
            fail(`advance ${advance.id}: persisted operator funding mismatch`);
        if (
            envelope.unsignedTxId !== advance.unsignedLockupId ||
            envelope.covenantOutputIndex !== outpoint.vout
        )
            fail(`advance ${advance.id}: persisted lockup commitments are inconsistent`);
        source = exactBase64(envelope.arkTx);
        const sourceCheckpoints = envelope.checkpoints.map(exactBase64);
        if (unsignedGraphId(source, sourceCheckpoints) !== envelope.unsignedTxId)
            fail(`advance ${advance.id}: persisted unsigned graph id mismatch`);
        serverUnrollScript = envelope.serverUnrollScript;
        units = envelope.assetUnits === undefined ? undefined : BigInt(envelope.assetUnits);
        const operatorChange =
            operatorFunding.reduce((sum, input) => sum + input.value, 0n) -
            advance.topup -
            (senderPaysSatsFare({ fare: advance.fare, satsFarePayer: envelope.satsFarePayer })
                ? 0n
                : fareHosting);
        farePayout = operatorPayoutSats(
            fareHosting,
            operatorChange,
            payoutPkScript(advance.operatorKey, fareHosting, advance.dust),
            payoutPkScript(
                VtxoScript.decode(operatorFunding[0]!.tapTree).tweakedPublicKey,
                operatorChange,
                advance.dust,
            ),
        );
    }
    if (source.id !== outpoint.txid || source.outputsLength <= outpoint.vout)
        fail(`advance ${advance.id}: covenant outpoint differs from the lockup graph`);
    const script = covenantScript(advance, config);
    const lockup = lockupSats(script.options.params);
    const sourceOutput = source.getOutput(outpoint.vout);
    if (
        sourceOutput.amount !== lockup ||
        !sourceOutput.script ||
        !sameBytes(sourceOutput.script, script.pkScript) ||
        script.address(config.addressHrp, config.serverPubkey).encode() !== advance.covenantAddress
    )
        fail(`advance ${advance.id}: persisted covenant script or value mismatch`);

    if (tagged.kind === "direct" && fareHosting > 0n) {
        const fareOutput = source.outputsLength > 1 ? source.getOutput(1) : undefined;
        if (
            !fareOutput ||
            fareOutput.amount !== farePayout ||
            !fareOutput.script ||
            !sameBytes(
                fareOutput.script,
                payoutPkScript(advance.operatorKey, farePayout, advance.dust),
            )
        )
            fail(`advance ${advance.id}: persisted fare output mismatch`);
    }

    const id = assetId(advance);
    if ((id === undefined) !== (units === undefined) || (units !== undefined && units <= 0n))
        fail(`advance ${advance.id}: persisted covenant asset facts mismatch`);
    let sourceHoldings: { id: string; amount: bigint }[];
    try {
        const packet = assetPacketOf(source);
        sourceHoldings = holdingsAt(packet, outpoint.vout);
        if (
            tagged.kind === "direct" &&
            advance.fare.currency === "asset" &&
            advance.fare.units > 0n
        ) {
            const fareId = AssetId.create(
                hex.encode(Uint8Array.from(advance.fare.assetId.txid).reverse()),
                advance.fare.assetId.groupIndex,
            ).toString();
            const fareOutputs =
                packet?.groups
                    .filter((group) => group.assetId?.toString() === fareId)
                    .flatMap((group) => group.outputs.filter((output) => output.vout === 1)) ?? [];
            if (fareOutputs.length !== 1 || fareOutputs[0]!.amount !== advance.fare.units)
                fail(`advance ${advance.id}: persisted asset fare mismatch`);
        }
    } catch {
        return fail(`advance ${advance.id}: lockup asset extension is malformed`);
    }
    if (
        sourceHoldings.length !== (id ? 1 : 0) ||
        (id !== undefined && (sourceHoldings[0]!.id !== id || sourceHoldings[0]!.amount !== units))
    )
        fail(`advance ${advance.id}: lockup asset holdings differ from persisted facts`);
    let coin = { outpoint, prevTx: source.toBytes() };
    if (renewed) {
        if (!renewedSource) fail(`advance ${advance.id}: renewed covenant source is missing`);
        // arkd hashes these exact bytes against the outpoint it spends.
        if (txidOf(renewedSource) !== current.txid)
            fail(`advance ${advance.id}: renewed covenant source is not the successor's`);
        const successor = Transaction.fromRaw(renewedSource);
        const output =
            current.vout < successor.outputsLength ? successor.getOutput(current.vout) : undefined;
        if (
            output?.amount !== lockup ||
            !output.script ||
            !sameBytes(output.script, script.pkScript)
        )
            fail(`advance ${advance.id}: renewed covenant script or value mismatch`);
        if (!isDeepStrictEqual(holdingsAt(assetPacketOf(successor), current.vout), sourceHoldings))
            fail(`advance ${advance.id}: renewed covenant asset holdings mismatch`);
        coin = { outpoint: current, prevTx: renewedSource };
    }
    const sourceAssets =
        id && units
            ? Packet.create([
                  AssetGroup.create(
                      AssetId.fromString(id),
                      null,
                      [],
                      [AssetOutput.create(coin.outpoint.vout, units)],
                      [],
                  ),
              ])
            : undefined;
    const transferAssets =
        id && units
            ? Packet.create([
                  AssetGroup.create(
                      AssetId.fromString(id),
                      null,
                      [AssetInput.create(0, units)],
                      [AssetOutput.create(0, units)],
                      [],
                  ),
              ])
            : undefined;
    const input = covenantSpendInput(
        script,
        Leaf.Recovery,
        coin.outpoint,
        lockup,
        sourceAssets?.serialize(),
    );
    const extension = Extension.create([
        ...(transferAssets ? [transferAssets] : []),
        EmulatorPacket.create([{ vin: 0, script: script.covenant.reclaim }]),
    ]).txOut();
    // reclaimWhole pays the whole lockup to the operator; what is owed back to
    // the recovery owner is recorded in custody, not in an output here.
    const outputs = [
        { amount: lockup, script: payoutPkScript(advance.operatorKey, lockup, advance.dust) },
        extension,
    ];
    let unroll: CSVMultisigTapscript.Type;
    try {
        unroll = CSVMultisigTapscript.decode(hex.decode(serverUnrollScript));
    } catch {
        return fail(`advance ${advance.id}: server unroll script is malformed`);
    }
    const selectedScript = scriptFromTapLeafScript(input.tapLeafScript);
    const checkpointTree = new VtxoScript([unroll.script, selectedScript]);
    const checkpoint = new Transaction({ version: 3, lockTime: Number(advance.locktime) });
    checkpoint.addInput({
        txid: input.txid,
        index: input.vout,
        sequence: 0xfffffffe,
        witnessUtxo: { amount: input.value, script: script.pkScript },
        tapLeafScript: [input.tapLeafScript],
    });
    setArkPsbtField(checkpoint, 0, VtxoTaprootTree, input.tapTree);
    checkpoint.addOutput({ amount: input.value, script: checkpointTree.pkScript });
    checkpoint.addOutput(P2A);
    const ark = new Transaction({ version: 3, lockTime: Number(advance.locktime) });
    ark.addInput({
        txid: checkpoint.id,
        index: 0,
        sequence: 0xfffffffe,
        witnessUtxo: { amount: input.value, script: checkpointTree.pkScript },
        tapLeafScript: [checkpointTree.findLeaf(hex.encode(selectedScript))],
    });
    setArkPsbtField(ark, 0, VtxoTaprootTree, checkpointTree.encode());
    setArkPsbtField(ark, 0, PrevArkTxField, coin.prevTx);
    setArkPsbtField(ark, 0, OperatorKeyTweak, input.operatorKeyTweaks);
    outputs.forEach((output) => ark.addOutput(output));
    ark.addOutput(P2A);
    const arkTx = base64.encode(ark.toPSBT());
    const checkpoints = [base64.encode(checkpoint.toPSBT())];
    return {
        arkTx,
        checkpoints,
        digest: recoveryDigest(arkTx, checkpoints),
        expectedTxid: ark.id,
    };
}

/** `renewedSource` is the raw transaction that created a renewed covenant's current coin. */
export function buildRecoveryIntent(
    advance: Advance,
    config: RuntimeConfig,
    renewedSource?: Uint8Array,
): RecoveryIntent {
    try {
        return buildRecoveryIntentUnchecked(advance, config, renewedSource);
    } catch (cause) {
        if (cause instanceof RecoveryArtifactError) throw cause;
        return fail(`advance ${advance.id}: persisted recovery graph is malformed`);
    }
}

function persistedIntent(advance: Advance, config: RuntimeConfig): RecoveryIntent {
    if (
        !advance.recoveryGraphDigest ||
        !advance.recoveryExpectedTxid ||
        !advance.recoveryPreparedArkTx ||
        !advance.recoveryPreparedCheckpoints
    )
        fail(`advance ${advance.id}: prepared recovery artifacts are missing`);
    const intent = {
        digest: advance.recoveryGraphDigest,
        expectedTxid: advance.recoveryExpectedTxid,
        arkTx: advance.recoveryPreparedArkTx,
        checkpoints: advance.recoveryPreparedCheckpoints,
    };
    if (intent.digest !== recoveryDigest(intent.arkTx, intent.checkpoints))
        fail(`advance ${advance.id}: prepared recovery digest mismatch`);
    let prevTx: Uint8Array | undefined;
    try {
        prevTx = getArkPsbtFields(exactBase64(intent.arkTx), 0, PrevArkTxField)[0];
    } catch {
        return fail(`advance ${advance.id}: prepared recovery graph is malformed`);
    }
    const exact = buildRecoveryIntent(advance, config, prevTx);
    if (
        intent.expectedTxid !== exact.expectedTxid ||
        intent.arkTx !== exact.arkTx ||
        !isDeepStrictEqual(intent.checkpoints, exact.checkpoints)
    )
        fail(`advance ${advance.id}: prepared recovery graph drifted from persisted facts`);
    return intent;
}

const unsignedCopy = (tx: Transaction): Transaction => {
    const copy = Transaction.fromPSBT(tx.toPSBT());
    for (let index = 0; index < copy.inputsLength; index++)
        copy.updateInput(index, { tapScriptSig: undefined });
    return copy;
};

function validateSignedTransaction(
    signed: Transaction,
    prepared: Transaction,
    signers: Uint8Array[],
    label: string,
): void {
    if (!sameBytes(unsignedCopy(signed).toPSBT(), unsignedCopy(prepared).toPSBT()))
        fail(`${label} changed the prepared recovery graph`);
    try {
        assertAllowedSighashTypes(signed, [0]);
    } catch {
        return fail(`${label} carries a non-default signature`);
    }
    const signatures = signed.getInput(0).tapScriptSig ?? [];
    const expected = new Set(signers.map(hex.encode));
    if (
        signatures.length !== expected.size ||
        signatures.some(
            ([metadata, signature]) =>
                signature.length !== 64 || !expected.has(hex.encode(metadata.pubKey)),
        ) ||
        new Set(signatures.map(([metadata]) => hex.encode(metadata.pubKey))).size !== expected.size
    )
        fail(`${label} signer set mismatch`);
    try {
        verifyTapscriptSignatures(signed, 0, [...expected], [], [0]);
    } catch {
        return fail(`${label} signature verification failed`);
    }
}

function validateRecoveryResponse(
    advance: Advance,
    intent: RecoveryIntent,
    response: SubmittedGraph,
    config: RuntimeConfig,
): void {
    if (
        !response ||
        typeof response.signedArkTx !== "string" ||
        !Array.isArray(response.signedCheckpointTxs) ||
        response.signedCheckpointTxs.length !== intent.checkpoints.length
    )
        fail(`advance ${advance.id}: arkd returned a malformed recovery graph`);
    let signedArk: Transaction;
    let signedCheckpoints: Transaction[];
    try {
        signedArk = exactBase64(response.signedArkTx);
        signedCheckpoints = response.signedCheckpointTxs.map(exactBase64);
    } catch {
        return fail(`advance ${advance.id}: arkd returned malformed recovery PSBTs`);
    }
    if (signedArk.id !== intent.expectedTxid)
        fail(`advance ${advance.id}: arkd recovery txid mismatch`);
    const script = covenantScript(advance, config);
    const signers = CLTVMultisigTapscript.decode(script.scripts[Leaf.Recovery]).params.pubkeys;
    validateSignedTransaction(signedArk, exactBase64(intent.arkTx), signers, "recovery Arkade tx");
    signedCheckpoints.forEach((checkpoint, index) =>
        validateSignedTransaction(
            checkpoint,
            exactBase64(intent.checkpoints[index]!),
            signers,
            `recovery checkpoint ${index}`,
        ),
    );
}

type RecoveryStore = Pick<
    AdvanceRepository,
    | "get"
    | "recordRecoveryPreparationFailure"
    | "claimRecoveryLease"
    | "renewRecoveryLease"
    | "recordRecoveryResponded"
    | "recordRecoveryResponse"
    | "recordRecoveryAttemptFailure"
    | "recordPermanentRecoveryFailure"
>;

class RecoveryLeaseLostError extends Error {}

export function createRecoveryRunner(deps: {
    advances: RecoveryStore;
    ark: Pick<ArkProvider, "submitTx" | "finalizeTx">;
    indexer: PrevTxSource & Pick<IndexerProvider, "getVtxos">;
    config: RuntimeConfig;
    workerId: string;
    now(): number;
    leaseSeconds: number;
    backoffSeconds: number;
    maxBackoffSeconds?: number;
}) {
    let stopped = false;
    const timers = new Set<ReturnType<typeof setInterval>>();
    return {
        async recover(input: Advance): Promise<RecoverySubmission | undefined> {
            if (stopped) return undefined;
            const latest = deps.advances.get(input.id) ?? input;
            if (latest.state === "recovering" && latest.recoveryPhase === "submitted") {
                if (
                    !latest.recoveryTxid ||
                    latest.recoverySubmittedAt === undefined ||
                    !latest.recoveryResponseArkTx ||
                    !latest.recoveryResponseCheckpoints
                )
                    fail(`advance ${latest.id}: submitted recovery artifacts are missing`);
                const intent = persistedIntent(latest, deps.config);
                if (latest.recoveryTxid !== intent.expectedTxid)
                    fail(`advance ${latest.id}: submitted recovery txid differs from intent`);
                validateRecoveryResponse(
                    latest,
                    intent,
                    {
                        signedArkTx: latest.recoveryResponseArkTx,
                        signedCheckpointTxs: latest.recoveryResponseCheckpoints,
                    },
                    deps.config,
                );
                return {
                    txid: latest.recoveryTxid,
                    submittedAt: latest.recoverySubmittedAt,
                    alreadyKnown: true,
                };
            }
            let prepared: RecoveryIntent | undefined;
            if (latest.state === "locked") {
                // Fetched before the try: an unreachable indexer leaves the row locked for retry.
                const at = latest.renewals ? latest.outpoint : undefined;
                const renewedSource = at
                    ? await renewedCovenantSource(at, deps.indexer)
                    : undefined;
                try {
                    prepared = buildRecoveryIntent(latest, deps.config, renewedSource);
                } catch (cause) {
                    if (cause instanceof RecoveryArtifactError)
                        deps.advances.recordRecoveryPreparationFailure(
                            latest.id,
                            cause.code,
                            sanitizeOperationalError(cause, "recovery preparation failed"),
                            deps.now(),
                        );
                    throw cause;
                }
            }
            const token = randomUUID();
            const started = deps.now();
            const advance = deps.advances.claimRecoveryLease(
                latest.id,
                deps.workerId,
                token,
                started,
                started + deps.leaseSeconds,
                prepared,
            );
            if (!advance) return undefined;
            const renew = (): boolean =>
                !stopped &&
                deps.advances.renewRecoveryLease(
                    advance!.id,
                    deps.workerId,
                    token,
                    deps.now(),
                    deps.now() + deps.leaseSeconds,
                );
            let lost = false;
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
            timers.add(timer);
            try {
                const intent = persistedIntent(advance, deps.config);
                if (!renew()) throw new RecoveryLeaseLostError();
                let response: SubmittedGraph;
                if (advance.recoveryPhase === "responded") {
                    response = {
                        signedArkTx: advance.recoveryResponseArkTx!,
                        signedCheckpointTxs: advance.recoveryResponseCheckpoints!,
                    };
                    validateRecoveryResponse(advance, intent, response, deps.config);
                } else {
                    let answered = false;
                    const ark = {
                        submitTx: (arkTx: string, checkpoints: string[]) =>
                            deps.ark.submitTx(arkTx, checkpoints).then((reply) => {
                                answered = true;
                                return reply;
                            }),
                    };
                    response = await submitToOperator(ark, intent.arkTx, intent.checkpoints).catch(
                        (cause: unknown) => {
                            if (answered && (stopped || lost || !renew()))
                                throw new RecoveryLeaseLostError();
                            // An answer that fails verification is as deterministic as a bad graph.
                            if (answered)
                                throw new RecoveryArtifactError(
                                    `advance ${advance.id}: arkd's recovery answer does not verify`,
                                    { cause },
                                );
                            throw isDuplicatedOffchainTx(cause)
                                ? new RecoveryResponseLostError(
                                      `arkd holds recovery ${intent.expectedTxid} unfinalized and its signed checkpoints were lost`,
                                      { cause },
                                  )
                                : cause;
                        },
                    );
                    if (stopped || lost || !renew()) throw new RecoveryLeaseLostError();
                    validateRecoveryResponse(advance, intent, response, deps.config);
                    if (
                        !deps.advances.recordRecoveryResponded(
                            advance.id,
                            deps.workerId,
                            token,
                            response.signedArkTx,
                            response.signedCheckpointTxs,
                            deps.now(),
                        )
                    )
                        throw new RecoveryLeaseLostError();
                }
                await deps.ark
                    .finalizeTx(intent.expectedTxid, response.signedCheckpointTxs)
                    .catch(async (cause: unknown) => {
                        // A finalize whose answer was lost: arkd creates the output only once final.
                        const { vtxos } = await deps.indexer.getVtxos({
                            outpoints: [{ txid: intent.expectedTxid, vout: 0 }],
                        });
                        if (!vtxos.length) throw cause;
                    });
                if (stopped || lost || !renew()) throw new RecoveryLeaseLostError();
                const submittedAt = deps.now();
                if (
                    !deps.advances.recordRecoveryResponse(
                        advance.id,
                        deps.workerId,
                        token,
                        intent.expectedTxid,
                        response.signedArkTx,
                        response.signedCheckpointTxs,
                        submittedAt,
                    )
                )
                    throw new RecoveryLeaseLostError();
                return { txid: intent.expectedTxid, submittedAt, alreadyKnown: false };
            } catch (cause) {
                if (stopped || cause instanceof RecoveryLeaseLostError) return undefined;
                const at = deps.now();
                if (cause instanceof RecoveryArtifactError) {
                    deps.advances.recordPermanentRecoveryFailure(
                        advance.id,
                        deps.workerId,
                        token,
                        cause.code,
                        sanitizeOperationalError(cause, "recovery validation failed"),
                        at,
                    );
                } else {
                    const exponent = Math.min(30, advance.recoveryAttempts ?? 0);
                    const maximum = deps.maxBackoffSeconds ?? deps.backoffSeconds * 32;
                    const delay = Math.min(maximum, deps.backoffSeconds * 2 ** exponent);
                    const lostResponse = cause instanceof RecoveryResponseLostError;
                    deps.advances.recordRecoveryAttemptFailure(
                        advance.id,
                        deps.workerId,
                        token,
                        lostResponse ? cause.code : "recovery_submission_ambiguous",
                        lostResponse
                            ? cause.message
                            : "arkd recovery submission failed; exact graph retained for retry",
                        at,
                        at + delay,
                    );
                }
                throw cause;
            } finally {
                clearInterval(timer);
                timers.delete(timer);
            }
        },
        stop(): void {
            stopped = true;
            for (const timer of timers) clearInterval(timer);
            timers.clear();
        },
    };
}
