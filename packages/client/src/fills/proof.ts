import { base64, hex } from "@scure/base";
import { getArkPsbtFields, Transaction, VtxoTaprootTree } from "@arkade-os/sdk";
import { verifyCarrierFillPlan } from "./rebuild";
import { canonicalDecimal, decodeCarrierAttemptInputs } from "./quote";
import { CarrierReplayUnsentError, refuseNeverSubmitted } from "./fill";
import { encodeTaxiAttempt } from "./attempt";
import { deadlined, messageOf, outpointKey, sameVtxoTaprootTrees } from "./util";
import type {
    CarrierPinLedger,
    CarrierOutpoint,
    TaxiAttempt,
    TaxiAttemptStore,
    TaxiCarrierReconcileOutcome,
    TaxiCarrierObserver,
    TaxiChainReader,
    TaxiChainVtxo,
    TaxiFillRow,
    TaxiJsonObject,
    TaxiJsonValue,
} from "./types";
import {
    assertAssetPayouts,
    assertSolverSatsFloor,
    solverSatsFlow,
    type TaxiAuthorisedSats,
} from "./rebuild";

export type CarrierSpentVtxo = TaxiChainVtxo;
export type CarrierChainReader = TaxiChainReader;

export interface CarrierProofStore extends Partial<
    Pick<TaxiAttemptStore, "refuseCancelledCarrierAttempt">
> {
    readCarrierAttempt(id: string): Promise<TaxiAttempt | null>;
    settleCarrierAttempt(id: string, expected: TaxiAttempt, fillTxid: string): Promise<boolean>;
    refuseNeverSubmittedCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean>;
    refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean>;
}

export interface TaxiCarrierProofDeps {
    store: CarrierProofStore;
    chain: CarrierChainReader;
    pins: CarrierPinLedger;
    cancel: (row: TaxiFillRow, attempt: TaxiAttempt) => Promise<TaxiCarrierReconcileOutcome>;
    resubmit?: (row: TaxiFillRow, attempt: TaxiAttempt) => Promise<void>;
    unanswered?: Set<string>;
}

export interface CarrierFillProof {
    txid: string;
    depositCheckpointTxid: string;
}

const CANONICAL_TXID = /^[0-9a-f]{64}$/;

const outpointOf = (value: TaxiJsonValue | undefined, label: string): CarrierOutpoint => {
    const raw = value as { txid?: unknown; vout?: unknown } | undefined;
    if (typeof raw?.txid !== "string" || !CANONICAL_TXID.test(raw.txid))
        throw new Error(`${label}: no canonical txid`);
    if (!Number.isInteger(raw.vout) || (raw.vout as number) < 0)
        throw new Error(`${label}: no canonical vout`);
    return { txid: raw.txid, vout: raw.vout as number };
};

export const stringField = (value: TaxiJsonValue | undefined, label: string): string => {
    if (typeof value !== "string" || value.length === 0)
        throw new Error(`${label} is not recorded`);
    return value;
};

const satsField = (value: TaxiJsonValue | undefined, label: string): bigint =>
    canonicalDecimal(stringField(value, label), label);

interface BoundGraph {
    arkTx: string;
    checkpoints: string[];
    graphId: string;
    inputOwners: (string | null)[];
}

const boundGraphOf = (attempt: TaxiAttempt, label: string): BoundGraph => {
    const raw = attempt.binding?.graph as TaxiJsonObject | undefined;
    if (raw === undefined) throw new Error(`${label} has no bound graph to reconcile against`);
    const checkpoints = raw.checkpoints;
    const owners = raw.input_owners;
    if (!Array.isArray(checkpoints) || !Array.isArray(owners))
        throw new Error(`${label} bound graph is malformed`);
    const graph: BoundGraph = {
        arkTx: stringField(raw.ark_tx, `${label} bound graph transaction`),
        checkpoints: checkpoints.map((entry, i) =>
            stringField(entry, `${label} bound graph checkpoint ${i}`),
        ),
        graphId: stringField(raw.id, `${label} bound graph id`),
        inputOwners: owners.map((owner) =>
            owner === null ? null : stringField(owner, `${label} bound graph owner`),
        ),
    };
    if (!verifyCarrierFillPlan(graph))
        throw new Error(`${label} bound graph does not hash to the id beside it`);
    return graph;
};

