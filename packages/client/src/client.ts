import {
    assetIdToWire,
    bytesToHex,
    satsToWire,
    type AssetIdValue,
    type ClaimsChangedEvent,
    type ClaimsSnapshotResponse,
    type CollectCompletedResponse,
    type CollectGraphResponse,
    type CollectRequestBody,
    type ErrorResponse,
    type InfoResponse,
    type LockupRequestBody,
    type LockupResponse,
    type QuoteRequestBody,
    type QuoteResponse,
    type ReceiveQuoteRequestBody,
    type ReceiveQuoteResponse,
    fillRequestToWire,
    fillStatusFromWire,
    type FillStatusResponse,
    type ReceiverClaimWire,
    type SponsoredQuoteRequestBody,
    type SponsoredQuoteResponse,
    type TransferStatusResponse,
    type TransfersChangedEvent,
    type TransfersSnapshotEvent,
    type FundingInputValue,
    fundingInputToWire,
} from "@arkade-taxi/protocol";
import {
    decodeClaimsChanged,
    decodeClaimsSnapshot,
    decodeCollectCompleted,
    decodeCollectGraph,
    decodeTransfersChanged,
    decodeTransfersSnapshot,
    decodeInfo,
    decodeLockup,
    decodeQuote,
    decodeReceiveQuote,
    decodeSponsoredQuote,
    decodeStatus,
} from "./decode";
import { ClientErrorCode, QuoteVerificationError, TaxiError } from "./errors";
import { assertSignedLockup, signLockup } from "./lockup";
import { activeQuoteStateFor, immutablePlainCopy } from "./lockup";
import { fundingInputsFromVtxos } from "./funding";
import {
    CovenantSpendBusyError,
    purchase,
    recycle,
    refund,
    renewedTransfer,
    verifyCovenantTransfer,
    verifyIncomingClaimWithFreshStatus,
    type CovenantSpendConfig,
    type CovenantTransfer,
    type IncomingClaimExpectation,
    type IncomingClaimTrust,
    type ReceiverWalletInput,
} from "./spend";
import { ArkAddress, type ExtendedVirtualCoin, type Identity } from "@arkade-os/sdk";
import { PubT, validatePubkey } from "@scure/btc-signer/utils.js";
import {
    assertProtocolVersion,
    verifyQuote,
    type QuoteExpectation,
    type VerifiedQuote,
    type VerifyQuoteArgs,
} from "./verify";
import {
    assertSignedSponsoredPayment,
    signSponsoredPayment,
    verifySponsoredQuote,
    type SponsoredQuoteExpectation,
    type VerifiedSponsoredQuote,
    type VerifySponsoredQuoteArgs,
} from "./sponsored";
import type {} from "@arkade-taxi/protocol";
import {
    verifyReceiveQuote,
    type ReceiveQuoteExpectation,
    type VerifiedReceiveQuote,
    type VerifyReceiveQuoteArgs,
} from "./receiveQuote";

export interface TaxiClientOptions {
    baseUrl: string;
    fetch?: typeof fetch;
    eventSourceFactory?: (url: string) => EventSourceLike;
}

type StreamEventName =
    "claims-snapshot" | "claims-changed" | "transfers-snapshot" | "transfers-changed" | "heartbeat";
export const MAX_RECEIVER_BATCH = 64;
export const MAX_TRANSFER_BATCH = 64;
const INFO_TTL_MS = 30_000;
const copyInfo = (info: InfoResponse): InfoResponse => JSON.parse(JSON.stringify(info));

export interface EventSourceLike {
    addEventListener(type: StreamEventName, listener: (event: { data: string }) => void): void;
    addEventListener(type: "error", listener: (event: unknown) => void): void;
    removeEventListener(type: StreamEventName, listener: (event: { data: string }) => void): void;
    removeEventListener(type: "error", listener: (event: unknown) => void): void;
    close(): void;
}

export type ClaimSubscription = () => void;

export interface ClaimOwners {
    receiverAddresses: readonly string[];
    /** Lowercase hex x-only keys. Naming one adds `held` for every owner named. */
    senderKeys?: readonly string[];
}

export interface SubscribeClaimsArgs extends ClaimOwners {
    onSnapshot: (snapshot: ClaimsSnapshotResponse) => void;
    onChanged: (event: ClaimsChangedEvent) => void;
    onError: (error: TaxiError) => void;
}

export interface SubscribeTransfersArgs {
    transferIds: readonly string[];
    onSnapshot: (snapshot: TransfersSnapshotEvent) => void;
    onChanged: (event: TransfersChangedEvent) => void;
    onHeartbeat?: () => void;
    onError: (error: TaxiError) => void;
}

/** A stream is live while some event (snapshot, change or heartbeat) arrived in the last 35 s. */
export const STREAM_STALE_MS = 35_000;

export interface StreamHealth {
    /** Call on every event the stream delivers. */
    seen(): void;
    live(): boolean;
    stop(): void;
}

/** Runs `onStale` once 35 s pass without an event, for the caller to close the stream and
 * subscribe again. A stream that has delivered nothing yet is not live. */
