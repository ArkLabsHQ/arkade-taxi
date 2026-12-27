import { base64, hex } from "@scure/base";
import {
    assertSubmittedArkTxid,
    buildOffchainTx,
    createAssetPacket,
    Extension,
    Intent,
    matchServerCheckpoints,
    Transaction,
    type ArkProvider,
    type CSVMultisigTapscript,
    type Identity,
    type Recipient,
} from "@arkade-os/sdk";
import { CARRIER_FILL_MARGIN_SECONDS } from "./quote";
import { carrierFillIds, stringField, type CarrierChainReader } from "./proof";
import { deadlined, messageOf, outpointKey } from "./util";
import { carrierTaprootEvidence, decodeCarrierAttemptInputs } from "./quote";
import type {
    CarrierOutpoint,
    CarrierPinLedger,
    TaxiAttempt,
    TaxiCarrierReconcileOutcome,
    TaxiChainReader,
    TaxiCoin,
    TaxiFillRow,
    TaxiJsonObject,
} from "./types";

export const CARRIER_CONFLICT_AFTER_SECONDS = 900;
export const CARRIER_CANCEL_ARK_TIMEOUT_MS = 120_000;

export interface CarrierConflictStore {
    cancelCarrierAttempt(id: string, expected: TaxiAttempt, next: TaxiAttempt): Promise<boolean>;
    refuseCancelledCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean>;
    readCarrierAttempt(id: string): Promise<TaxiAttempt | null>;
}

export type CarrierConflictArk = Pick<ArkProvider, "submitTx" | "finalizeTx" | "getPendingTxs">;

type CarrierConflictWrite = <T>(
    call: string,
    operation: string,
    send: () => Promise<T>,
) => Promise<T>;

export interface CarrierConflictDeps {
    store: CarrierConflictStore;
    chain: CarrierChainReader;
    pins: CarrierPinLedger;
    ark: () => CarrierConflictArk;
    serverUnrollScript: () => CSVMultisigTapscript.Type;
    signer: Pick<Identity, "sign">;
    coins: () => Promise<readonly TaxiCoin[]>;
    solverKeys: readonly string[];
    serverKey: () => Uint8Array;
    now: () => number;
}

type ConflictDeps = CarrierConflictDeps & { write: CarrierConflictWrite };
const PENDING: TaxiCarrierReconcileOutcome = { status: "pending" };

const conflictDeadline = (snapshot: TaxiJsonObject, label: string): number => {
    const deadlines = [
        snapshot.valid_until,
        (snapshot.quote as TaxiJsonObject | undefined)?.expires_at,
    ];
    if (!deadlines.every((value) => Number.isSafeInteger(value))) {
        throw new Error(`${label} snapshot records no deadline to wait out`);
    }
    const [validUntil, quoteExpiry] = deadlines as number[];
    const bounded = Math.min(quoteExpiry!, validUntil! + CARRIER_FILL_MARGIN_SECONDS);
    return Math.max(validUntil!, bounded) + CARRIER_CONFLICT_AFTER_SECONDS;
};

interface StoredConflict {
    txid: string;
    arkTx: Transaction;
    arkTxPsbt: string;
    checkpoints: Transaction[];
    checkpointPsbts: string[];
    ids: ReadonlySet<string>;
}

