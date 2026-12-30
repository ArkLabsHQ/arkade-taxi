import { base64, hex } from "@scure/base";
import {
    MultisigTapscript,
    scriptFromTapLeafScript,
    Transaction,
    type Identity,
} from "@arkade-os/sdk";
import { TaxiError } from "../errors";
import { signJointGraphForOwner } from "../joint/jointSigning";
import {
    CARRIER_FILL_MARGIN_SECONDS,
    carrierTaprootEvidence,
    clearsFloor,
    encodeCarrierAttemptInputs,
    type CarrierTaprootEvidence,
} from "./quote";
import { carrierOutputIndex, TAXI_FILL_TEMPLATE, verifyCarrierFillPlan } from "./rebuild";
import { messageOf, outpointKey, startCarrierWrite, usableSatsOf } from "./util";
import type {
    CarrierOutpoint,
    CarrierPin,
    CarrierPinLedger,
    CarrierTaxi,
    CarrierWriteGuard,
    TaxiAttempt,
    TaxiCarrierQuote,
    TaxiCarrierQuoteRequest,
    TaxiCarrierQuotes,
    TaxiCarrierSettleOutcome,
    TaxiCoin,
    TaxiFillBuildRequest,
    TaxiFillGraph,
    TaxiFillRow,
    TaxiJsonObject,
} from "./types";
import type { VerifiedReceiveQuote } from "../receiveQuote";

type Locktime = Readonly<{ kind: "height" | "time"; value: bigint }>;
export interface CarrierAttemptStore extends CarrierWriteGuard {
    readCarrierAttempt(id: string): Promise<TaxiAttempt | null>;
    prepareCarrierAttempt(id: string, snapshot: TaxiJsonObject): Promise<boolean>;
    bindCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        binding: TaxiJsonObject,
    ): Promise<boolean>;
    markCarrierAttemptSubmitting(id: string, expected: TaxiAttempt): Promise<boolean>;
    refuseNeverSubmittedCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean>;
    refuseExpiredCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean>;
    refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean>;
}

export type CarrierFillRebuildRequest = TaxiFillBuildRequest;

export interface CarrierFillSeams {
    rebuild: (request: CarrierFillRebuildRequest) => Promise<TaxiFillGraph>;
    sign: (expected: TaxiFillGraph) => Promise<TaxiFillGraph>;
}

export interface TaxiCarrierSettleDeps {
    store: CarrierAttemptStore;
    taxiFor: (row: TaxiFillRow) => CarrierTaxi;
    resolve: (request: TaxiCarrierQuoteRequest) => Promise<TaxiCarrierQuote>;
    receiveQuote: (request: TaxiCarrierQuoteRequest) => Promise<VerifiedReceiveQuote>;
    coins: () => Promise<readonly TaxiCoin[]>;
    reserved: () => ReadonlySet<string>;
    reserve: (outpoints: readonly CarrierOutpoint[]) => () => void;
    pins: CarrierPinLedger;
    dustSats: bigint;
    offerHex: (row: TaxiFillRow) => string;
    proceedsScript: Uint8Array;
    solverKeys: readonly string[];
    serverKey: () => Uint8Array;
    fill: CarrierFillSeams;
    now: () => number;
    unanswered?: Set<string>;
    fillMarginSeconds?: number;
    requiredContractVersion?: string;
    fillTemplate?: string;
}

const AMBIGUOUS_FILL_CODES: ReadonlySet<string> = new Set([
    "fill_submission_ambiguous",
    "swap_fill_submission_ambiguous",
]);
const answeredAmbiguous = (error: unknown): boolean =>
    error instanceof TaxiError && AMBIGUOUS_FILL_CODES.has(error.code);

const receiveCarrierTaxiOf = (terms: TaxiFillRow["carrierTerms"]) => {
    if (terms?.mode !== "recycle_receiver") return {};
    if (terms.taxiUrl === undefined || terms.taxiKey === undefined) {
        throw new Error("a recycle_receiver carrier names no Taxi to resolve against");
    }
    return { taxi: { url: terms.taxiUrl, operatorKey: terms.taxiKey }, receiverPaid: true };
};