export function streamHealth(onStale: () => void): StreamHealth {
    let last: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(onStale, STREAM_STALE_MS);
    };
    arm();
    return {
        seen: () => {
            last = Date.now();
            arm();
        },
        live: () => last !== undefined && Date.now() - last < STREAM_STALE_MS,
        stop: () => clearTimeout(timer),
    };
}

export const FIRST_RETRY_MS = 5_000;
export const MAX_RETRY_MS = 60_000;
const EVENT_SOURCE_CLOSED = 2;

/** EventSource retries a dropped connection itself, but a failed one (a non-200, such as a
 * proxy's 502 mid-redeploy, or a Taxi without the route) stays CLOSED: only a new
 * subscription brings it back. */
export const feedClosed = (error: TaxiError): boolean =>
    (error.cause as { target?: { readyState?: number } } | undefined)?.target?.readyState ===
    EVENT_SOURCE_CLOSED;

const decoded =
    <T>(
        what: string,
        onError: (error: TaxiError) => void,
        decode: (value: unknown) => T,
        callback: (value: T) => void,
    ) =>
    (data: string) => {
        let value: T;
        try {
            value = decode(JSON.parse(data));
        } catch (cause) {
            onError(
                new TaxiError(ClientErrorCode.InvalidResponse, `taxi: ${what} event is invalid`, {
                    cause,
                }),
            );
            return;
        }
        callback(value);
    };

export interface QuoteRequest {
    senderInputs: FundingInputValue[];
    receiverKey: Uint8Array;
    senderKey: Uint8Array;
    assetId?: AssetIdValue;
    /** Which claim leaf to authorise. Omitted lets the operator resolve it. */
    claimMode?: "recycle" | "purchase";
    assetUnits?: bigint;
    fareId?: string;
    /** Exact sum of the selected sender input values. */
    senderSats: bigint;
    /** Exact sats the receiver must end up with, bitcoin only. Omitted leaves
     * the operator deriving the advance from `senderSats`. */
    paymentSats?: bigint;
    /** An extension packet the lockup must carry after the asset groups. */
    extraPacket?: { type: number; payload: Uint8Array };
}

export interface RequestVerifiedQuoteArgs extends Omit<
    VerifyQuoteArgs,
    "quote" | "info" | "senderInputs" | "senderSats" | "expect"
> {
    receiverAddress: string;
    senderKey: Uint8Array;
    selectedVtxos: readonly ExtendedVirtualCoin[];
    assetId?: AssetIdValue;
    fareId?: string;
    /** The leaf to authorise. Sent as the request and bound as the expectation
     * from this one field, so a substituted quote cannot pass the check. */
    claimMode?: "recycle" | "purchase";
    /** The exact amount to send. Sent as the request and bound as the
     * expectation from this one field, for the same reason. */
    paymentSats?: bigint;
    /** Declared once, like `paymentSats`: the rebuild checked against the quote carries it. */
    extraPacket?: { type: number; payload: Uint8Array };
    expect: Omit<
        QuoteExpectation,
        "receiverKey" | "senderKey" | "assetId" | "paymentSats" | "extraPacket"
    >;
}

export interface SponsoredQuoteRequest {
    senderInputs: FundingInputValue[];
    receiverAddress: string;
    senderKey: Uint8Array;
    assetId?: AssetIdValue;
    assetUnits?: bigint;
    fareId?: string;
    /** Exact sum of the selected sender input values. */
    senderSats: bigint;
    /** Exact sats the sender contributes to the carrier, bitcoin only. */
    paymentSats?: bigint;
    /** An extra extension packet the payment must carry — an offer's, when
     * funding one. Checked against the quote's echo during verification. */
    extraPacket?: { type: number; payload: Uint8Array };
}

export interface ReceiveQuoteRequest {
    receiverAddress: string;
    senderKey: Uint8Array;
    assetId: AssetIdValue;
    fareId?: string;
    fundingExpiry?: { kind: "height" | "time"; value: bigint };
    /** Opt-in: the receiver pays their own claim fare instead of the sender's. */
    payer?: "receiver";
}

export interface RequestVerifiedReceiveQuoteArgs extends Omit<
    VerifyReceiveQuoteArgs,
    "quote" | "info" | "expect" | "now"
> {
    receiverAddress: string;
    senderKey: Uint8Array;
    assetId: AssetIdValue;
    fareId?: string;
    fundingExpiry?: { kind: "height" | "time"; value: bigint };
    /** Opt-in: the receiver pays their own claim fare instead of the sender's. */
    payer?: "receiver";
    expect: Omit<
        ReceiveQuoteExpectation,
        "receiverAddress" | "senderKey" | "assetId" | "fareId" | "fundingExpiry" | "payer"
    >;
}

export interface RequestVerifiedSponsoredQuoteArgs extends Omit<
    VerifySponsoredQuoteArgs,
    "quote" | "info" | "senderInputs" | "senderSats" | "expect"
