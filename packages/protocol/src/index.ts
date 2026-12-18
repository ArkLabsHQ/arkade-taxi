/**
 * The arkade-taxi wire protocol. Shared verbatim by client and service so a
 * shape can only change in one place.
 *
 * Byte fields are lowercase hex and amounts are decimal strings, because JSON
 * has no bigint and a sats value silently losing precision at 2^53 is the kind
 * of bug that only shows up on a large payment.
 */

export const PROTOCOL_VERSION = 2;

export {
    assetIdFromWire,
    assetIdToWire,
    bytesToHex,
    hexToBytes,
    quoteParamsFromWire,
    quoteParamsToWire,
    satsFromWire,
    satsToWire,
    sponsoredParamsFromWire,
    sponsoredParamsToWire,
    type SponsoredParamsValue,
    fareToWire,
    fareFromWire,
    type AssetIdValue,
    type CovenantParamsValue,
    fundingInputFromWire,
    fundingInputToWire,
    type FundingInputValue,
    operatorKeyTweaksFromWire,
    covenantSpendInputFromWire,
    covenantSpendInputToWire,
    type CovenantSpendInputValue,
} from "./codec";

export {
    fillRequestToWire,
    fillStatusFromWire,
    type FillRequestBody,
    type FillState,
    type FillStatusResponse,
} from "./fill";

export interface AssetIdWire {
    /** Genesis txid, internal byte order — NOT reversed display hex. */
    txid: string;
    groupIndex: number;
}

export interface InfoResponse {
    protocolVersion: number;
    /** Payout destination for every covenant repayment. Never a signer. */
    operatorKey: string;
    /** Arkade operator key: every leaf but the emergency exit names it, tweaked
     * by that leaf's Arkade Script. The client MUST check this against the arkd it
     * already trusts; otherwise an operator could name a service it controls and
     * the address check would be self-consistent and worthless. */
    serverKey: string;
    arkdUrl: string;
    dust: string;
    vtxoMinAmount: string;
    /** What this operator serves and on what terms, per asset. */
    assetRules: AssetRuleWire[];
    maxPerPaymentTopupSats: string;
    paused: boolean;
    /** Optional capabilities, such as `custody-release/1`. */
    features?: string[];
}

/** A fare on the wire. `assetId` is present exactly when currency is "asset". */
export interface FareWire {
    currency: "sats" | "asset";
    units: string;
    assetId?: AssetIdWire;
}

/** One fare an operator offers for an asset. `id` is what a client names to accept it. */
export interface FareOfferWire {
    id: string;
    currency: "sats" | "sameAsset" | "token";
    /** Present only for a token fare. */
    assetId?: AssetIdWire;
    pricing:
        | { kind: "flat"; units: string }
        | { kind: "proportional"; bps: number; minUnits: string; maxUnits: string | null };
}

/** What the operator serves for one asset. `assetId` null is sub-dust bitcoin;
 * `"*"` is any asset without a rule of its own, never bitcoin. */
export interface AssetRuleWire {
    assetId: AssetIdWire | null | "*";
    enabled: boolean;
    fares: FareOfferWire[];
    claim: "recycle" | "purchase" | "either";
    maxTopupSats: string | null;
    /** What happens to an unclaimed advance. Only "reclaim" is defined so far;
     * a future mode rides a sibling field rather than widening this one. */
    unclaimedMode: "reclaim";
}

export interface QuoteRequestBody {
    senderInputs: FundingInputWire[];
    receiverKey: string;
    senderKey: string;
    assetId?: AssetIdWire;
    /** Which claim leaf the sender authorises. Omitted resolves against the
     * operator's rule for this asset. */
    claimMode?: "recycle" | "purchase";
    senderSats: string;
    /**
     * Exact sats the receiver must end up with, bitcoin only, locked beside a
     * whole-dust advance. Omitted sends all of `senderSats`. A client MUST bind
     * it into verification — `topup === dust` and `params.paymentSats` equal to
     * it — since an operator predating whole-dust advances quotes a partial one.
     */
    paymentSats?: string;
    /** Units of the asset being moved; a proportional fare prices against it. */
    assetUnits?: string;
    /** Which offered fare the client accepts. Omitted takes the operator's first. */
    fareId?: string;
    /**
     * An extra extension packet the lockup must carry, declared by the sender, after
     * the asset groups. Not a covenant parameter, so it leaves the address unchanged.
     */
    extraPacket?: { type: number; payload: string };
}