export const carrierFillIds = (attempt: TaxiAttempt, label: string): ReadonlySet<string> => {
    const graph = boundGraphOf(attempt, label);
    return new Set(
        [graph.arkTx, ...graph.checkpoints].map(
            (psbt) => Transaction.fromPSBT(base64.decode(psbt)).id,
        ),
    );
};

const reconstruct = (row: TaxiFillRow, attempt: TaxiAttempt, label: string) => {
    const graph = boundGraphOf(attempt, label);
    const finalTx = Transaction.fromPSBT(base64.decode(graph.arkTx));
    const checkpoints = graph.checkpoints.map((psbt) => Transaction.fromPSBT(base64.decode(psbt)));
    const checkpointTxids = checkpoints.map((tx) => tx.id);

    if (finalTx.inputsLength !== checkpoints.length) {
        throw new Error(
            `${label} spends ${finalTx.inputsLength} inputs over ${checkpoints.length} checkpoints`,
        );
    }
    checkpointTxids.forEach((txid, i) => {
        const spent = finalTx.getInput(i);
        if (spent.txid === undefined || hex.encode(spent.txid) !== txid || spent.index !== 0) {
            throw new Error(`${label} input ${i} does not spend checkpoint ${txid}:0`);
        }
    });

    const spends = checkpoints.map((tx) => {
        const input = tx.getInput(0);
        return `${input.txid === undefined ? "" : hex.encode(input.txid)}:${String(input.index)}`;
    });
    const deposit = outpointOf(attempt.snapshot.deposit, `${label} snapshot deposit`);
    const depositIndex = spends.indexOf(`${deposit.txid}:${deposit.vout}`);
    if (depositIndex < 0 || graph.inputOwners[depositIndex] !== null) {
        throw new Error(
            `${label} bound graph spends no offer deposit at ${deposit.txid}:${deposit.vout}`,
        );
    }
    const selected = decodeCarrierAttemptInputs(attempt.snapshot, row.id).map(
        (coin) => `${coin.txid}:${coin.vout}`,
    );
    const owned = graph.inputOwners.flatMap((owner, i) => (owner === "solver" ? [spends[i]!] : []));
    if (owned.join(",") !== selected.join(",")) {
        throw new Error(
            `${label} bound graph spends solver inputs ${owned.join(",")}, not the ${selected.join(",")} it pinned`,
        );
    }

    const authorised: TaxiAuthorisedSats = {
        physicalSats: satsField(attempt.snapshot.physical_sats, `${label} snapshot physical sats`),
        contributionSats: satsField(
            attempt.snapshot.contribution_sats,
            `${label} snapshot contribution sats`,
        ),
        maxFareSats: satsField(attempt.snapshot.max_fare_sats, `${label} snapshot max fare sats`),
    };
    const receiver = finalTx.getOutput(0);
    if (
        receiver?.script === undefined ||
        hex.encode(receiver.script) !== row.makerPkScript.toLowerCase()
    ) {
        throw new Error(`${label} bound graph output 0 does not pay the maker the row named`);
    }
    if (receiver.amount !== authorised.physicalSats) {
        throw new Error(
            `${label} bound graph carries the maker ${receiver.amount} sats, not the authorised ${authorised.physicalSats}`,
        );
    }
    const proceeds = stringField(
        attempt.snapshot.proceeds_script,
        `${label} snapshot proceeds script`,
    ).toLowerCase();
    const outputs = Array.from({ length: finalTx.outputsLength }, (_, i) => finalTx.getOutput(i));
    if (
        !outputs.some(
            (output) => output?.script !== undefined && hex.encode(output.script) === proceeds,
        )
    ) {
        throw new Error(`${label} bound graph pays the solver proceeds nowhere`);
    }
    assertSolverSatsFloor(
        solverSatsFlow(
            finalTx,
            checkpoints,
            graph.inputOwners,
            depositIndex,
            hex.decode(proceeds),
            `${label} bound graph`,
        ),
        authorised,
        `${label} bound graph`,
    );
    if (row.toAssetId === null)
        throw new Error(`${label} reconciles a recycle row that names no asset leg`);
    assertAssetPayouts(finalTx, proceeds, row, `${label} bound graph`);

    return { finalTx, txid: finalTx.id, checkpoints, checkpointTxids, depositIndex, deposit };
};