> {
    receiverAddress: string;
    senderKey: Uint8Array;
    selectedVtxos: readonly ExtendedVirtualCoin[];
    assetId?: AssetIdValue;
    fareId?: string;
    /** An offer's `extension` funds that offer. Declared once: the expectation
     * below is derived from it, so the request and the check cannot diverge. */
    extraPacket?: { type: number; payload: Uint8Array };
    /** The exact amount to contribute, declared once for the same reason. */
    paymentSats?: bigint;
    expect: Omit<
        SponsoredQuoteExpectation,
        "receiverAddress" | "senderKey" | "assetId" | "extraPacket" | "paymentSats"
    >;
}

// Cheap to repeat: a not_ready refusal is the Taxi's admission check, made before any quote
// work, and a status read is one row.
export const retryDelay = (since: number): number => (Date.now() - since < 2_000 ? 500 : 1_000);

export const requestQuoteWhenReady = async <T>(request: () => Promise<T>): Promise<T> => {
    const start = Date.now();
    const deadline = start + 30_000;
    for (;;) {
        try {
            return await request();
        } catch (cause) {
            if (!(cause instanceof TaxiError && cause.code === "not_ready")) throw cause;
            if (Date.now() >= deadline) throw cause;
            await new Promise<void>((resolve) =>
                setTimeout(
                    resolve,
                    Math.min(retryDelay(start), Math.max(0, deadline - Date.now())),
                ),
            );
            if (Date.now() >= deadline) throw cause;
        }
    }
};

// One arkd session (30 s by default) for the renewal batch, one Taxi reconcile (30 s) to adopt it.
const RENEWAL_WAIT_MS = 90_000;

const errorFrom = (status: number, text: string, where: string): TaxiError => {
    try {
        const body = JSON.parse(text) as ErrorResponse;
        if (body !== null && typeof body.code === "string" && typeof body.error === "string") {
            return new TaxiError(body.code, body.error);
        }
    } catch {
        // Not an ErrorResponse; fall through to the transport-level code.
    }
    return new TaxiError(ClientErrorCode.Http, `taxi: ${where} failed with HTTP ${status}`);
};

export class TaxiClient {
    private readonly baseUrl: string;
    private readonly baseQuery: string;
    private readonly fetchImpl: typeof fetch;
    private readonly eventSourceFactory: ((url: string) => EventSourceLike) | undefined;
    private lastInfo: { at: number; read: Promise<InfoResponse>; ready: boolean } | undefined;

    constructor(opts: TaxiClientOptions) {
        const query = opts.baseUrl.indexOf("?");
        const base = query < 0 ? opts.baseUrl : opts.baseUrl.slice(0, query);
        this.baseUrl = base.replace(/\/+$/, "");
        this.baseQuery = query < 0 ? "" : opts.baseUrl.slice(query + 1);
        this.fetchImpl = opts.fetch ?? globalThis.fetch;
        this.eventSourceFactory = opts.eventSourceFactory;
    }

    private endpoint(path: string): string {
        const url = this.baseUrl + path;
        if (!this.baseQuery) return url;
        return url + (path.includes("?") ? "&" : "?") + this.baseQuery;
    }

    /** A fresh read unless `maxAgeMs` accepts this client's latest one; a failed read is never kept. */
    async info({ maxAgeMs = 0 }: { maxAgeMs?: number } = {}): Promise<InfoResponse> {
        return copyInfo(await this.readInfo(maxAgeMs).read);
    }

    /** Display cached terms while refreshing them once. An in-flight read already counts as fresh. */
    observeInfo(
        update: (terms?: InfoResponse) => void,
        options: { fresh?: boolean; onError?: (error: unknown) => void } = {},
    ): () => void {
        let active = true;
        const { read, reused } = this.readInfo(options.fresh ? 0 : INFO_TTL_MS);
        const refresh = reused && this.lastInfo?.ready;
        void read.then(
            async (terms) => {
                if (!active) return;
                update(copyInfo(terms));
                if (!active || !refresh) return;
                try {
                    const next = this.lastInfo?.read;
                    const current = await (next && next !== read ? next : this.readInfo(0).read);
                    if (active && JSON.stringify(terms) !== JSON.stringify(current))
                        update(copyInfo(current));
                } catch (error) {
                    if (active) options.onError?.(error);
                }
            },
            (error) => {
                if (!active) return;
                update(undefined);
                options.onError?.(error);
            },
        );
        return () => {
            active = false;
        };
    }

    private readInfo(maxAgeMs: number): { read: Promise<InfoResponse>; reused: boolean } {
        const last = this.lastInfo;
        if (last !== undefined && Math.abs(Date.now() - last.at) < maxAgeMs)
            return { read: last.read, reused: true };
        const read = this.request("GET", "/v1/info").then((body) => {
            decodeInfo(body as InfoResponse);
            return body as InfoResponse;
        });
        const entry = { at: Date.now(), read, ready: false };
        this.lastInfo = entry;
        read.then(
            () => {
                entry.ready = true;
            },
            () => {
                if (this.lastInfo === entry) this.lastInfo = undefined;
            },
        );
        return { read, reused: false };
    }

