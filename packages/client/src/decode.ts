/**
 * Wire JSON in, domain values out. Everything here treats its input as
 * `unknown` in practice — it arrives from `JSON.parse` on an operator's
 * response — so each field is checked rather than asserted.
 */

import type {
    AssetIdWire,
    AssetRuleWire,
    FundingInputValue,
    ClaimsChangedEvent,
    ClaimsSnapshotResponse,
    CollectCompletedResponse,
    CollectGraphResponse,
    FareWire,
    HeldState,
    HeldWire,
    QuoteParams,
    ReceiverClaimDescriptorWire,
    ReceiverClaimState,
    ReceiverClaimWire,
    SponsoredCommitment,
    SponsoredQuoteParams,
    SponsoredQuoteResponse,
    TaggedLocktimeWire,
    TransfersChangedEvent,
    TransfersSnapshotEvent,
} from "@arkade-taxi/protocol";
import {
    assetIdFromWire,
    fareFromWire,
    fundingInputFromWire,
    hexToBytes,
    quoteParamsFromWire,
    satsFromWire,
    sponsoredParamsFromWire,
    type AssetIdValue,
    type CovenantParamsValue,
    type InfoResponse,
    type LockupResponse,
    type QuoteResponse,
    type SponsoredParamsValue,
    type TransferStatusResponse,
} from "@arkade-taxi/protocol";
import { ClientErrorCode, TaxiError } from "./errors";

export interface DecodedInfo {
    protocolVersion: number;
    operatorKey: Uint8Array;
    serverKey: Uint8Array;
    arkdUrl: string;
    dust: bigint;
    vtxoMinAmount: bigint;
    /** Left in wire form: a client accepts a fare by id and re-derives nothing
     * from the terms, so decoding them would be validation with no consumer. */
    assetRules: AssetRuleWire[];
    maxPerPaymentTopupSats: bigint;
    paused: boolean;
    /** `custody-release/1`: the Taxi pays out the funds it holds. */
    features: string[];
}

export interface DecodedQuote {
    transferId: string;
    params: CovenantParamsValue;
    covenantAddress: string;
    fare: { currency: "sats" | "asset"; units: bigint; assetId?: AssetIdValue };
    expiresAt: number;
    unsignedLockupTx: string;
}

export interface DecodedSponsoredQuote {
    transferId: string;
    params: SponsoredParamsValue;
    receiverAddress: string;
    fare: { currency: "sats" | "asset"; units: bigint; assetId?: AssetIdValue };
    expiresAt: number;
    unsignedSponsoredTx: string;
    commitment: SponsoredCommitment;
}

export interface DecodedReceiveQuote {
    quoteId: string;
    state: "quoted" | "bound" | "expired";
    receiverAddress: string;
    senderKey: string;
    params: CovenantParamsValue;
    covenantAddress: string;
    fare: { currency: "sats" | "asset"; units: bigint; assetId?: AssetIdValue };
    batchExpiry: { kind: "height" | "time"; value: bigint };
    inputExpiryFloor: { kind: "height" | "time"; value: bigint };
    recoveryLocktime: { kind: "height" | "time"; value: bigint };
    createdAt: number;
    expiresAt: number;
    operatorInputs: FundingInputValue[];
    operatorScript: Uint8Array;
    boundFillId?: string;
    payer?: "receiver";
    receiverFare?: { currency: "sats" | "asset"; units: bigint; assetId?: AssetIdValue };
    unclaimedMode?: "reclaim";
}

export const causeMessage = (cause: unknown): string =>
    cause instanceof Error ? cause.message : String(cause);

const invalid = (detail: string): never => {
    throw new TaxiError(ClientErrorCode.InvalidResponse, `taxi: ${detail}`);
};

const wrap = <T>(what: string, f: () => T): T => {
    try {
        return f();
    } catch (cause) {
        if (cause instanceof TaxiError) throw cause;
        throw new TaxiError(
            ClientErrorCode.InvalidResponse,
            `taxi: invalid ${what}: ${causeMessage(cause)}`,
            { cause },
        );
    }
};

const str = (v: unknown, label: string): string =>
    typeof v === "string" && v.length > 0 ? v : invalid(`${label} must be a non-empty string`);