const contributionOf = (coin: TaxiCoin, leg: string | null, dustSats: bigint): bigint => {
    if (leg === null) return BigInt(Math.max(usableSatsOf(coin, Number(dustSats)), 0));
    return (coin.assets ?? [])
        .filter((held) => held.assetId === leg)
        .reduce((total, held) => total + BigInt(held.amount), 0n);
};

export interface CarrierSelectedInput {
    coin: TaxiCoin;
    evidence: CarrierTaprootEvidence;
}

export const selectCarrierInputs = (args: {
    coins: readonly TaxiCoin[];
    reserved: ReadonlySet<string>;
    floor: Locktime;
    dustSats: bigint;
    leg: string | null;
    amount: bigint;
    solverKeys: readonly string[];
    serverKey: Uint8Array;
}): readonly CarrierSelectedInput[] => {
    const eligible = args.coins
        .filter((coin) => !args.reserved.has(outpointKey(coin.txid, coin.vout)))
        .filter((coin) => clearsFloor(coin, args.floor))
        .map((coin) => ({
            coin,
            evidence: carrierTaprootEvidence(coin, args.solverKeys, args.serverKey),
        }))
        .filter((entry): entry is CarrierSelectedInput => entry.evidence !== undefined)
        .filter((entry) => contributionOf(entry.coin, args.leg, args.dustSats) > 0n)
        .sort((a, b) =>
            outpointKey(a.coin.txid, a.coin.vout).localeCompare(
                outpointKey(b.coin.txid, b.coin.vout),
            ),
        );
    const picked: CarrierSelectedInput[] = [];
    let total = 0n;
    for (const entry of eligible) {
        picked.push(entry);
        total += contributionOf(entry.coin, args.leg, args.dustSats);
        if (total >= args.amount) return picked;
    }
    throw new Error(
        `carrier fill inventory holds ${total} of the ${args.amount} it must pay on ${args.leg ?? "sats"}`,
    );
};

const locktimeJson = (floor: Locktime): TaxiJsonObject => ({
    kind: floor.kind,
    value: floor.value.toString(),
});
const sameLocktime = (a: Locktime, b: Locktime): boolean =>
    a.kind === b.kind && a.value === b.value;

const carrierAttemptSnapshotFor = (parts: {
    row: TaxiFillRow;
    quoteId: string;
    quoteExpiresAt: number;
    floor: Locktime;
    inputs: readonly CarrierOutpoint[];
    deposit: CarrierOutpoint;
    offerHex: string;
    taxi: CarrierTaxi;
    proceedsScript: Uint8Array;
    physicalSats: bigint;
    contributionSats: bigint;
    maxFareSats: bigint;
    validUntil: number;
}): TaxiJsonObject => ({
    ...encodeCarrierAttemptInputs(parts.inputs),
    operation: parts.row.id,
    provider: parts.taxi.provider,
    ...(parts.taxi.providerKey === undefined ? {} : { provider_key: parts.taxi.providerKey }),
    offer: parts.offerHex,
    deposit: { txid: parts.deposit.txid, vout: parts.deposit.vout },
    quote: { id: parts.quoteId, expires_at: parts.quoteExpiresAt },
    input_expiry_floor: locktimeJson(parts.floor),
    proceeds_script: hex.encode(parts.proceedsScript),
    physical_sats: parts.physicalSats.toString(),
    contribution_sats: parts.contributionSats.toString(),
    max_fare_sats: parts.maxFareSats.toString(),
    valid_until: parts.validUntil,
});

const psbt = (raw: string): Transaction => Transaction.fromPSBT(base64.decode(raw));