/** Everything needed to re-derive the covenant address independently. The
 * client MUST do that rather than trust `covenantAddress`. */
export interface QuoteParams {
    receiverKey: string;
    senderKey: string;
    operatorKey: string;
    /** The Taxi's bare signing key, the second signer on the exit leaf. */
    operatorSignerKey: string;
    dust: string;
    topup: string;
    assetId?: AssetIdWire;
    /** The recovery deadline as a wall-clock CLTV, measured from the quote: not a
     * margin inside the funding coins' batch expiry, and it may outlive it. */
    locktime: string;
    /** CSV on the exit leaf; `value` below 512 is blocks, otherwise seconds. */
    exitDelay: { value: string; type: "blocks" | "seconds" };
    recoveryRecipient?: "sender" | "receiver";
    /** Absent enables both claim leaves; present pins which claim leaf the
     * covenant actually commits to. */
    claimMode?: "recycle" | "purchase";
    /** Sats locked beside a whole-dust bitcoin advance; absent on a dust-unit covenant. */
    paymentSats?: string;
    /** Present only on a receiver-paid recycle leaf; the fared asset is
     * `assetId` above, not restated here. */
    receiverFare?: { currency: "sats" | "asset"; units: string };
}

export interface QuoteResponse {
    lockup: LockupCommitment;
    transferId: string;
    params: QuoteParams;
    covenantAddress: string;
    fare: FareWire;
    /**
     * Quote expiry, **unix SECONDS** — not milliseconds.
     *
     * The unit is part of the contract because getting it wrong fails OPEN: a
     * millisecond timestamp compared as seconds is always far-future, so every
     * expired quote would read as valid. A client must reject at or after this
     * instant, never merely past it.
     */
    expiresAt: number;
    /** Base64 JSON envelope containing the joint PSBT and all checkpoint PSBTs. */
    unsignedLockupTx: string;
}

export interface FundingInputWire {
    txid: string;
    vout: number;
    value: string;
    tapTree: string;
    spendLeaf: string;
    /** Canonical SDK asset.Packet holdings: existing groups, no inputs/metadata,
     * one output per group at this input's vout, sorted by asset ID. */
    assetPacket?: string;
    expiry: { kind: "time" | "height"; value: string };
    /** The Arkade Script hashes spending this coin reveals, so arkd recognizes its
     * own key tweaked by a function leaf the spend does not take. Absent, never an
     * empty array, so an operator predating it sees today's exact shape. */
    operatorKeyTweaks?: string[];
}

export interface CovenantSpendInputWire {
    txid: string;
    vout: number;
    value: string;
    tapTree: string;
    selectedLeaf: string;
    controlBlock: {
        version: number;
        internalKey: string;
        merklePath: string[];
    };
    assetPacket?: string;
}

export interface LockupCommitment {
    covenantOutputIndex: number;
    senderInputIndexes: number[];
    operatorInputIndexes: number[];
    unsignedTxId: string;
}

/** Joint-graph commitment for a sponsored direct send. Same shape as a
 * lockup commitment, but index 0 is the direct payment to the receiver's
 * own address — there is no covenant output, so the field is named for
 * what it is. */
export interface SponsoredCommitment {
    paymentOutputIndex: number;
    senderInputIndexes: number[];
    operatorInputIndexes: number[];
    unsignedTxId: string;
}

export interface LockupRequestBody {
    /** Base64 envelope with sender Ark inputs and owned checkpoints signed. */
    signedLockupTx: string;
}