const uint = (v: unknown, label: string): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0
        ? v
        : invalid(`${label} must be a non-negative integer`);

const bool = (v: unknown, label: string): boolean =>
    typeof v === "boolean" ? v : invalid(`${label} must be a boolean`);

// This build implements only the "reclaim" unclaimed-advance mode; a future
// mode rides a sibling field rather than widening this string (spec ruling 9).
const assertUnclaimedMode = (v: unknown, label: string): void => {
    if (v !== undefined && v !== "reclaim") invalid(`${label}.unclaimedMode must be reclaim`);
};

const exactRecord = (
    value: unknown,
    required: readonly string[],
    optional: readonly string[],
    label: string,
): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        invalid(`${label} must be an object`);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
        invalid(`${label} must be a plain object`);
    const record = value as Record<string, unknown>;
    const descriptors = Object.getOwnPropertyDescriptors(record);
    for (const [key, descriptor] of Object.entries(descriptors))
        if (!("value" in descriptor) || !descriptor.enumerable)
            invalid(`${label}.${key} must be an enumerable data property`);
    const allowed = new Set([...required, ...optional]);
    for (const key of required)
        if (!Object.prototype.hasOwnProperty.call(record, key))
            invalid(`${label} is missing ${key}`);
    for (const key of Object.keys(record))
        if (!allowed.has(key)) invalid(`${label} has unexpected ${key}`);
    return record;
};

const dataArray = (value: unknown, label: string): unknown[] => {
    if (!Array.isArray(value)) invalid(`${label} must be an array`);
    const array = value as unknown[];
    if (Object.getPrototypeOf(array) !== Array.prototype) invalid(`${label} must be a plain array`);
    const descriptors = Object.getOwnPropertyDescriptors(array);
    const keys = Reflect.ownKeys(descriptors).filter((key) => key !== "length");
    if (
        keys.length !== array.length ||
        keys.some(
            (key) =>
                typeof key !== "string" ||
                !/^(0|[1-9][0-9]*)$/.test(key) ||
                Number(key) >= array.length,
        )
    )
        invalid(`${label} has invalid array shape`);
    return Array.from({ length: array.length }, (_, index) => {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
            invalid(`${label}[${index}] must be an enumerable data property`);
        return descriptor.value;
    });
};

const bytes32 = (v: unknown, label: string): Uint8Array => {
    const bytes = hexToBytes(v as string, label);
    return bytes.length === 32 ? bytes : invalid(`${label} must be 32 bytes, got ${bytes.length}`);
};

const outpoint = (v: unknown, label: string): { txid: string; vout: number } => {
    if (v === null || typeof v !== "object") invalid(`${label} must be an object`);
    const o = v as { txid: unknown; vout: unknown };
    bytes32(o.txid, `${label}.txid`);
    uint(o.vout, `${label}.vout`);
    return o as { txid: string; vout: number };
};

const assetId = (value: unknown, label: string): AssetIdWire => {
    const wire = exactRecord(value, ["txid", "groupIndex"], [], label);
    bytes32(wire.txid, `${label}.txid`);
    assetIdFromWire(wire as unknown as AssetIdWire, label);
    return wire as unknown as AssetIdWire;
};