    /** Quotes against a read up to 30 s old. The operator may have changed its policy since, so a
     * refusal of a read made before this call is checked once more against a fresh one. */
    private async quoteAgainstInfo<Q, T>(
        request: () => Promise<Q>,
        verify: (quote: Q, info: InfoResponse) => T,
    ): Promise<T> {
        const { read, reused } = this.readInfo(INFO_TTL_MS);
        let info = copyInfo(await read);
        let earlier = reused;
        const check = async <R>(run: (info: InfoResponse) => R): Promise<R> => {
            try {
                return run(info);
            } catch (error) {
                if (!earlier || !(error instanceof QuoteVerificationError)) throw error;
                earlier = false;
                const fresh = await this.info().catch(() => undefined);
                if (fresh === undefined || JSON.stringify(fresh) === JSON.stringify(info))
                    throw error;
                info = fresh;
                return run(info);
            }
        };
        await check((current) => assertProtocolVersion(current.protocolVersion));
        const quote = await request();
        return check((current) => verify(quote, current));
    }

    async requestQuote(req: QuoteRequest): Promise<QuoteResponse> {
        const wire: QuoteRequestBody = {
            receiverKey: bytesToHex(req.receiverKey),
            senderKey: bytesToHex(req.senderKey),
            senderSats: satsToWire(req.senderSats),
            senderInputs: req.senderInputs.map(fundingInputToWire),
        };
        if (req.assetId !== undefined) wire.assetId = assetIdToWire(req.assetId);
        if (req.claimMode !== undefined) wire.claimMode = req.claimMode;
        if (req.paymentSats !== undefined) wire.paymentSats = satsToWire(req.paymentSats);
        if (req.assetUnits !== undefined) wire.assetUnits = satsToWire(req.assetUnits);
        if (req.fareId !== undefined) wire.fareId = req.fareId;
        if (req.extraPacket !== undefined)
            wire.extraPacket = {
                type: req.extraPacket.type,
                payload: bytesToHex(req.extraPacket.payload),
            };
        const body = (await this.request("POST", "/v1/transfers", wire)) as QuoteResponse;
        decodeQuote(body);
        return body;
    }

    async requestReceiveQuote(req: ReceiveQuoteRequest): Promise<ReceiveQuoteResponse> {
        const wire: ReceiveQuoteRequestBody = {
            receiverAddress: req.receiverAddress,
            senderKey: bytesToHex(req.senderKey),
            assetId: assetIdToWire(req.assetId),
        };
        if (req.fareId !== undefined) wire.fareId = req.fareId;
        if (req.fundingExpiry !== undefined)
            wire.fundingExpiry = {
                kind: req.fundingExpiry.kind,
                value: satsToWire(req.fundingExpiry.value),
            };
        if (req.payer !== undefined) wire.payer = req.payer;
        const body = await this.request("POST", "/v1/receive-quotes", wire);
        decodeReceiveQuote(body);
        return body as ReceiveQuoteResponse;
    }

    async getReceiveQuote(quoteId: string): Promise<ReceiveQuoteResponse> {
        if (!quoteId.length || quoteId.length > 128)
            throw new TaxiError(ClientErrorCode.InvalidResponse, "taxi: invalid receive quote id");
        const body = await this.request("GET", `/v1/receive-quotes/${encodeURIComponent(quoteId)}`);
        decodeReceiveQuote(body);
        return body as ReceiveQuoteResponse;
    }

    async requestVerifiedReceiveQuote(
        raw: RequestVerifiedReceiveQuoteArgs,
    ): Promise<{ verified: VerifiedReceiveQuote }> {
        const request = immutablePlainCopy(raw, "verified receive quote request");
        await preflightReceiveRequest(request);
        return {
            verified: await this.quoteAgainstInfo(
                () => this.requestReceiveQuote(request),
                (quote, info) =>
                    verifyReceiveQuote({
                        quote,
                        info,
                        trustedServerKey: request.trustedServerKey,
                        dust: request.dust,
                        vtxoMinAmount: request.vtxoMinAmount,
                        hrp: request.hrp,
                        now: Math.floor(Date.now() / 1000),
                        expect: {
                            ...request.expect,
                            receiverAddress: request.receiverAddress,
                            senderKey: request.senderKey,
                            assetId: request.assetId,
                            ...(request.fareId === undefined ? {} : { fareId: request.fareId }),
                            ...(request.fundingExpiry === undefined
                                ? {}
                                : { fundingExpiry: request.fundingExpiry }),
                            ...(request.payer === undefined ? {} : { payer: request.payer }),
                        },
                    }),
            ),
        };
    }