const readDelivery = async <T>(read: () => Promise<T>) => {
    try {
        return await read();
    } catch (readError) {
        return { readError };
    }
};

const proveCarrierFill = async (
    row: TaxiFillRow,
    attempt: TaxiAttempt,
    chain: CarrierChainReader,
): Promise<CarrierFillProof | { readError: unknown } | null> => {
    const label = `carrier fill ${row.id}`;
    const built = reconstruct(row, attempt, label);
    const depositCheckpointTxid = built.checkpointTxids[built.depositIndex]!;

    const deposit = await readDelivery(() => chain.getVtxos({ outpoints: [built.deposit] }));
    if ("readError" in deposit) return deposit;
    const funded = deposit.vtxos.find(
        (vtxo) => vtxo.txid === built.deposit.txid && vtxo.vout === built.deposit.vout,
    );
    const spends = [funded?.spentBy, funded?.arkTxId, funded?.settledBy].filter(
        (id): id is string => !!id,
    );
    if (spends.length === 0) return null;
    if (!spends.some((id) => id === depositCheckpointTxid || id === built.txid)) return null;

    const wanted = [depositCheckpointTxid, built.txid];
    const graph = await readDelivery(() => chain.getVirtualTxs([...wanted]));
    if ("readError" in graph) return graph;
    const served = new Map<string, Transaction>();
    for (const raw of graph.txs) {
        try {
            const tx = Transaction.fromPSBT(base64.decode(raw));
            served.set(tx.id, tx);
        } catch {
            /* an unparseable answer is one fewer piece of evidence, not a verdict */
        }
    }
    const expected = new Map<string, Transaction>([
        [depositCheckpointTxid, built.checkpoints[built.depositIndex]!],
        [built.txid, built.finalTx],
    ]);
    for (const id of wanted) {
        const onChain = served.get(id);
        if (onChain === undefined) return null;
        assertSameSpendCommitment(onChain, expected.get(id)!, `${label} transaction ${id}`);
    }
    const paid = await readDelivery(() =>
        chain.getVtxos({ outpoints: [{ txid: built.txid, vout: 0 }] }),
    );
    if ("readError" in paid) return paid;
    if (!paid.vtxos.some((vtxo) => vtxo.txid === built.txid && vtxo.vout === 0)) return null;
    return { txid: built.txid, depositCheckpointTxid };
};

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
    a === undefined || b === undefined ? a === b : hex.encode(a) === hex.encode(b);

const tapLeavesOf = (tx: Transaction, at: number): readonly string[] =>
    (tx.getInput(at).tapLeafScript ?? [])
        .map(
            ([control, script]) =>
                `${control.version}:${hex.encode(control.internalKey)}:${control.merklePath.map(hex.encode).join("/")}:${hex.encode(script)}`,
        )
        .sort();

const sameOrAbsent = (got: readonly string[], want: readonly string[]): boolean =>
    got.length === 0 || got.join(",") === want.join(",");

const assertSameSpendCommitment = (
    candidate: Transaction,
    trusted: Transaction,
    label: string,
): void => {
    const differs = (what: string): never => {
        throw new Error(
            `${label} is served with a different ${what} than the one this solver signed`,
        );
    };
    if (candidate.id !== trusted.id) differs("transaction");
    for (let i = 0; i < trusted.inputsLength; i += 1) {
        const got = candidate.getInput(i);
        const want = trusted.getInput(i);
        if (!sameBytes(got.witnessUtxo?.script, want.witnessUtxo?.script))
            differs(`input ${i} prevout script`);
        if (got.witnessUtxo?.amount !== want.witnessUtxo?.amount)
            differs(`input ${i} prevout value`);
        if (!sameOrAbsent(tapLeavesOf(candidate, i), tapLeavesOf(trusted, i)))
            differs(`input ${i} tap leaves`);
        const trees = (of: Transaction): readonly Uint8Array[] =>
            getArkPsbtFields(of, i, VtxoTaprootTree);
        const observed = trees(candidate);
        if (observed.length > 0 && !sameVtxoTaprootTrees(observed, trees(trusted)))
            differs(`input ${i} taptree`);
    }
};

export interface StoredConflict {
    txid: string;
    arkTx: Transaction;
    arkTxPsbt: string;
    checkpoints: Transaction[];
    checkpointPsbts: string[];
    ids: ReadonlySet<string>;
}