const quoteParams = (value: unknown, label: string): QuoteParams => {
    const wire = exactRecord(
        value,
        [
            "receiverKey",
            "senderKey",
            "operatorKey",
            "operatorSignerKey",
            "dust",
            "topup",
            "locktime",
            "exitDelay",
        ],
        ["assetId", "claimMode", "recoveryRecipient", "receiverFare", "paymentSats"],
        label,
    );
    bytes32(wire.receiverKey, `${label}.receiverKey`);
    bytes32(wire.senderKey, `${label}.senderKey`);
    bytes32(wire.operatorKey, `${label}.operatorKey`);
    bytes32(wire.operatorSignerKey, `${label}.operatorSignerKey`);
    const exit = exactRecord(wire.exitDelay, ["value", "type"], [], `${label}.exitDelay`);
    if (exit.type !== "blocks" && exit.type !== "seconds")
        invalid(`${label}.exitDelay.type must be blocks or seconds`);
    satsFromWire(exit.value as string, `${label}.exitDelay.value`);
    if (wire.assetId !== undefined) assetId(wire.assetId, `${label}.assetId`);
    if (
        wire.claimMode !== undefined &&
        wire.claimMode !== "recycle" &&
        wire.claimMode !== "purchase"
    )
        invalid(`${label}.claimMode must be recycle or purchase`);
    if (
        wire.recoveryRecipient !== undefined &&
        wire.recoveryRecipient !== "sender" &&
        wire.recoveryRecipient !== "receiver"
    )
        invalid(`${label}.recoveryRecipient must be sender or receiver`);
    if (wire.receiverFare !== undefined) {
        const rf = exactRecord(
            wire.receiverFare,
            ["currency", "units"],
            [],
            `${label}.receiverFare`,
        );
        if (rf.currency !== "sats" && rf.currency !== "asset")
            invalid(`${label}.receiverFare.currency must be sats or asset`);
        satsFromWire(rf.units as string, `${label}.receiverFare.units`);
    }
    quoteParamsFromWire(wire as unknown as QuoteParams, label);
    return wire as unknown as QuoteParams;
};

const fare = (value: unknown, label: string): FareWire => {
    const wire = exactRecord(value, ["currency", "units"], ["assetId"], label);
    if (wire.currency !== "sats" && wire.currency !== "asset")
        invalid(`${label}.currency must be sats or asset`);
    if (wire.currency === "asset") {
        if (wire.assetId === undefined) invalid(`${label}.assetId is required for an asset fare`);
        assetId(wire.assetId, `${label}.assetId`);
    } else if (wire.assetId !== undefined) {
        invalid(`${label}.assetId is only allowed for an asset fare`);
    }
    fareFromWire(wire as unknown as FareWire, label);
    return wire as unknown as FareWire;
};

const sponsoredParams = (value: unknown, label: string): SponsoredQuoteParams => {
    const wire = exactRecord(
        value,
        ["receiverKey", "senderKey", "operatorKey", "dust", "contribution"],
        ["assetId", "extraPacket", "paymentSats"],
        label,
    );
    bytes32(wire.receiverKey, `${label}.receiverKey`);
    bytes32(wire.senderKey, `${label}.senderKey`);
    bytes32(wire.operatorKey, `${label}.operatorKey`);
    if (wire.assetId !== undefined) assetId(wire.assetId, `${label}.assetId`);
    sponsoredParamsFromWire(wire as unknown as SponsoredQuoteParams, label);
    return wire as unknown as SponsoredQuoteParams;
};

const commitment = (value: unknown, label: string): SponsoredCommitment => {
    const wire = exactRecord(
        value,
        ["paymentOutputIndex", "senderInputIndexes", "operatorInputIndexes", "unsignedTxId"],
        [],
        label,
    );
    uint(wire.paymentOutputIndex, `${label}.paymentOutputIndex`);
    for (const key of ["senderInputIndexes", "operatorInputIndexes"] as const) {
        const indexes = dataArray(wire[key], `${label}.${key}`);
        const seen = new Set<number>();
        for (const [index, entry] of indexes.entries()) {
            uint(entry, `${label}.${key}[${index}]`);
            if (seen.has(entry as number)) invalid(`${label}.${key} contains duplicates`);
            seen.add(entry as number);
        }
    }
    if (
        typeof wire.unsignedTxId !== "string" ||
        !/^[0-9a-f]{64}$/.test(wire.unsignedTxId as string)
    )
        invalid(`${label}.unsignedTxId must be a 64-character lowercase hex transaction id`);
    return wire as unknown as SponsoredCommitment;
};

const taggedLocktime = (value: unknown, label: string): TaggedLocktimeWire => {
    const wire = exactRecord(value, ["kind", "value"], [], label);
    if (wire.kind !== "height" && wire.kind !== "time")
        invalid(`${label}.kind must be height or time`);
    satsFromWire(wire.value as string, `${label}.value`);
    return wire as unknown as TaggedLocktimeWire;
};

const claimOutpoint = (value: unknown, label: string): { txid: string; vout: number } => {
    const wire = exactRecord(value, ["txid", "vout"], [], label);
    bytes32(wire.txid, `${label}.txid`);
    uint(wire.vout, `${label}.vout`);
    return wire as { txid: string; vout: number };
};