    async requestVerifiedQuote(
        args: RequestVerifiedQuoteArgs,
    ): Promise<{ verified: VerifiedQuote; senderInputs: FundingInputValue[] }> {
        const { selectedVtxos, ...options } = args;
        const request = immutablePlainCopy(options, "verified quote request");
        const requestedClaimMode = request.claimMode ?? request.expect.claimMode;
        if (
            request.claimMode !== undefined &&
            request.expect.claimMode !== undefined &&
            request.claimMode !== request.expect.claimMode
        )
            throw new TaxiError(
                ClientErrorCode.InvalidResponse,
                `taxi: claimMode ${request.claimMode} contradicts the expected ${request.expect.claimMode}`,
            );
        const receiver = ArkAddress.decode(request.receiverAddress);
        if (
            receiver.encode() !== request.receiverAddress ||
            receiver.hrp !== request.hrp ||
            bytesToHex(receiver.serverPubKey) !== bytesToHex(request.trustedServerKey)
        )
            throw new Error(
                "taxi: receiver address must be canonical and match the trusted network and server",
            );
        const senderInputs = fundingInputsFromVtxos(selectedVtxos);
        const senderSats = senderInputs.reduce((sum, input) => sum + input.value, 0n);
        const receiverKey = receiver.vtxoTaprootKey;
        const verified = await this.quoteAgainstInfo(
            () =>
                this.requestQuote({
                    ...request,
                    receiverKey,
                    claimMode: requestedClaimMode,
                    senderInputs,
                    senderSats,
                }),
            (quote, info) =>
                verifyQuote({
                    ...request,
                    quote,
                    info,
                    senderInputs,
                    senderSats,
                    expect: {
                        ...request.expect,
                        receiverKey,
                        senderKey: request.senderKey,
                        assetId: request.assetId,
                        claimMode: requestedClaimMode,
                        paymentSats: request.paymentSats,
                        ...(request.extraPacket ? { extraPacket: request.extraPacket } : {}),
                    },
                }),
        );
        return { verified, senderInputs };
    }

    /** Takes a `VerifiedQuote` rather than a transfer id: the only way to obtain
     * one is `verifyQuote`, so a lockup cannot be submitted unverified. */
    async submitLockup(verified: VerifiedQuote, signedLockupTx: string): Promise<LockupResponse> {
        const transferId = assertSignedLockup(verified, signedLockupTx);
        const path = `/v1/transfers/${encodeURIComponent(transferId)}/lockup`;
        const wire: LockupRequestBody = { signedLockupTx };
        return decodeLockup((await this.request("POST", path, wire)) as LockupResponse);
    }

    async prepareAndSubmitLockup(
        verified: VerifiedQuote,
        identity: Identity,
    ): Promise<LockupResponse> {
        return this.submitLockup(verified, await signLockup({ verified, identity }));
    }

    async requestSponsoredQuote(req: SponsoredQuoteRequest): Promise<SponsoredQuoteResponse> {
        const wire: SponsoredQuoteRequestBody = {
            receiverAddress: req.receiverAddress,
            senderKey: bytesToHex(req.senderKey),
            senderSats: satsToWire(req.senderSats),
            senderInputs: req.senderInputs.map(fundingInputToWire),
        };
        if (req.assetId !== undefined) wire.assetId = assetIdToWire(req.assetId);
        if (req.paymentSats !== undefined) wire.paymentSats = satsToWire(req.paymentSats);
        if (req.assetUnits !== undefined) wire.assetUnits = satsToWire(req.assetUnits);
        if (req.fareId !== undefined) wire.fareId = req.fareId;
        if (req.extraPacket !== undefined)
            wire.extraPacket = {
                type: req.extraPacket.type,
                payload: bytesToHex(req.extraPacket.payload),
            };
        const body = (await this.request(
            "POST",
            "/v1/sponsored-transfers",
            wire,
        )) as SponsoredQuoteResponse;
        decodeSponsoredQuote(body);
        return body;
    }

    async requestVerifiedSponsoredQuote(
        args: RequestVerifiedSponsoredQuoteArgs,
    ): Promise<{ verified: VerifiedSponsoredQuote; senderInputs: FundingInputValue[] }> {
        const { selectedVtxos, ...options } = args;
        const request = immutablePlainCopy(options, "verified sponsored quote request");
        const receiver = ArkAddress.decode(request.receiverAddress);
        if (
            receiver.encode() !== request.receiverAddress ||
            receiver.hrp !== request.hrp ||
            bytesToHex(receiver.serverPubKey) !== bytesToHex(request.trustedServerKey)
        )
            throw new Error(
                "taxi: receiver address must be canonical and match the trusted network and server",
            );
        const senderInputs = fundingInputsFromVtxos(selectedVtxos);
        const senderSats = senderInputs.reduce((sum, input) => sum + input.value, 0n);
        const verified = await this.quoteAgainstInfo(
            () => this.requestSponsoredQuote({ ...request, senderInputs, senderSats }),
            (quote, info) =>
                verifySponsoredQuote({
                    ...request,
                    quote,
                    info,
                    senderInputs,
                    senderSats,
                    expect: {
                        ...request.expect,
                        receiverAddress: request.receiverAddress,
                        senderKey: request.senderKey,
                        assetId: request.assetId,
                        extraPacket: request.extraPacket,
                        paymentSats: request.paymentSats,
                    },
                }),
        );
        return { verified, senderInputs };
    }