export interface LockupResponse {
    txid: string;
    outpoint: { txid: string; vout: number };
}

/** A direct-payment quote: the operator fronts `contribution` sats of the
 * receiver's dust carrier and collects the fare in the same joint
 * transaction. No covenant, no claim, no recovery — the receiver's wallet
 * observes an ordinary incoming VTXO. */
export interface SponsoredQuoteParams {
    receiverKey: string;
    senderKey: string;
    operatorKey: string;
    dust: string;
    contribution: string;
    /** Sats the sender pays beside the operator's whole-dust contribution. */
    paymentSats?: string;
    assetId?: AssetIdWire;
    /**
     * An extra extension packet the payment must carry, declared by the SENDER.
     * Funding an offer needs its packet (type 0x03) beside the asset groups, and
     * the sender is the party that made the offer. Echoed in the quote so the
     * sender's own verification rebuild includes it — which is what stops the
     * operator substituting a different one. Opaque here: the payload is
     * preserved byte-for-byte, never parsed.
     */
    extraPacket?: { type: number; payload: string };
}

export interface SponsoredQuoteRequestBody {
    senderInputs: FundingInputWire[];
    /** Bob's full canonical Arkade address; the payment output pays it directly. */
    receiverAddress: string;
    senderKey: string;
    assetId?: AssetIdWire;
    senderSats: string;
    /** Exact sats the receiver gets beside the carrier, bitcoin only; the same
     * field as `QuoteRequestBody.paymentSats`, bound against `contribution === dust`. */
    paymentSats?: string;
    /** Units of the asset being moved; a proportional fare prices against it. */
    assetUnits?: string;
    /** Which offered fare the client accepts. Omitted takes the operator's first. */
    fareId?: string;
    /**
     * An extra extension packet the payment must carry, e.g. an offer's packet
     * when funding one. Echoed back in the quote's params so the sender's
     * verification rebuild includes it.
     */
    extraPacket?: { type: number; payload: string };
}

export interface SponsoredQuoteResponse {
    /** The direct payment output to the receiver. */
    commitment: SponsoredCommitment;
    transferId: string;
    params: SponsoredQuoteParams;
    receiverAddress: string;
    fare: FareWire;
    /**
     * Quote expiry, **unix SECONDS** — not milliseconds. Same fail-open
     * warning as `QuoteResponse.expiresAt`: reject at or after this instant.
     */
    expiresAt: number;
    /** Base64 JSON envelope with the same shape as a lockup envelope, built
     * under the `arkade-taxi-sponsored-v1` graph id. */
    unsignedSponsoredTx: string;
}

export type ReceiverClaimState =
    | "locking"
    | "locked"
    | "recovering"
    | "recycled"
    | "purchased"
    | "refunded"
    | "recovered"
    | "expired";

export interface TaggedLocktimeWire {
    kind: "height" | "time";
    value: string;
}

export interface ReceiveQuoteRequestBody {
    receiverAddress: string;
    senderKey: string;
    assetId: AssetIdWire;
    fareId?: string;
    fundingExpiry?: TaggedLocktimeWire;
    /** Opt-in: the receiver pays their own claim fare instead of the sender's. */
    payer?: "sender" | "receiver";
}

export interface ReceiveQuoteResponse {
    quoteId: string;
    state: "quoted" | "bound" | "expired";
    receiverAddress: string;
    senderKey: string;
    params: QuoteParams;
    covenantAddress: string;
    fare: FareWire;
    batchExpiry: TaggedLocktimeWire;
    inputExpiryFloor: TaggedLocktimeWire;
    recoveryLocktime: TaggedLocktimeWire;
    createdAt: number;
    expiresAt: number;
    /** The Taxi coins this quote reserved, with the taproot evidence a builder
     * needs, and the one script every Taxi output must pay. `/v1/info` already
     * publishes `operatorKey`, so these coins were always enumerable from the
     * indexer; what is new is knowing which ones this quote holds. */
    operatorInputs: FundingInputWire[];
    operatorScript: string;
    /** Read-only: the fill this quote is bound to, present only while `bound`.
     * Recovers a lost quote-creation response; it authorises nothing. */
    boundFillId?: string;
    /** These three appear together, only in answer to a request that opted in
     * with `payer: "receiver"` — never on an old client's plain quote. */
    payer?: "receiver";
    receiverFare?: FareWire;
    unclaimedMode?: "reclaim";
}