const receiverClaimDescriptor = (value: unknown, label: string): ReceiverClaimDescriptorWire => {
    const wire = exactRecord(
        value,
        ["params", "covenantAddress", "outpoint", "fare", "batchExpiry", "recoveryLocktime"],
        ["assetUnits", "unclaimedMode"],
        label,
    );
    quoteParams(wire.params, `${label}.params`);
    str(wire.covenantAddress, `${label}.covenantAddress`);
    claimOutpoint(wire.outpoint, `${label}.outpoint`);
    if (wire.assetUnits !== undefined)
        satsFromWire(wire.assetUnits as string, `${label}.assetUnits`);
    fare(wire.fare, `${label}.fare`);
    taggedLocktime(wire.batchExpiry, `${label}.batchExpiry`);
    taggedLocktime(wire.recoveryLocktime, `${label}.recoveryLocktime`);
    assertUnclaimedMode(wire.unclaimedMode, label);
    return wire as unknown as ReceiverClaimDescriptorWire;
};

/** Public path onto the module-private descriptor decoder, for a claim seen
 * outside a claims snapshot (e.g. a solo receiver-claim lookup). */
export const decodeReceiverClaimDescriptor = (
    value: unknown,
    label = "claim",
): ReceiverClaimDescriptorWire =>
    wrap("claim descriptor", () => receiverClaimDescriptor(value, label));

const claimStates = new Set<ReceiverClaimState>([
    "locking",
    "locked",
    "recovering",
    "recycled",
    "purchased",
    "refunded",
    "recovered",
    "expired",
]);

const terminalClaimStates = new Set<ReceiverClaimState>([
    "recycled",
    "purchased",
    "refunded",
    "recovered",
    "expired",
]);

const receiverClaim = (value: unknown, label: string): ReceiverClaimWire => {
    const wire = exactRecord(
        value,
        ["transferId", "receiverAddress", "state", "claimable", "updatedAt"],
        ["claim", "spentTxid", "failureCode"],
        label,
    );
    str(wire.transferId, `${label}.transferId`);
    str(wire.receiverAddress, `${label}.receiverAddress`);
    if (typeof wire.state !== "string" || !claimStates.has(wire.state as ReceiverClaimState))
        invalid(`${label}.state is invalid`);
    const state = wire.state as ReceiverClaimState;
    const claimable = bool(wire.claimable, `${label}.claimable`);
    uint(wire.updatedAt, `${label}.updatedAt`);
    const hasClaim = Object.prototype.hasOwnProperty.call(wire, "claim");
    const descriptor = hasClaim ? receiverClaimDescriptor(wire.claim, `${label}.claim`) : undefined;
    const hasSpentTxid = Object.prototype.hasOwnProperty.call(wire, "spentTxid");
    const hasFailureCode = Object.prototype.hasOwnProperty.call(wire, "failureCode");
    if (hasSpentTxid) bytes32(wire.spentTxid, `${label}.spentTxid`);
    if (hasFailureCode) str(wire.failureCode, `${label}.failureCode`);
    if (state === "locked") {
        if (!claimable || descriptor === undefined)
            invalid(`${label} locked claims must be claimable with a descriptor`);
        if (hasSpentTxid || hasFailureCode)
            invalid(`${label} only terminal claims may carry terminal details`);
    } else {
        if (claimable || descriptor !== undefined)
            invalid(`${label} only locked claims may be claimable or carry a descriptor`);
        if (!terminalClaimStates.has(state) && (hasSpentTxid || hasFailureCode))
            invalid(`${label} only terminal claims may carry terminal details`);
    }
    return wire as unknown as ReceiverClaimWire;
};

const heldStates = new Set<HeldState>(["held", "releasing", "released", "forfeit"]);