export const storedConflictOf = (
    attempt: TaxiAttempt,
    pinned: readonly CarrierOutpoint[],
    label: string,
): StoredConflict => {
    const raw = attempt.binding?.conflict as TaxiJsonObject | undefined;
    if (
        raw === undefined ||
        !Array.isArray(raw.checkpoints) ||
        !Array.isArray(raw.checkpoint_txids)
    ) {
        throw new Error(`${label} records no conflict spend`);
    }
    const arkTxPsbt = stringField(raw.ark_tx, `${label} conflict transaction`);
    const checkpointPsbts = raw.checkpoints.map((entry, i) =>
        stringField(entry, `${label} conflict checkpoint ${i}`),
    );
    const arkTx = Transaction.fromPSBT(base64.decode(arkTxPsbt));
    const checkpoints = checkpointPsbts.map((psbt) => Transaction.fromPSBT(base64.decode(psbt)));
    if (
        arkTx.id !== raw.txid ||
        checkpoints.map((tx) => tx.id).join() !== raw.checkpoint_txids.join()
    ) {
        throw new Error(`${label} conflict bytes do not hash to the ids recorded beside them`);
    }
    const spends = checkpoints.map((tx) => {
        const input = tx.getInput(0);
        return outpointKey(
            input.txid === undefined ? "" : hex.encode(input.txid),
            input.index ?? -1,
        );
    });
    if (spends.join() !== pinned.map((coin) => outpointKey(coin.txid, coin.vout)).join()) {
        throw new Error(`${label} conflict spends ${spends.join()}, not the inputs it pinned`);
    }
    const links = Array.from({ length: arkTx.inputsLength }, (_, i) => {
        const input = arkTx.getInput(i);
        return outpointKey(
            input.txid === undefined ? "" : hex.encode(input.txid),
            input.index ?? -1,
        );
    });
    if (links.join() !== checkpoints.map((tx) => outpointKey(tx.id, 0)).join()) {
        throw new Error(`${label} conflict does not spend exactly its own checkpoints`);
    }
    const proceeds = stringField(
        attempt.snapshot.proceeds_script,
        `${label} snapshot proceeds script`,
    ).toLowerCase();
    const paid = arkTx.getOutput(0)?.script;
    if (paid === undefined || hex.encode(paid) !== proceeds)
        throw new Error(`${label} conflict does not pay the solver`);
    const ids = new Set([arkTx.id, ...checkpoints.map((tx) => tx.id)]);
    return { txid: arkTx.id, arkTx, arkTxPsbt, checkpoints, checkpointPsbts, ids };
};

export const finalizedOnChain = async (
    chain: TaxiChainReader,
    conflict: StoredConflict,
): Promise<boolean> => {
    const { vtxos } = await chain.getVtxos({ outpoints: [{ txid: conflict.txid, vout: 0 }] });
    return vtxos.some((vtxo) => vtxo.txid === conflict.txid && vtxo.vout === 0);
};

const releaseEveryPin = (pins: CarrierPinLedger, id: string): void => {
    for (const pin of pins.heldFor(id)) pin.release();
};

export const refuseCancelled = async (
    store: Pick<CarrierProofStore, "readCarrierAttempt" | "refuseCancelledCarrierAttempt">,
    pins: CarrierPinLedger,
    id: string,
    attempt: TaxiAttempt,
    txid: string,
): Promise<boolean> => {
    const reason = `not filled: conflict ${txid} spent the inputs the fill needed`;
    try {
        if (!(await store.refuseCancelledCarrierAttempt?.(id, attempt, reason))) return false;
    } catch (error) {
        const saved = await store.readCarrierAttempt(id).catch(() => null);
        if (
            saved?.phase === "cancelled" &&
            encodeTaxiAttempt(saved) === encodeTaxiAttempt({ ...attempt, phase: "cancelled" })
        )
            releaseEveryPin(pins, id);
        throw error;
    }
    releaseEveryPin(pins, id);
    return true;
};

export const createTaxiReceiveCarrierObserver = (
    deps: TaxiCarrierProofDeps,
): TaxiCarrierObserver => {
    const observe = observeWith(deps, new Map<string, string>());
    return {
        reconcile: (row) => observe(row, false),
        observeDelivery: (row) => observe(row, true),
    };
};