export interface ReceiverClaimDescriptorWire {
    params: QuoteParams;
    covenantAddress: string;
    outpoint: { txid: string; vout: number };
    assetUnits?: string;
    fare: FareWire;
    batchExpiry: TaggedLocktimeWire;
    recoveryLocktime: TaggedLocktimeWire;
    unclaimedMode?: "reclaim";
}

export interface ReceiverClaimWire {
    transferId: string;
    receiverAddress: string;
    state: ReceiverClaimState;
    claimable: boolean;
    updatedAt: number;
    claim?: ReceiverClaimDescriptorWire;
    spentTxid?: string;
    failureCode?: string;
}

export type HeldState = "held" | "releasing" | "released" | "forfeit";

/** Funds the Taxi holds for a transfer's owner: an unclaimed payment it recovered. */
export interface HeldWire {
    transferId: string;
    owner: "receiver" | "sender";
    /** Receiver rows: the address the payment was for. */
    receiverAddress?: string;
    /** Sender rows: the payer's x-only identity key. */
    ownerKey?: string;
    state: HeldState;
    /** Decimal sats owed before the fare. */
    owedSats: string;
    /** Decimal sats the fare takes from them. */
    fareSats: string;
    /** Decimal sats the owner's coin must bring for the payout to clear the dust floor. */
    neededSats: string;
    asset?: { assetId: AssetIdWire; owedUnits: string; fareUnits: string };
    /** A collect would be accepted now. */
    collectable: boolean;
    /** Unix seconds: the end of the window the Taxi guarantees to keep it. */
    expiresAt: number;
    releaseTxid?: string;
    updatedAt: number;
}

/** `held` is present only when the request named a `sender`. */
export interface ClaimsSnapshotResponse {
    claims: ReceiverClaimWire[];
    held?: HeldWire[];
}

export interface ClaimsChangedEvent {
    claims: ReceiverClaimWire[];
    held?: HeldWire[];
}

/** `POST /v1/claims/{id}/collect`: the coin the owner adds as the payout's last input. */
export interface CollectRequestBody {
    ownerCoin: {
        txid: string;
        vout: number;
        tapTree: string;
        spendLeaf: string;
        /** As a funding input's: absent, never empty, for a coin with no tweaked leaf. */
        operatorKeyTweaks?: string[];
    };
}

/** The Taxi's unsigned release graph: its change at vout 0, the owner's payout at vout 1. */
export interface CollectGraphResponse {
    transferId: string;
    graphId: string;
    arkTx: string;
    checkpoints: string[];
    /** Decimal sats vout 1 pays. */
    payoutSats: string;
    /** Decimal asset units vout 1 carries beyond the owner coin's own. */
    units?: string;
}

/** `POST /v1/claims/{id}/collect/{graphId}`: the graph with the owner's input signed. */
export interface CollectSignedBody {
    arkTx: string;
    checkpoints: string[];
}

export interface CollectCompletedResponse {
    txid: string;
}

export interface TransferStatusResponse {
    transferId: string;
    state: string;
    outpoint?: { txid: string; vout: number };
    spentTxid?: string;
    submissionPhase?: string;
    failureCode?: string;
    failureDetail?: string;
    updatedAt: number;
}

export interface TransfersSnapshotEvent {
    transfers: TransferStatusResponse[];
}

export interface TransfersChangedEvent {
    transfers: TransferStatusResponse[];
}

export interface ErrorResponse {
    error: string;
    /** Stable machine-readable code; `error` is prose and may change. */
    code: string;
}
