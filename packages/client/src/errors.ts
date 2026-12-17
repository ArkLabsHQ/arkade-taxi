/** Every failure this package raises. `code` is stable; `message` is prose. */
export class TaxiError extends Error {
    readonly code: string;

    constructor(code: string, message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = "TaxiError";
        this.code = code;
    }
}

/** A quote that cannot be trusted. Never thrown for a transport problem, so a
 * caller can tell "the operator is lying" from "the network is down". */
export class QuoteVerificationError extends TaxiError {
    constructor(code: VerificationCode, message: string) {
        super(code, message);
        this.name = "QuoteVerificationError";
    }
}

/** Transport and shape failures, raised by `TaxiClient`. A non-2xx body that
 * parses as an `ErrorResponse` carries the server's own code instead. */
export const ClientErrorCode = {
    Network: "NETWORK_ERROR",
    Http: "HTTP_ERROR",
    InvalidResponse: "INVALID_RESPONSE",
    InvalidReceiverBatch: "INVALID_RECEIVER_BATCH",
    InvalidTransferBatch: "INVALID_TRANSFER_BATCH",
    EventSourceUnavailable: "EVENT_SOURCE_UNAVAILABLE",
    /** The owner's own check of a custody release failed before signing. */
    CollectRefused: "COLLECT_REFUSED",
} as const;

export const VerificationErrorCode = {
    ProtocolVersion: "PROTOCOL_VERSION_MISMATCH",
    ServerKey: "UNTRUSTED_SERVER_KEY",
    OperatorKey: "OPERATOR_KEY_MISMATCH",
    ReceiverKey: "RECEIVER_KEY_MISMATCH",
    SenderKey: "SENDER_KEY_MISMATCH",
    AssetId: "ASSET_ID_MISMATCH",
    Dust: "DUST_MISMATCH",
    Topup: "TOPUP_ABOVE_MAX",
    /** Separate from `Topup`: an exact amount is an equality, and every quote
     * that misses it still sits under the caller's ceiling. */
    PaymentSats: "PAYMENT_SATS_MISMATCH",
    Fee: "FEE_ABOVE_MAX",
    Locktime: "LOCKTIME_BELOW_MIN",
    ExitDelay: "EXIT_DELAY_BELOW_MIN",
    ClaimMode: "CLAIM_MODE_MISMATCH",
    RecoveryRecipient: "RECOVERY_RECIPIENT_MISMATCH",
    InvalidParams: "INVALID_COVENANT_PARAMS",
    Address: "COVENANT_ADDRESS_MISMATCH",
    PaymentOutput: "PAYMENT_OUTPUT_MISMATCH",
    /** The funding a receive quote publishes does not hold up on its own terms. */
    OperatorFunding: "OPERATOR_FUNDING_INVALID",
    Expired: "QUOTE_EXPIRED",
    Malformed: "MALFORMED_QUOTE",
    MalformedInfo: "MALFORMED_INFO",
} as const;

export type ClientErrorCodeValue = (typeof ClientErrorCode)[keyof typeof ClientErrorCode];
export type VerificationCode = (typeof VerificationErrorCode)[keyof typeof VerificationErrorCode];