const observeWith =
    (deps: TaxiCarrierProofDeps, raised: Map<string, string>) =>
    async (row: TaxiFillRow, proofOnly: boolean): Promise<TaxiCarrierReconcileOutcome> => {
        const forget = (): void => {
            deps.unanswered?.delete(row.id);
            raised.delete(row.id);
        };
        const attempt = await deps.store.readCarrierAttempt(row.id);
        if (proofOnly && attempt?.phase !== "submitting" && attempt?.phase !== "cancelling")
            return { status: "pending" };
        if (attempt === null) {
            const reason =
                "not filled: receive-carrier settlement stopped before preparing an attempt";
            if (await deps.store.refuseUnattemptedCarrierFill(row.id, reason))
                releaseEveryPin(deps.pins, row.id);
            forget();
            return { status: "pending" };
        }
        if (attempt.phase === "settled") {
            const txid = attempt.fillTxid;
            if (txid === undefined)
                throw new Error(`carrier fill ${row.id} is settled against no transaction`);
            releaseEveryPin(deps.pins, row.id);
            forget();
            return { status: "settled", txid };
        }
        if (attempt.phase === "not_submitted" || attempt.phase === "cancelled") {
            releaseEveryPin(deps.pins, row.id);
            forget();
            return { status: "pending" };
        }
        if (attempt.phase !== "submitting" && attempt.phase !== "cancelling") {
            const reason = `not filled: reconciliation found the attempt still '${attempt.phase}', so it never submitted`;
            await refuseNeverSubmitted(deps.store, row.id, attempt, reason, () =>
                releaseEveryPin(deps.pins, row.id),
            );
            forget();
            return { status: "pending" };
        }

        let proof: CarrierFillProof | null;
        let cancellation: string | undefined;
        try {
            const delivery = await proveCarrierFill(row, attempt, deps.chain);
            const unavailable = delivery !== null && "readError" in delivery;
            proof = unavailable ? null : delivery;
            if (
                (proofOnly || unavailable) &&
                proof === null &&
                attempt.phase === "cancelling" &&
                attempt.binding?.conflict !== undefined &&
                deps.store.refuseCancelledCarrierAttempt
            ) {
                const pinned = decodeCarrierAttemptInputs(attempt.snapshot, row.id);
                const conflict = storedConflictOf(attempt, pinned, `carrier conflict ${row.id}`);
                if (await finalizedOnChain(deps.chain, conflict)) cancellation = conflict.txid;
            }
            if (unavailable && cancellation === undefined) throw delivery.readError;
        } catch (error) {
            const message = messageOf(error);
            if (raised.get(row.id) === message) return { status: "pending" };
            raised.set(row.id, message);
            throw error;
        }
        raised.delete(row.id);
        if (proof === null) {
            if (cancellation !== undefined) {
                if (await refuseCancelled(deps.store, deps.pins, row.id, attempt, cancellation))
                    forget();
                return { status: "pending" };
            }
            if (proofOnly) return { status: "pending" };
            if (attempt.phase === "submitting" && deps.resubmit && deps.unanswered?.has(row.id)) {
                try {
                    await deps.resubmit(row, attempt);
                } catch (error) {
                    if (!(error instanceof CarrierReplayUnsentError))
                        deps.unanswered.delete(row.id);
                    throw error;
                }
                deps.unanswered.delete(row.id);
                return { status: "pending" };
            }
            return deps.cancel(row, attempt);
        }
        if (!(await deps.store.settleCarrierAttempt(row.id, attempt, proof.txid)))
            return { status: "pending" };
        releaseEveryPin(deps.pins, row.id);
        forget();
        return { status: "settled", txid: proof.txid };
    };

type Deadline = <T>(call: string, work: Promise<T>) => Promise<T>;

/** Paged readers apply the deadline to each request, before collecting the pages. */
export type CarrierChainSource = CarrierChainReader | ((bound: Deadline) => CarrierChainReader);

export const boundedChain = (chain: CarrierChainSource, timeoutMs: number): CarrierChainReader => {
    const bound: Deadline = (call, work) => deadlined(timeoutMs, call, work);
    if (typeof chain === "function") return chain(bound);
    return {
        getVtxos: (opts) => bound("the indexer getVtxos", chain.getVtxos(opts)),
        getVirtualTxs: (txids) => bound("the indexer getVirtualTxs", chain.getVirtualTxs(txids)),
    };
};

export { CarrierReplayUnsentError, deadlined };