    /** Takes a `VerifiedSponsoredQuote`: only `verifySponsoredQuote` produces
     * one, so an unverified payment cannot be submitted. */
    async submitSponsoredLockup(
        verified: VerifiedSponsoredQuote,
        signedSponsoredTx: string,
    ): Promise<LockupResponse> {
        const transferId = assertSignedSponsoredPayment(verified, signedSponsoredTx);
        const path = `/v1/sponsored-transfers/${encodeURIComponent(transferId)}/lockup`;
        const wire: LockupRequestBody = { signedLockupTx: signedSponsoredTx };
        return decodeLockup((await this.request("POST", path, wire)) as LockupResponse);
    }

    async prepareAndSubmitSponsoredLockup(
        verified: VerifiedSponsoredQuote,
        identity: Identity,
    ): Promise<LockupResponse> {
        return this.submitSponsoredLockup(
            verified,
            await signSponsoredPayment({ verified, identity }),
        );
    }

    async sponsoredStatus(transferId: string): Promise<TransferStatusResponse> {
        const path = `/v1/sponsored-transfers/${encodeURIComponent(transferId)}`;
        return decodeStatus((await this.request("GET", path)) as TransferStatusResponse);
    }

    /** One liable call: the Taxi validates, binds, signs last and submits.
     * `fill_submission_ambiguous` means the outcome is unknown — poll, never
     * resubmit. The response carries no PSBT bytes. */
    async submitFill(req: {
        operationId: string;
        quoteId: string;
        arkTx: string;
        checkpoints: readonly string[];
        taxiInputIndexes: readonly number[];
        covenantOutputIndex: number;
        assetUnits: bigint;
        validUntil?: number;
    }): Promise<FillStatusResponse> {
        const body = await this.request("POST", "/v1/fills", fillRequestToWire(req));
        return fillStatusFromWire(body);
    }

    async fillStatus(fillId: string): Promise<FillStatusResponse> {
        const path = `/v1/fills/${encodeURIComponent(fillId)}`;
        return fillStatusFromWire(await this.request("GET", path));
    }

    async status(transferId: string): Promise<TransferStatusResponse> {
        const path = `/v1/transfers/${encodeURIComponent(transferId)}`;
        return decodeStatus((await this.request("GET", path)) as TransferStatusResponse);
    }

    /** The Taxi's unsigned payout of funds it holds for `transferId`, spending `ownerCoin` last. */
    async prepareCollect(
        transferId: string,
        ownerCoin: {
            txid: string;
            vout: number;
            tapTree: Uint8Array;
            spendLeaf: Uint8Array;
            operatorKeyTweaks?: readonly Uint8Array[];
        },
    ): Promise<CollectGraphResponse> {
        const path = `/v1/claims/${encodeURIComponent(transferId)}/collect`;
        const body: CollectRequestBody = {
            ownerCoin: {
                txid: ownerCoin.txid,
                vout: ownerCoin.vout,
                tapTree: bytesToHex(ownerCoin.tapTree),
                spendLeaf: bytesToHex(ownerCoin.spendLeaf),
                ...(ownerCoin.operatorKeyTweaks?.length
                    ? { operatorKeyTweaks: ownerCoin.operatorKeyTweaks.map(bytesToHex) }
                    : {}),
            },
        };
        return decodeCollectGraph(await this.request("POST", path, body));
    }

    async completeCollect(
        transferId: string,
        graphId: string,
        signed: { arkTx: string; checkpoints: readonly string[] },
    ): Promise<CollectCompletedResponse> {
        const path = `/v1/claims/${encodeURIComponent(transferId)}/collect/${encodeURIComponent(graphId)}`;
        const body = { arkTx: signed.arkTx, checkpoints: [...signed.checkpoints] };
        return decodeCollectCompleted(await this.request("POST", path, body));
    }

    async listClaims(args: ClaimOwners): Promise<ClaimsSnapshotResponse> {
        return decodeClaimsSnapshot(await this.request("GET", this.claimsPath("/v1/claims", args)));
    }

    subscribeClaims(args: SubscribeClaimsArgs): ClaimSubscription {
        const path = this.claimsPath("/v1/claims/events", args);
        const event = <T>(decode: (value: unknown) => T, callback: (value: T) => void) =>
            decoded("claim", args.onError, decode, callback);
        return this.stream("claim", path, args.onError, [
            ["claims-snapshot", event(decodeClaimsSnapshot, args.onSnapshot)],
            ["claims-changed", event(decodeClaimsChanged, args.onChanged)],
        ]);
    }

    /** One stream of status changes for up to 64 transfers; returns its unsubscribe. */
    subscribeTransfers(args: SubscribeTransfersArgs): () => void {
        const transferIds = [...new Set(args.transferIds)];
        if (transferIds.length === 0 || transferIds.length > MAX_TRANSFER_BATCH)
            throw new TaxiError(
                ClientErrorCode.InvalidTransferBatch,
                `taxi: transfer batch must contain between 1 and ${MAX_TRANSFER_BATCH} unique ids`,
            );
        const query = new URLSearchParams(transferIds.map((id) => ["transfer", id]));
        const event = <T>(decode: (value: unknown) => T, callback: (value: T) => void) =>
            decoded("transfer", args.onError, decode, callback);
        return this.stream("transfer", `/v1/transfers/events?${query}`, args.onError, [
            ["transfers-snapshot", event(decodeTransfersSnapshot, args.onSnapshot)],
            ["transfers-changed", event(decodeTransfersChanged, args.onChanged)],
            ["heartbeat", () => args.onHeartbeat?.()],
        ]);
    }

