import type { ArkProvider, CSVMultisigTapscript, Identity, TapLeafScript } from "@arkade-os/sdk";
import type { TaxiClient } from "../client";
import type { VerifiedReceiveQuote } from "../receiveQuote";

export type TaxiJsonValue = null | boolean | number | string | TaxiJsonValue[] | TaxiJsonObject;
export interface TaxiJsonObject {
    [key: string]: TaxiJsonValue;
}

export type TaxiAttemptPhase =
    "prepared" | "quoted" | "submitting" | "settled" | "not_submitted" | "cancelling" | "cancelled";

export interface TaxiAttempt {
    phase: TaxiAttemptPhase;
    snapshot: TaxiJsonObject;
    binding?: TaxiJsonObject;
    fillTxid?: string;
}

export interface TaxiCarrierTerms {
    mode: "purchase" | "recycle_receiver";
    quoteId?: string;
    physicalSats: bigint;
    loanSats: bigint;
    receiptSats: bigint;
    serviceFareSats: bigint;
    pricedSats: bigint;
    expiresAt: number;
    taxiUrl?: string;
    taxiKey?: string;
}

export interface TaxiFillRow {
    id: string;
    rfqId: string;
    pair?: string;
    fromAssetId: string | null;
    fromAmount: bigint;
    toAssetId: string | null;
    toAmount: bigint;
    makerPkScript: string;
    makerPublicKey: string;
    offerPkScript: string;
    offerAddress?: string;
    solverPubkey?: string;
    validUntil: number;
    depositTxid: string | null;
    depositVout: number | null;
    contractVersion: string | null;
    carrierTerms?: TaxiCarrierTerms | null;
    state?: string;
    fillPhase?: string | null;
    fillTxid?: string | null;
    failureReason?: string | null;
}

export interface TaxiAttemptRecord {
    row: TaxiFillRow;
    attempt: TaxiAttempt;
}

export interface TaxiQuarantinedAttempt {
    id: string;
    snapshot: TaxiJsonObject;
    reason: string;
}

export interface CarrierWriteGuard {
    /** Under the park lock, reject an inactive or changed attempt or call start() once. Unlock before awaiting its result. */
    startCarrierWrite?<T>(id: string, expected: TaxiAttempt, start: () => Promise<T>): Promise<T>;
}

export interface TaxiAttemptStore extends CarrierWriteGuard {
    readCarrierAttempt(id: string): Promise<TaxiAttempt | null>;
    prepareCarrierAttempt(id: string, snapshot: TaxiJsonObject): Promise<boolean>;
    bindCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        binding: TaxiJsonObject,
    ): Promise<boolean>;
    markCarrierAttemptSubmitting(id: string, expected: TaxiAttempt): Promise<boolean>;
    settleCarrierAttempt(id: string, expected: TaxiAttempt, fillTxid: string): Promise<boolean>;
    cancelCarrierAttempt(id: string, expected: TaxiAttempt, next: TaxiAttempt): Promise<boolean>;
    refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean>;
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
    refuseCancelledCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean>;
    listUnresolvedCarrierAttempts(): Promise<{
        records: readonly TaxiAttemptRecord[];
        quarantined: readonly TaxiQuarantinedAttempt[];
    }>;
}

export interface TaxiCarrierTrust {
    dustSats: bigint;
    vtxoMinAmount: bigint;
    hrp: string;
    locktimeDomain: "height" | "time";
    inputExpiryMargin: bigint;
}

export interface TaxiCoin {
    txid: string;
    vout: number;
    value: number;
    expiresAt?: Date;
    expiresAtHeight?: number;
    assets?: readonly { assetId: string; amount: bigint | string }[];
    tapTree?: Uint8Array;
    forfeitTapLeafScript?: TapLeafScript;
    script?: string;
}

export interface TaxiCarrierQuote {
    quoteId: string;
    makerPkScript: string;
    makerPublicKey: string;
    assetId: string;
    physicalSats: bigint;
    loanSats: bigint;
    receiptSats: bigint;
    serviceFareSats: bigint;
    taxiKey?: string;
    inputExpiryFloor: Readonly<{ kind: "height" | "time"; value: bigint }>;
    receiverFare?: Readonly<{ currency: "sats" | "asset"; units: bigint }>;
    expiresAt: number;
}