export const carrierFillSigner =
    (identity: Identity, template = TAXI_FILL_TEMPLATE) =>
    async (expected: TaxiFillGraph): Promise<TaxiFillGraph> => {
        const owned = expected.inputOwners.flatMap((owner, inputIndex) =>
            owner === "solver" ? [inputIndex] : [],
        );
        if (owned.length === 0) throw new Error("carrier fill assigns no input to this solver");
        const deposit = expected.inputOwners.indexOf(null);
        if (deposit < 0 || expected.inputOwners.lastIndexOf(null) !== deposit)
            throw new Error("carrier fill needs a single unowned deposit");
        const ark = psbt(expected.arkTx);
        const leaf = ark.getInput(deposit).tapLeafScript;
        const taker = hex.encode(await identity.xOnlyPublicKey());
        if (
            leaf?.length !== 1 ||
            !MultisigTapscript.decode(scriptFromTapLeafScript(leaf[0]!)).params.pubkeys.some(
                (key) => hex.encode(key) === taker,
            )
        ) {
            throw new Error("carrier fill deposit leaf does not name this solver as its taker");
        }
        const [signedArk, signedDeposit] = await Promise.all([
            identity.sign(ark, [deposit]),
            identity.sign(psbt(expected.checkpoints[deposit]!), [0]),
        ]);
        return signJointGraphForOwner({
            expected: {
                ...expected,
                arkTx: base64.encode(signedArk.toPSBT()),
                checkpoints: expected.checkpoints.map((cp, i) =>
                    i === deposit ? base64.encode(signedDeposit.toPSBT()) : cp,
                ),
            },
            owner: "solver",
            template,
            bindings: owned.map((inputIndex) => ({ inputIndex, identity })),
        });
    };