    private stream(
        what: "claim" | "transfer",
        path: string,
        onError: (error: TaxiError) => void,
        events: [StreamEventName, (data: string) => void][],
    ): () => void {
        // Looked up per subscription: a shared client can predate an EventSource polyfill.
        const eventSourceFactory =
            this.eventSourceFactory ??
            (typeof globalThis.EventSource === "undefined"
                ? undefined
                : (url: string) => new globalThis.EventSource(url) as unknown as EventSourceLike);
        if (eventSourceFactory === undefined) {
            throw new TaxiError(
                ClientErrorCode.EventSourceUnavailable,
                "taxi: EventSource is not available in this environment",
            );
        }

        let source: EventSourceLike;
        try {
            source = eventSourceFactory(this.endpoint(path));
        } catch (cause) {
            throw new TaxiError(
                ClientErrorCode.Network,
                `taxi: ${what} subscription could not connect`,
                {
                    cause,
                },
            );
        }

        const listeners = events.map(
            ([type, handle]) => [type, (event: { data: string }) => handle(event.data)] as const,
        );
        const onTransportError = (event: unknown) =>
            onError(
                new TaxiError(
                    ClientErrorCode.Network,
                    `taxi: ${what} subscription transport error`,
                    {
                        cause: event,
                    },
                ),
            );
        for (const [type, listener] of listeners) source.addEventListener(type, listener);
        source.addEventListener("error", onTransportError);

        let closed = false;
        return () => {
            if (closed) return;
            closed = true;
            for (const [type, listener] of listeners) source.removeEventListener(type, listener);
            source.removeEventListener("error", onTransportError);
            source.close();
        };
    }

    async verifyTransfer(
        verified: VerifiedQuote,
        lockup: LockupResponse,
        config: CovenantSpendConfig,
    ): Promise<CovenantTransfer> {
        const transferId = activeQuoteStateFor(verified).transferId;
        return verifyCovenantTransfer({
            verified,
            lockup,
            status: await this.status(transferId),
            config,
        });
    }

    async verifyIncomingClaim(
        claim: ReceiverClaimWire,
        expect: IncomingClaimExpectation,
        trusted: IncomingClaimTrust,
        config: CovenantSpendConfig,
    ): Promise<CovenantTransfer> {
        return verifyIncomingClaimWithFreshStatus(
            { claim, expect, trusted, config },
            this.status.bind(this),
        );
    }

    async recycle(
        transfer: CovenantTransfer,
        receiverWalletInput: ReceiverWalletInput,
        destination: Uint8Array,
    ): Promise<string> {
        return this.spendThroughRenewal(transfer, (current) =>
            recycle(current, receiverWalletInput, destination),
        );
    }

    async purchase(transfer: CovenantTransfer, destination: Uint8Array): Promise<string> {
        return this.spendThroughRenewal(transfer, (current) => purchase(current, destination));
    }

    /** Retries a spend its covenant's renewal refused, at the coin the Taxi adopts for it. */
    private async spendThroughRenewal(
        transfer: CovenantTransfer,
        spend: (current: CovenantTransfer) => Promise<string>,
    ): Promise<string> {
        const start = Date.now();
        const deadline = start + RENEWAL_WAIT_MS;
        for (let current = transfer; ;) {
            try {
                return await spend(current);
            } catch (cause) {
                const { txid, vout } = current.outpoint;
                if (
                    !(cause instanceof CovenantSpendBusyError) ||
                    !cause.outpoints.includes(`${txid}:${vout}`)
                )
                    throw cause;
                // Status names the spent coin until the watcher adopts its successor, so wait for a move.
                let moved: CovenantTransfer | undefined;
                while (!moved) {
                    if (Date.now() >= deadline) throw cause;
                    await new Promise<void>((resolve) =>
                        setTimeout(resolve, Math.min(retryDelay(start), deadline - Date.now())),
                    );
                    // The caller only ever sees the busy refusal: its capability is released.
                    const status = await this.status(current.transferId).catch(() => undefined);
                    if (status && status.state !== "locked") throw cause;
                    moved =
                        status && (await renewedTransfer(current, status).catch(() => undefined));
                }
                current = moved;
            }
        }
    }

    async refund(
        transfer: CovenantTransfer,
        senderIdentity: Identity,
        senderWalletInput: ReceiverWalletInput,
    ): Promise<string> {
        return this.spendThroughRenewal(transfer, (current) =>
            refund(current, senderIdentity, senderWalletInput),
        );
    }