const storedConflictOf = (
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

type Evidence =
    { kind: "unknown" | "unspent" | "fill" | "conflict" } | { kind: "stuck"; reason: string };

const evidenceOf = async (
    chain: CarrierChainReader,
    pinned: readonly CarrierOutpoint[],
    conflictIds: ReadonlySet<string>,
    fillIds: ReadonlySet<string>,
): Promise<Evidence> => {
    const { vtxos } = await chain.getVtxos({
        outpoints: pinned.map(({ txid, vout }) => ({ txid, vout })),
    });
    const ids = new Set<string>();
    let unknown = false;
    for (const coin of pinned) {
        const seen = vtxos.find((vtxo) => vtxo.txid === coin.txid && vtxo.vout === coin.vout);
        const named = [seen?.spentBy, seen?.arkTxId, seen?.settledBy].filter((id): id is string =>
            Boolean(id),
        );
        if (
            seen === undefined ||
            (named.length === 0 && (seen.isSpent === true || seen.isSwept === true))
        )
            unknown = true;
        for (const id of named) ids.add(id);
    }
    const spenders = [...ids];
    const foreign = spenders.find((id) => !conflictIds.has(id) && !fillIds.has(id));
    if (foreign !== undefined) {
        return {
            kind: "stuck",
            reason: `carrier input spent by ${foreign}, which is neither the fill nor its conflict`,
        };
    }
    const byFill = spenders.some((id) => fillIds.has(id) && !conflictIds.has(id));
    const byConflict = spenders.some((id) => conflictIds.has(id) && !fillIds.has(id));
    if (byFill && byConflict)
        return { kind: "stuck", reason: "carrier inputs spent by both the fill and its conflict" };
    if (unknown) return { kind: "unknown" };
    return { kind: byConflict ? "conflict" : byFill ? "fill" : "unspent" };
};

const refundAssetPacket = (
    funded: readonly {
        assets?: readonly { assetId: string; amount: bigint | string }[];
    }[],
): ReturnType<typeof createAssetPacket> | null => {
    const inputAssets = new Map<number, { assetId: string; amount: bigint }[]>();
    funded.forEach((output, vin) => {
        const assets = (output.assets ?? [])
            .map((entry) => ({ assetId: entry.assetId, amount: BigInt(entry.amount) }))
            .filter((entry) => entry.amount > 0n);
        if (assets.length > 0) inputAssets.set(vin, assets);
    });
    if (inputAssets.size === 0) return null;
    const bucket = new Map<string, bigint>();
    for (const assets of inputAssets.values()) {
        for (const entry of assets)
            bucket.set(entry.assetId, (bucket.get(entry.assetId) ?? 0n) + entry.amount);
    }
    const receivers: Omit<Recipient, "address">[] = [
        { assets: [...bucket].map(([assetId, amount]) => ({ assetId, amount })) },
    ];
    return createAssetPacket(inputAssets, receivers as Recipient[]);
};

const attachExtensionPackets = (
    tx: Transaction,
    packets: Parameters<typeof Extension.create>[0],
): void => {
    const out = Extension.create(packets).txOut();
    const anchorIndex = tx.outputsLength - 1;
    const anchor = tx.getOutput(anchorIndex);
    if (!anchor?.script) throw new Error("transaction has no anchor output to displace");
    tx.updateOutput(anchorIndex, { script: out.script, amount: out.amount });
    tx.addOutput({ script: anchor.script, amount: anchor.amount ?? 0n });
};

const buildConflict = async (
    deps: CarrierConflictDeps,
    attempt: TaxiAttempt,
    pinned: readonly CarrierOutpoint[],
    label: string,
): Promise<TaxiAttempt> => {
    const live = new Map(
        (await deps.coins()).map((coin) => [outpointKey(coin.txid, coin.vout), coin]),
    );
    const serverKey = deps.serverKey();
    const spent = pinned.map(({ txid, vout }) => {
        const coin = live.get(outpointKey(txid, vout));
        const evidence = coin && carrierTaprootEvidence(coin, deps.solverKeys, serverKey);
        if (coin?.forfeitTapLeafScript === undefined || evidence === undefined) {
            throw new Error(
                `${label}: pinned ${txid}:${vout} is unspent but not spendable from here`,
            );
        }
        return { coin, leaf: coin.forfeitTapLeafScript, tapTree: evidence.tapTree };
    });
    const total = spent.reduce((sum, { coin }) => sum + BigInt(coin.value), 0n);
    const proceeds = hex.decode(
        stringField(attempt.snapshot.proceeds_script, `${label} snapshot proceeds script`),
    );
    const { arkTx, checkpoints } = buildOffchainTx(
        spent.map(({ coin, leaf, tapTree }) => ({
            txid: coin.txid,
            vout: coin.vout,
            value: coin.value,
            tapLeafScript: leaf,
            tapTree,
        })),
        [{ script: proceeds, amount: total }],
        deps.serverUnrollScript(),
    );
    const packet = refundAssetPacket(spent.map(({ coin }) => ({ assets: coin.assets })));
    if (packet) attachExtensionPackets(arkTx, [packet]);
    const signed = await deps.signer.sign(
        arkTx,
        spent.map((_, i) => i),
    );
    const conflict: TaxiJsonObject = {
        txid: signed.id,
        ark_tx: base64.encode(signed.toPSBT()),
        checkpoints: checkpoints.map((tx) => base64.encode(tx.toPSBT())),
        checkpoint_txids: checkpoints.map((tx) => tx.id),
    };
    return { ...attempt, phase: "cancelling", binding: { ...attempt.binding, conflict } };
};

const finalizeWith = async (
    deps: ConflictDeps,
    conflict: StoredConflict,
    serverCheckpoints: string[],
    label: string,
): Promise<void> => {
    const matched = matchServerCheckpoints(serverCheckpoints, conflict.checkpoints, label);
    const final = await Promise.all(
        matched.map(async ({ server }) =>
            base64.encode((await deps.signer.sign(server, [0])).toPSBT()),
        ),
    );
    await deps.write(
        `${label}: the finalize of conflict ${conflict.txid}`,
        `finalizeTx:${conflict.txid}`,
        () => deps.ark().finalizeTx(conflict.txid, final),
    );
};

const finalizePending = async (deps: ConflictDeps, conflict: StoredConflict, label: string) => {
    const message: Intent.GetPendingTxMessage = { type: "get-pending-tx", expire_at: 0 };
    const proof = await deps.signer.sign(
        Intent.create(
            message,
            conflict.checkpoints.map((tx) => tx.getInput(0)),
        ),
        Array.from({ length: conflict.checkpoints.length + 1 }, (_, i) => i),
    );
    const held = await deadlined(
        CARRIER_CANCEL_ARK_TIMEOUT_MS,
        `${label}: the pending lookup for conflict ${conflict.txid}`,
        deps.ark().getPendingTxs({ proof: base64.encode(proof.toPSBT()), message }),
    );
    const pending = held.find((tx) => tx.arkTxid === conflict.txid);
    if (pending === undefined) {
        throw new Error(`${label}: arkd accepted ${conflict.txid} but holds no pending copy of it`);
    }
    assertSubmittedArkTxid(pending, conflict.arkTx, label);
    await finalizeWith(deps, conflict, pending.signedCheckpointTxs, label);
    return PENDING;
};

const submitStored = async (deps: ConflictDeps, conflict: StoredConflict, label: string) => {
    let submitted: Awaited<ReturnType<CarrierConflictArk["submitTx"]>>;
    try {
        submitted = await deps.write(
            `${label}: the submit of conflict ${conflict.txid}`,
            `submitTx:${conflict.txid}`,
            () => deps.ark().submitTx(conflict.arkTxPsbt, [...conflict.checkpointPsbts]),
        );
    } catch (error) {
        const text = messageOf(error);
        if (!text.includes(`duplicated offchain tx ${conflict.txid}`)) {
            throw new Error(`${label}: conflict ${conflict.txid}: ${text}`, { cause: error });
        }
        return finalizePending(deps, conflict, label);
    }
    assertSubmittedArkTxid(submitted, conflict.arkTx, label);
    await finalizeWith(deps, conflict, submitted.signedCheckpointTxs, label);
    return PENDING;
};

const finalizedOnChain = async (
    chain: TaxiChainReader,
    conflict: StoredConflict,
): Promise<boolean> => {
    const { vtxos } = await chain.getVtxos({ outpoints: [{ txid: conflict.txid, vout: 0 }] });
    return vtxos.some((vtxo) => vtxo.txid === conflict.txid && vtxo.vout === 0);
};

export const createCarrierConflictCanceller = (config: CarrierConflictDeps) => {
    const outstanding = new Set<string>();
    const write: CarrierConflictWrite = (call, operation, start) => {
        if (outstanding.has(operation))
            return Promise.reject(new Error(`${call} is still outstanding`));
        outstanding.add(operation);
        const work = Promise.resolve().then(start);
        const forget = (): void => void outstanding.delete(operation);
        work.then(forget, forget);
        return deadlined(CARRIER_CANCEL_ARK_TIMEOUT_MS, call, work);
    };
    const deps: ConflictDeps = { ...config, write };
    return async (row: TaxiFillRow, attempt: TaxiAttempt): Promise<TaxiCarrierReconcileOutcome> => {
        const label = `carrier conflict ${row.id}`;
        const pinned = decodeCarrierAttemptInputs(attempt.snapshot, row.id);
        const fillIds = carrierFillIds(attempt, label);

        if (attempt.phase === "submitting") {
            if (deps.now() <= conflictDeadline(attempt.snapshot, label)) return PENDING;
            const seen = await evidenceOf(deps.chain, pinned, new Set(), fillIds);
            if (seen.kind === "stuck") {
                const now = await deps.store.readCarrierAttempt(row.id);
                return now?.phase === "submitting"
                    ? { status: "stuck", reason: seen.reason }
                    : PENDING;
            }
            if (seen.kind !== "unspent") return PENDING;
            const next = await buildConflict(deps, attempt, pinned, label);
            if (!(await deps.store.cancelCarrierAttempt(row.id, attempt, next))) return PENDING;
            return submitStored(deps, storedConflictOf(next, pinned, label), label);
        }
        if (attempt.phase !== "cancelling") {
            throw new Error(`${label} is '${attempt.phase}', which has no conflict to make`);
        }

        const conflict = storedConflictOf(attempt, pinned, label);
        if (await finalizedOnChain(deps.chain, conflict)) {
            const reason = `not filled: conflict ${conflict.txid} spent the inputs the fill needed`;
            const release = (): void => {
                for (const pin of deps.pins.heldFor(row.id)) pin.release();
            };
            try {
                if (await deps.store.refuseCancelledCarrierAttempt(row.id, attempt, reason))
                    release();
            } catch (error) {
                if (
                    (await deps.store.readCarrierAttempt(row.id).catch(() => null))?.phase ===
                    "cancelled"
                )
                    release();
                throw error;
            }
            return PENDING;
        }
        const seen = await evidenceOf(deps.chain, pinned, conflict.ids, fillIds);
        if (seen.kind === "stuck") return { status: "stuck", reason: seen.reason };
        if (seen.kind === "unspent") return submitStored(deps, conflict, label);
        if (seen.kind === "fill" || seen.kind === "unknown") return PENDING;
        return finalizePending(deps, conflict, label);
    };
};