const heldEntry = (value: unknown, label: string): HeldWire => {
    const wire = exactRecord(
        value,
        [
            "transferId",
            "owner",
            "state",
            "owedSats",
            "fareSats",
            "neededSats",
            "collectable",
            "expiresAt",
            "updatedAt",
        ],
        ["receiverAddress", "ownerKey", "asset", "releaseTxid"],
        label,
    );
    str(wire.transferId, `${label}.transferId`);
    if (wire.owner === "receiver") {
        str(wire.receiverAddress, `${label}.receiverAddress`);
        if (wire.ownerKey !== undefined) invalid(`${label} receiver entries carry no ownerKey`);
    } else if (wire.owner === "sender") {
        bytes32(wire.ownerKey, `${label}.ownerKey`);
        if (wire.receiverAddress !== undefined)
            invalid(`${label} sender entries carry no receiverAddress`);
    } else invalid(`${label}.owner is invalid`);
    if (typeof wire.state !== "string" || !heldStates.has(wire.state as HeldState))
        invalid(`${label}.state is invalid`);
    for (const key of ["owedSats", "fareSats", "neededSats"] as const)
        satsFromWire(wire[key] as string, `${label}.${key}`);
    if (bool(wire.collectable, `${label}.collectable`) && wire.state !== "held")
        invalid(`${label} only held entries are collectable`);
    uint(wire.expiresAt, `${label}.expiresAt`);
    uint(wire.updatedAt, `${label}.updatedAt`);
    if (wire.asset !== undefined) {
        const asset = exactRecord(wire.asset, ["assetId", "owedUnits", "fareUnits"], [], label);
        assetId(asset.assetId, `${label}.asset.assetId`);
        satsFromWire(asset.owedUnits as string, `${label}.asset.owedUnits`);
        satsFromWire(asset.fareUnits as string, `${label}.asset.fareUnits`);
    }
    if (wire.releaseTxid !== undefined) bytes32(wire.releaseTxid, `${label}.releaseTxid`);
    if ((wire.state === "released") !== (wire.releaseTxid !== undefined))
        invalid(`${label} carries releaseTxid exactly when released`);
    return wire as unknown as HeldWire;
};

export function decodeInfo(info: InfoResponse): DecodedInfo {
    return wrap("info", () => {
        if (info === null || typeof info !== "object") invalid("info must be an object");
        if (!Array.isArray(info.assetRules)) invalid("info.assetRules must be an array");
        return {
            protocolVersion: uint(info.protocolVersion, "info.protocolVersion"),
            operatorKey: bytes32(info.operatorKey, "info.operatorKey"),
            serverKey: bytes32(info.serverKey, "info.serverKey"),
            arkdUrl: str(info.arkdUrl, "info.arkdUrl"),
            dust: satsFromWire(info.dust, "info.dust"),
            vtxoMinAmount: satsFromWire(info.vtxoMinAmount, "info.vtxoMinAmount"),
            // Kept in wire form: a client picks a fare by id and re-derives
            // nothing from the terms, so decoding them would be validation
            // without a consumer.
            assetRules: info.assetRules,
            maxPerPaymentTopupSats: satsFromWire(
                info.maxPerPaymentTopupSats,
                "info.maxPerPaymentTopupSats",
            ),
            paused: bool(info.paused, "info.paused"),
            features:
                info.features === undefined
                    ? []
                    : dataArray(info.features, "info.features").map((feature, index) =>
                          str(feature, `info.features[${index}]`),
                      ),
        };
    });
}

export function decodeQuote(quote: QuoteResponse): DecodedQuote {
    return wrap("quote", () => {
        if (quote === null || typeof quote !== "object") invalid("quote must be an object");
        return {
            transferId: str(quote.transferId, "quote.transferId"),
            params: quoteParamsFromWire(quoteParams(quote.params, "quote.params"), "quote.params"),
            covenantAddress: str(quote.covenantAddress, "quote.covenantAddress"),
            fare: fareFromWire(quote.fare, "quote.fare"),
            expiresAt: uint(quote.expiresAt, "quote.expiresAt"),
            unsignedLockupTx: str(quote.unsignedLockupTx, "quote.unsignedLockupTx"),
        };
    });
}