export const createTaxiReceiveCarrierSettler = (
    deps: TaxiCarrierSettleDeps,
): Pick<TaxiCarrierQuotes, "settle"> => {
    const settleOnce = async (row: TaxiFillRow): Promise<TaxiCarrierSettleOutcome> => {
        const terms = row.carrierTerms;
        if (terms?.mode !== "recycle_receiver" || terms.quoteId === undefined) {
            throw new Error(
                `asset rfq swap ${row.id} is not a recycle, so it has no carrier fill to settle`,
            );
        }
        if (row.toAssetId === null) {
            throw new Error(`carrier fill ${row.id} pays no asset leg to recycle a carrier for`);
        }
        const requiredContract = deps.requiredContractVersion;
        if (requiredContract !== undefined && row.contractVersion !== requiredContract) {
            throw new Error(
                `carrier fill ${row.id} was quoted on ${row.contractVersion ?? "the baseline contract"}, and the Taxi fills ${requiredContract} only`,
            );
        }
        if (row.depositTxid === null || row.depositVout === null) {
            throw new Error(`carrier fill ${row.id} records no deposit outpoint to spend`);
        }
        if ((await deps.store.readCarrierAttempt(row.id)) !== null) {
            throw new Error(
                `carrier fill ${row.id} already has an attempt; reconciliation owns it, never a second submit`,
            );
        }
        const offerHex = deps.offerHex(row);
        const taxi = deps.taxiFor(row);
        const request = {
            quoteId: terms.quoteId,
            makerPkScript: row.makerPkScript,
            makerPublicKey: row.makerPublicKey,
            assetId: row.toAssetId,
            now: deps.now(),
            admission: false,
            ...receiveCarrierTaxiOf(terms),
        };
        const quote = await deps.receiveQuote(request);
        const floor = {
            kind: quote.quote.inputExpiryFloor.kind,
            value: BigInt(quote.quote.inputExpiryFloor.value),
        };
        const coins = await deps.coins();
        const serverKey = deps.serverKey();
        const inputs = selectCarrierInputs({
            coins,
            reserved: deps.reserved(),
            floor,
            dustSats: deps.dustSats,
            leg: row.toAssetId,
            amount: row.toAmount,
            solverKeys: deps.solverKeys,
            serverKey,
        });

        const outpoints = inputs.map(({ coin }) => ({ txid: coin.txid, vout: coin.vout }));
        const deposit = { txid: row.depositTxid, vout: row.depositVout };
        const margin = deps.fillMarginSeconds ?? CARRIER_FILL_MARGIN_SECONDS;
        const validUntil = Math.min(
            terms.expiresAt,
            quote.descriptor.expiresAt,
            row.validUntil + margin,
        );
        const snapshot = carrierAttemptSnapshotFor({
            row,
            quoteId: terms.quoteId,
            quoteExpiresAt: terms.expiresAt,
            floor,
            inputs: outpoints,
            deposit,
            offerHex,
            taxi,
            proceedsScript: deps.proceedsScript,
            physicalSats: terms.physicalSats,
            contributionSats: terms.loanSats,
            maxFareSats: terms.serviceFareSats,
            validUntil,
        });

        const pin = deps.pins.adopt(row.id, deps.reserve(outpoints));
        const prepared: TaxiAttempt = { phase: "prepared", snapshot };
        let mayHaveWritten = false;
        let liable = false;
        let expired = false;
        let latched: TaxiAttempt | undefined;
        try {
            mayHaveWritten = true;
            if (!(await deps.store.prepareCarrierAttempt(row.id, snapshot))) {
                mayHaveWritten = false;
                pin.release();
                throw new Error(
                    `carrier fill ${row.id} could not prepare its attempt; the operator was asked nothing`,
                );
            }
            const expected = await deps.fill.rebuild({
                row,
                offerHex,
                inputs: inputs.map(({ coin }) => coin),
                proceedsScript: deps.proceedsScript,
                physicalSats: terms.physicalSats,
                contributionSats: terms.loanSats,
                maxFareSats: terms.serviceFareSats,
                quote,
            });
            const template = deps.fillTemplate ?? TAXI_FILL_TEMPLATE;
            if (!verifyCarrierFillPlan(expected, template)) {
                throw new Error(`carrier fill ${row.id} rebuilt a graph off its own template`);
            }
            const taxiInputIndexes = expected.inputOwners.flatMap((owner, index) =>
                owner === "sponsor" ? [index] : [],
            );
            if (taxiInputIndexes.length === 0)
                throw new Error(`carrier fill ${row.id} names no Taxi input`);
            const graphId = expected.graphId;
            const signed = await deps.fill.sign(expected);
            if (signed.graphId !== graphId || !verifyCarrierFillPlan(signed, template))
                throw new Error(`carrier fill ${row.id} changed during signing`);
            const binding: TaxiJsonObject = {
                operation_id: row.id,
                quote_id: terms.quoteId,
                expires_at: validUntil,
                graph: {
                    id: graphId,
                    ...(template === TAXI_FILL_TEMPLATE ? {} : { template }),
                    ark_tx: signed.arkTx,
                    checkpoints: [...signed.checkpoints],
                    input_owners: [...signed.inputOwners],
                },
            };
            if (!(await deps.store.bindCarrierAttempt(row.id, prepared, binding))) {
                throw new Error(
                    `carrier fill ${row.id} could not bind its graph; nothing has been sent`,
                );
            }

            const current = await deps.resolve({ ...request, now: deps.now() });
            if (!sameLocktime(current.inputExpiryFloor, floor)) {
                throw new Error(
                    `carrier fill ${row.id} pinned an input expiry floor of ${floor.value} and the operator now serves ${current.inputExpiryFloor.value}`,
                );
            }
            if (current.expiresAt < validUntil) {
                throw new Error(
                    `carrier fill ${row.id} is bound until ${validUntil} and the Taxi now serves ${current.expiresAt}`,
                );
            }
            const live = new Map(
                (await deps.coins()).map((coin) => [outpointKey(coin.txid, coin.vout), coin]),
            );
            for (const { coin } of inputs) {
                const fresh = live.get(outpointKey(coin.txid, coin.vout));
                if (fresh === undefined)
                    throw new Error(
                        `carrier fill ${row.id} no longer holds ${coin.txid}:${coin.vout}`,
                    );
                if (!clearsFloor(fresh, floor)) {
                    throw new Error(
                        `carrier fill ${row.id} input ${coin.txid}:${coin.vout} no longer clears its floor`,
                    );
                }
            }
            if (deps.now() >= validUntil) {
                throw new Error(
                    `carrier fill ${row.id} expired before it was sent, at ${validUntil}`,
                );
            }
            const bound: TaxiAttempt = { phase: "quoted", snapshot, binding };
            const submission = storedFillRequest(row, bound);
            if (!(await deps.store.markCarrierAttemptSubmitting(row.id, bound))) {
                throw new Error(
                    `carrier fill ${row.id} could not mark itself submitting; nothing has been sent`,
                );
            }
            liable = true;
            latched = { ...bound, phase: "submitting" };
            await startCarrierWrite(deps.store, row.id, latched, () => {
                if (deps.now() >= submission.validUntil) {
                    expired = true;
                    throw new Error(
                        `carrier fill ${row.id} expired before it was sent, at ${submission.validUntil}`,
                    );
                }
                return taxi.fills.submitFill(submission);
            });
        } catch (error) {
            if (mayHaveWritten && !liable) {
                const cleanup = await releaseIfProvenNeverSubmitted(
                    deps,
                    pin,
                    messageOf(error),
                ).then(
                    () => null,
                    (failure: unknown) => ({ failure }),
                );
                if (cleanup) {
                    throw new AggregateError(
                        [error, cleanup.failure],
                        `${messageOf(error)}; its cleanup also failed: ${messageOf(cleanup.failure)}`,
                        { cause: error },
                    );
                }
            }
            if (expired && latched)
                await resolveExpiredNeverSent(deps, pin, latched, messageOf(error));
            if (liable && !expired && !answeredAmbiguous(error)) deps.unanswered?.add(row.id);
            throw error;
        }
        return { status: "submitted" };
    };
    return {
        settle: async (row) => {
            try {
                return await settleOnce(row);
            } catch (error) {
                const refused = await deps.store
                    .refuseUnattemptedCarrierFill(row.id, `not filled: ${messageOf(error)}`)
                    .catch(() => false);
                if (refused) for (const pin of deps.pins.heldFor(row.id)) pin.release();
                throw error;
            }
        },
    };
};