    private claimsPath(path: string, owners: ClaimOwners): string {
        const receivers = [...new Set(owners.receiverAddresses)];
        const senders = [...new Set(owners.senderKeys ?? [])];
        const total = receivers.length + senders.length;
        if (total === 0 || total > MAX_RECEIVER_BATCH)
            throw new TaxiError(
                ClientErrorCode.InvalidReceiverBatch,
                `taxi: claim batch must contain between 1 and ${MAX_RECEIVER_BATCH} unique receivers and senders`,
            );
        if (senders.some((key) => !/^[0-9a-f]{64}$/.test(key)))
            throw new TaxiError(
                ClientErrorCode.InvalidReceiverBatch,
                "taxi: sender must be a lowercase x-only key",
            );
        const query = new URLSearchParams([
            ...receivers.map((address) => ["receiver", address]),
            ...senders.map((key) => ["sender", key]),
        ]);
        return `${path}?${query.toString()}`;
    }

    private async request(method: string, path: string, body?: unknown): Promise<unknown> {
        const headers: Record<string, string> = { accept: "application/json" };
        if (body !== undefined) headers["content-type"] = "application/json";
        const init: RequestInit = { method, headers };
        if (body !== undefined) init.body = JSON.stringify(body);

        const where = `${method} ${path}`;
        let res: Response;
        let text: string;
        try {
            res = await this.fetchImpl(this.endpoint(path), init);
            text = await res.text();
        } catch (cause) {
            throw new TaxiError(ClientErrorCode.Network, `taxi: ${where} could not be sent`, {
                cause,
            });
        }

        if (!res.ok) throw errorFrom(res.status, text, where);

        try {
            return JSON.parse(text);
        } catch (cause) {
            throw new TaxiError(
                ClientErrorCode.InvalidResponse,
                `taxi: ${where} returned a body that is not JSON`,
                { cause },
            );
        }
    }
}

async function preflightReceiveRequest(request: RequestVerifiedReceiveQuoteArgs): Promise<void> {
    let receiver: ArkAddress;
    try {
        receiver = ArkAddress.decode(request.receiverAddress);
    } catch (cause) {
        throw new TaxiError(ClientErrorCode.InvalidResponse, "taxi: receiver address is invalid", {
            cause,
        });
    }
    if (
        receiver.encode() !== request.receiverAddress ||
        receiver.hrp !== request.hrp ||
        bytesToHex(receiver.serverPubKey) !== bytesToHex(request.trustedServerKey)
    )
        throw new TaxiError(
            ClientErrorCode.InvalidResponse,
            "taxi: receiver address must be canonical and match the trusted network and server",
        );
    if (!(request.senderKey instanceof Uint8Array) || request.senderKey.length !== 32)
        throw new TaxiError(ClientErrorCode.InvalidResponse, "taxi: maker key must be 32 bytes");
    try {
        validatePubkey(request.senderKey, PubT.schnorr);
    } catch (cause) {
        throw new TaxiError(
            ClientErrorCode.InvalidResponse,
            "taxi: maker key is not a curve point",
            {
                cause,
            },
        );
    }
    const deadline = (value: unknown): value is { kind: "height" | "time"; value: bigint } =>
        !!value &&
        typeof value === "object" &&
        ((value as { kind?: unknown }).kind === "height" ||
            (value as { kind?: unknown }).kind === "time") &&
        typeof (value as { value?: unknown }).value === "bigint" &&
        (value as { value: bigint }).value > 0n;
    if (
        !(request.assetId.txid instanceof Uint8Array) ||
        request.assetId.txid.length !== 32 ||
        !Number.isSafeInteger(request.assetId.groupIndex) ||
        request.assetId.groupIndex < 0 ||
        (request.fareId !== undefined &&
            (typeof request.fareId !== "string" ||
                !request.fareId.length ||
                request.fareId.length > 128)) ||
        !(request.trustedServerKey instanceof Uint8Array) ||
        request.trustedServerKey.length !== 32 ||
        typeof request.hrp !== "string" ||
        !request.hrp.length ||
        typeof request.dust !== "bigint" ||
        typeof request.vtxoMinAmount !== "bigint" ||
        request.dust <= 0n ||
        request.vtxoMinAmount <= 0n ||
        typeof request.expect.maxServiceFareSats !== "bigint" ||
        request.expect.maxServiceFareSats < 0n ||
        !deadline(request.expect.minRecoveryLocktime) ||
        !deadline(request.expect.minInputExpiryFloor) ||
        // Unrelated clocks: the floor follows the funding coins' domain.
        request.expect.minRecoveryLocktime.kind !== "time" ||
        (request.fundingExpiry !== undefined && !deadline(request.fundingExpiry))
    )
        throw new TaxiError(
            ClientErrorCode.InvalidResponse,
            "taxi: receive quote expectations are invalid",
        );
    try {
        validatePubkey(request.trustedServerKey, PubT.schnorr);
    } catch (cause) {
        throw new TaxiError(
            ClientErrorCode.InvalidResponse,
            "taxi: trusted server key is not a curve point",
            { cause },
        );
    }
}