export function decodeSponsoredQuote(quote: SponsoredQuoteResponse): DecodedSponsoredQuote {
    return wrap("sponsored quote", () => {
        if (quote === null || typeof quote !== "object")
            invalid("sponsored quote must be an object");
        if (quote.commitment === null || typeof quote.commitment !== "object")
            invalid("sponsored quote.commitment must be an object");
        return {
            transferId: str(quote.transferId, "sponsored quote.transferId"),
            params: sponsoredParamsFromWire(
                sponsoredParams(quote.params, "sponsored quote.params"),
                "sponsored quote.params",
            ),
            receiverAddress: str(quote.receiverAddress, "sponsored quote.receiverAddress"),
            fare: fareFromWire(quote.fare, "sponsored quote.fare"),
            expiresAt: uint(quote.expiresAt, "sponsored quote.expiresAt"),
            unsignedSponsoredTx: str(
                quote.unsignedSponsoredTx,
                "sponsored quote.unsignedSponsoredTx",
            ),
            commitment: commitment(quote.commitment, "sponsored quote.commitment"),
        };
    });
}

export function decodeReceiveQuote(value: unknown): DecodedReceiveQuote {
    return wrap("receive quote", () => {
        const quote = exactRecord(
            value,
            [
                "quoteId",
                "state",
                "receiverAddress",
                "senderKey",
                "params",
                "covenantAddress",
                "fare",
                "batchExpiry",
                "inputExpiryFloor",
                "recoveryLocktime",
                "createdAt",
                "expiresAt",
                "operatorInputs",
                "operatorScript",
            ],
            ["boundFillId", "payer", "receiverFare", "unclaimedMode"],
            "receive quote",
        );
        const trio = [quote.payer, quote.receiverFare, quote.unclaimedMode];
        if (trio.some((v) => v !== undefined) && trio.some((v) => v === undefined))
            invalid("receive quote.payer, .receiverFare and .unclaimedMode must appear together");
        if (quote.payer !== undefined && quote.payer !== "receiver")
            invalid("receive quote.payer must be 'receiver' when present");
        assertUnclaimedMode(quote.unclaimedMode, "receive quote");
        if (quote.state !== "quoted" && quote.state !== "bound" && quote.state !== "expired")
            invalid("receive quote.state is invalid");
        const state = quote.state as "quoted" | "bound" | "expired";
        let boundFillId: string | undefined;
        if (quote.boundFillId !== undefined) {
            boundFillId = str(quote.boundFillId, "receive quote.boundFillId");
            if (!boundFillId.length || boundFillId.length > 128)
                invalid("receive quote.boundFillId is not a bounded identifier");
        }
        const senderKey = str(quote.senderKey, "receive quote.senderKey");
        if (!/^[0-9a-f]{64}$/.test(senderKey))
            invalid("receive quote.senderKey must be lowercase x-only hex");
        const deadline = (field: "batchExpiry" | "inputExpiryFloor" | "recoveryLocktime") => {
            const wire = taggedLocktime(quote[field], `receive quote.${field}`);
            const parsed = satsFromWire(wire.value, `receive quote.${field}.value`);
            if (parsed <= 0n) invalid(`receive quote.${field}.value must be positive`);
            return { kind: wire.kind, value: parsed };
        };
        const quoteId = str(quote.quoteId, "receive quote.quoteId");
        if (quoteId.length > 128) invalid("receive quote.quoteId is too long");
        if (!Array.isArray(quote.operatorInputs))
            invalid("receive quote.operatorInputs must be an array");
        const operatorInputs = (quote.operatorInputs as unknown[]).map((input, i) =>
            fundingInputFromWire(input, `receive quote.operatorInputs[${i}]`),
        );
        return {
            quoteId,
            state,
            receiverAddress: str(quote.receiverAddress, "receive quote.receiverAddress"),
            senderKey,
            params: quoteParamsFromWire(
                quoteParams(quote.params, "receive quote.params"),
                "receive quote.params",
            ),
            covenantAddress: str(quote.covenantAddress, "receive quote.covenantAddress"),
            fare: fareFromWire(fare(quote.fare, "receive quote.fare"), "receive quote.fare"),
            batchExpiry: deadline("batchExpiry"),
            inputExpiryFloor: deadline("inputExpiryFloor"),
            recoveryLocktime: deadline("recoveryLocktime"),
            createdAt: uint(quote.createdAt, "receive quote.createdAt"),
            expiresAt: uint(quote.expiresAt, "receive quote.expiresAt"),
            operatorInputs,
            operatorScript: hexToBytes(
                quote.operatorScript as string,
                "receive quote.operatorScript",
            ),
            ...(boundFillId === undefined ? {} : { boundFillId }),
            ...(quote.payer === undefined
                ? {}
                : {
                      payer: quote.payer as "receiver",
                      receiverFare: fareFromWire(
                          fare(quote.receiverFare, "receive quote.receiverFare"),
                          "receive quote.receiverFare",
                      ),
                      unclaimedMode: quote.unclaimedMode as "reclaim",
                  }),
        };
    });
}