const resolveExpiredNeverSent = async (
    deps: TaxiCarrierSettleDeps,
    pin: CarrierPin,
    latched: TaxiAttempt,
    reason: string,
): Promise<void> => {
    try {
        if (await deps.store.refuseExpiredCarrierAttempt(pin.id, latched, `not filled: ${reason}`))
            pin.release();
    } catch {
        /* empty */
    }
};

const releaseIfProvenNeverSubmitted = async (
    deps: TaxiCarrierSettleDeps,
    pin: CarrierPin,
    reason: string,
): Promise<void> => {
    const current = await deps.store.readCarrierAttempt(pin.id);
    if (current === null) return pin.release();
    if (current.phase === "not_submitted") return pin.release();
    if (current.phase !== "prepared" && current.phase !== "quoted") return;
    await refuseNeverSubmitted(deps.store, pin.id, current, `not filled: ${reason}`, () =>
        pin.release(),
    );
};

export const storedFillRequest = (
    row: TaxiFillRow,
    attempt: TaxiAttempt | null,
): {
    operationId: string;
    quoteId: string;
    arkTx: string;
    checkpoints: string[];
    taxiInputIndexes: number[];
    covenantOutputIndex: number;
    assetUnits: bigint;
    validUntil: number;
} => {
    const binding = attempt?.binding;
    const graph = binding?.graph as
        { ark_tx?: unknown; checkpoints?: unknown; input_owners?: unknown } | undefined;
    const checkpoints = graph?.checkpoints;
    const owners = graph?.input_owners;
    if (
        typeof binding?.quote_id !== "string" ||
        typeof binding.expires_at !== "number" ||
        typeof graph?.ark_tx !== "string" ||
        !Array.isArray(checkpoints) ||
        !checkpoints.every((checkpoint) => typeof checkpoint === "string") ||
        !Array.isArray(owners)
    ) {
        throw new Error(`carrier fill ${row.id} has no bound graph to send`);
    }
    return {
        operationId: row.id,
        quoteId: binding.quote_id,
        arkTx: graph.ark_tx,
        checkpoints: checkpoints as string[],
        taxiInputIndexes: owners.flatMap((owner, index) => (owner === "sponsor" ? [index] : [])),
        covenantOutputIndex: carrierOutputIndex(
            psbt(graph.ark_tx),
            row.makerPkScript,
            `carrier fill ${row.id}`,
        ),
        assetUnits: row.toAmount,
        validUntil: binding.expires_at,
    };
};

export const refuseNeverSubmitted = async (
    store: Pick<CarrierAttemptStore, "readCarrierAttempt" | "refuseNeverSubmittedCarrierAttempt">,
    id: string,
    attempt: TaxiAttempt,
    reason: string,
    release: () => void,
): Promise<void> => {
    try {
        if (await store.refuseNeverSubmittedCarrierAttempt(id, attempt, reason)) release();
    } catch (error) {
        if ((await store.readCarrierAttempt(id).catch(() => null))?.phase === "not_submitted")
            release();
        throw error;
    }
};

export class CarrierReplayUnsentError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CarrierReplayUnsentError";
    }
}