export interface TaxiCarrierQuoteRequest {
    quoteId: string;
    makerPkScript: string;
    makerPublicKey: string;
    assetId: string;
    now: number;
    admission: boolean;
    taxi?: { url: string; operatorKey: string };
    receiverPaid?: boolean;
    boundFillId?: string;
}

export interface TaxiCarrierInventory {
    inventory: ReadonlyMap<string | null, bigint>;
    verified: TaxiCarrierQuote;
}

export interface TaxiCarrierQuotes {
    resolve: (request: TaxiCarrierQuoteRequest) => Promise<TaxiCarrierQuote>;
    available: (request: TaxiCarrierQuoteRequest) => Promise<TaxiCarrierInventory>;
    settle: (row: TaxiFillRow) => Promise<TaxiCarrierSettleOutcome>;
    reconcile: (row: TaxiFillRow) => Promise<TaxiCarrierReconcileOutcome>;
}

export interface TaxiCarrierObserver extends Pick<TaxiCarrierQuotes, "reconcile"> {
    /** Record a proven fill or saved cancellation without starting or retrying any spend. */
    observeDelivery: (row: TaxiFillRow) => Promise<TaxiCarrierReconcileOutcome>;
}

export type TaxiCarrierSettleOutcome =
    { status: "submitted" } | { status: "settled"; txid: string };
export type TaxiCarrierReconcileOutcome =
    | { status: "pending" }
    | { status: "stuck"; reason: string }
    | { status: "settled"; txid: string };

export interface TaxiFillBuildRequest {
    row: TaxiFillRow;
    offerHex: string;
    inputs: readonly TaxiCoin[];
    proceedsScript: Uint8Array;
    physicalSats: bigint;
    contributionSats: bigint;
    maxFareSats: bigint;
    quote: VerifiedReceiveQuote;
}

export interface TaxiFillGraph {
    readonly arkTx: string;
    readonly checkpoints: readonly string[];
    readonly graphId: string;
    readonly inputOwners: readonly (string | null)[];
}

export interface TaxiFillFunding {
    txid: string;
    vout: number;
    value: number;
    tapTree: Uint8Array;
    tapLeafScript: TapLeafScript;
    assets?: readonly { assetId: string; amount: bigint }[];
}

export interface TaxiSponsorFunding {
    txid: string;
    vout: number;
    value: number;
    tapTree: Uint8Array;
    tapLeafScript: TapLeafScript;
}

export interface TaxiSponsor {
    fund: TaxiSponsorFunding[];
    netContributionSats: bigint;
    changeScript: Uint8Array;
    fare?: { script: Uint8Array; sats: bigint; combineSatsFareWithChange?: boolean };
}

export interface TaxiBuildPlan {
    fund: TaxiFillFunding[];
    payoutScript: Uint8Array;
    fundingOutpoint: { txid: string; vout: number };
    assetCarrierSats: bigint;
    sponsor: TaxiSponsor;
}

export type TaxiBuildFill = (offerHex: string, plan: TaxiBuildPlan) => Promise<TaxiFillGraph>;

export interface TaxiCarrierClient {
    info: TaxiClient["info"];
    getReceiveQuote: TaxiClient["getReceiveQuote"];
    submitFill: TaxiClient["submitFill"];
}

export interface CarrierTaxi {
    provider: string;
    providerKey?: string;
    fills: Pick<TaxiClient, "submitFill">;
}

export interface CarrierOutpoint {
    txid: string;
    vout: number;
}

export interface CarrierPin {
    readonly id: string;
    release(): void;
}

export interface CarrierPinLedger {
    adopt(id: string, release: () => void): CarrierPin;
    heldFor(id: string): readonly CarrierPin[];
}

export interface TaxiChainVtxo {
    txid: string;
    vout: number;
    spentBy?: string;
    arkTxId?: string;
    settledBy?: string;
    isSpent?: boolean;
    isSwept?: boolean;
}

export interface TaxiChainReader {
    getVtxos(options: { outpoints: { txid: string; vout: number }[] }): Promise<{
        vtxos: readonly TaxiChainVtxo[];
    }>;
    getVirtualTxs(txids: string[]): Promise<{ txs: readonly string[] }>;
}

export type TaxiConflictArk = Pick<ArkProvider, "submitTx" | "finalizeTx" | "getPendingTxs">;

export type TaxiConflictSigner = Pick<Identity, "sign">;
export type TaxiUnrollScript = CSVMultisigTapscript.Type;