export function decodeLockup(res: LockupResponse): LockupResponse {
    return wrap("lockup response", () => {
        if (res === null || typeof res !== "object") invalid("lockup response must be an object");
        bytes32(res.txid, "lockup.txid");
        outpoint(res.outpoint, "lockup.outpoint");
        return res;
    });
}

export function decodeStatus(res: TransferStatusResponse): TransferStatusResponse {
    return wrap("status response", () => {
        if (res === null || typeof res !== "object") invalid("status response must be an object");
        str(res.transferId, "status.transferId");
        str(res.state, "status.state");
        uint(res.updatedAt, "status.updatedAt");
        if (res.outpoint !== undefined) outpoint(res.outpoint, "status.outpoint");
        if (res.spentTxid !== undefined) bytes32(res.spentTxid, "status.spentTxid");
        if (res.submissionPhase !== undefined) str(res.submissionPhase, "status.submissionPhase");
        if (res.failureCode !== undefined) str(res.failureCode, "status.failureCode");
        if (res.failureDetail !== undefined) str(res.failureDetail, "status.failureDetail");
        return res;
    });
}

export function decodeClaimsSnapshot(value: unknown): ClaimsSnapshotResponse {
    return wrap("claims snapshot", () => {
        const body = exactRecord(value, ["claims"], ["held"], "claims snapshot");
        return {
            claims: dataArray(body.claims, "claims snapshot claims").map((claim, index) =>
                receiverClaim(claim, `claims[${index}]`),
            ),
            ...(body.held === undefined
                ? {}
                : {
                      held: dataArray(body.held, "claims snapshot held").map((entry, index) =>
                          heldEntry(entry, `held[${index}]`),
                      ),
                  }),
        };
    });
}

export function decodeClaimsChanged(value: unknown): ClaimsChangedEvent {
    return decodeClaimsSnapshot(value);
}

export function decodeCollectGraph(value: unknown): CollectGraphResponse {
    return wrap("collect graph", () => {
        const body = exactRecord(
            value,
            ["transferId", "graphId", "arkTx", "checkpoints", "payoutSats"],
            ["units"],
            "collect graph",
        );
        bytes32(body.graphId, "collect.graphId");
        satsFromWire(body.payoutSats as string, "collect.payoutSats");
        if (body.units !== undefined) satsFromWire(body.units as string, "collect.units");
        return {
            transferId: str(body.transferId, "collect.transferId"),
            graphId: body.graphId as string,
            arkTx: str(body.arkTx, "collect.arkTx"),
            checkpoints: dataArray(body.checkpoints, "collect.checkpoints").map((checkpoint, i) =>
                str(checkpoint, `collect.checkpoints[${i}]`),
            ),
            payoutSats: body.payoutSats as string,
            ...(body.units !== undefined ? { units: body.units as string } : {}),
        };
    });
}

export function decodeCollectCompleted(value: unknown): CollectCompletedResponse {
    return wrap("collect result", () => {
        const body = exactRecord(value, ["txid"], [], "collect result");
        bytes32(body.txid, "collect.txid");
        return { txid: body.txid as string };
    });
}

export function decodeTransfersSnapshot(value: unknown): TransfersSnapshotEvent {
    return wrap("transfers snapshot", () => {
        const body = exactRecord(value, ["transfers"], [], "transfers snapshot");
        return {
            transfers: dataArray(body.transfers, "transfers snapshot transfers").map((status) =>
                decodeStatus(status as TransferStatusResponse),
            ),
        };
    });
}

export function decodeTransfersChanged(value: unknown): TransfersChangedEvent {
    return decodeTransfersSnapshot(value);
}
