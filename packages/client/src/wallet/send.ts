import {
    ArkAddress,
    Transaction,
    selectCoinsWithAsset,
    type ExtendedVirtualCoin,
    type IWallet,
} from "@arkade-os/sdk";
import {
    QuoteVerificationError,
    TaxiError,
    VerificationErrorCode,
    requestQuoteWhenReady,
    signLockup,
    signSponsoredPayment,
    verifyQuote,
    verifySponsoredQuote,
    type TaxiClient,
    type VerifyQuoteArgs,
    type VerifySponsoredQuoteArgs,
} from "../index";
import {
    fundingInputFromWire,
    fundingInputToWire,
    type AssetIdValue,
    type FundingInputWire,
    type TransferStatusResponse,
} from "@arkade-taxi/protocol";
import { base64, hex } from "@scure/base";
import { retryDelay } from "../client";
import type { Bip21Taxi } from "./requests";
import {
    boundedFetch,
    callerRecoveryMinimum,
    ruleFor,
    taxiAssetId,
    taxiClient,
    vetBitcoinTaxi,
    type ArkadeContext,
    type ProbeRefusal,
    type TaxiInfo,
} from "./context";
import type { TaxiActivity } from "./activity";
import { MAX_SATS, allowsMode, fareBasis, isCanonicalTxid, isHttpUrl, priceFare } from "./wire";

export type DirectTaxiMode = "recycle" | "purchase" | "sponsored";

export interface DirectTaxiTerms {
    mode: DirectTaxiMode;
    /** Absent for sub-dust bitcoin, whose `assetAmount` is then in sats. */
    assetId?: string;
    assetAmount: bigint;
    fareCurrency: "sats" | "asset";
    fareUnits: bigint;
    carrierSats: bigint;
}

export interface PendingTaxiRecord {
    network: string;
    senderKey: string;
    taxiUrl: string;
    operatorKey: string;
    transferId: string;
    expectedTxid: string;
    expectedVout: number;
    mode: DirectTaxiMode;
    receiverAddress: string;
    /** Absent for sub-dust bitcoin, whose `assetAmount` is then in sats. */
    assetId?: string;
    assetAmount: string;
    attempt?: StoredTaxiAttempt;
}

type StoredTaxiAttempt = {
    signed: string;
    senderInputs: FundingInputWire[];
    serverKey: string;
    serverUnrollScript: string;
    hrp: string;
    vtxoMinAmount: string;
    carrierCeiling: string;
    maxFare: { currency: "sats" | "asset"; units: string };
} & (
    | { kind: "covenant"; quote: VerifyQuoteArgs["quote"]; minLocktime: string }
    | { kind: "sponsored"; quote: VerifySponsoredQuoteArgs["quote"] }
);

export class TaxiUnavailableError extends Error {
    constructor(readonly reason: ProbeRefusal | "no-receiver-fare" | "unverifiable") {
        super(`Taxi unavailable: ${reason}`);
        this.name = "TaxiUnavailableError";
    }
}

/** A journaled payment that cannot be read, so it may still be in flight; `key` holds it in storage. */
export class UnreadableTaxiPayment extends Error {
    constructor(
        readonly key: string,
        cause: unknown,
        readonly snapshot?: () => string,
    ) {
        super("Stored Taxi payment is invalid; new payments are blocked", { cause });
        this.name = "UnreadableTaxiPayment";
    }
}

export class PaymentDeclined extends Error {
    constructor() {
        super("Payment cancelled");
        this.name = "PaymentDeclined";
    }
}

export class ReturnedDirectTaxi extends Error {
    constructor(
        readonly record: PendingTaxiRecord,
        message = "Taxi reports a refund. This wallet has not confirmed the payout.",
    ) {
        super(message);
        this.name = "ReturnedDirectTaxi";
    }
}

export class PendingDirectTaxi extends Error {
    constructor(
        readonly record: PendingTaxiRecord,
        private readonly reconcile: () => Promise<string>,
        cause: unknown,
        message = "Payment may have been submitted; retry checks the same transfer",
    ) {
        super(message, { cause });
        this.name = "PendingDirectTaxi";
    }

    async resume(): Promise<string> {
        try {
            return await this.reconcile();
        } catch (cause) {
            if (cause instanceof ReturnedDirectTaxi || cause instanceof FailedDirectTaxi)
                throw cause;
            throw new PendingDirectTaxi(this.record, this.reconcile, cause);
        }
    }
}

/** The Taxi gave up submitting. Kept on record: its reconciler may yet see the lockup land,
 * and arkd may still hold the inputs. */
export class FailedDirectTaxi extends PendingDirectTaxi {
    constructor(
        record: PendingTaxiRecord,
        reconcile: () => Promise<string>,
        readonly failureCode: string,
        readonly failureDetail: string | undefined,
        private readonly forgetRecord: () => void,
    ) {
        const detail = failureDetail ? `: ${failureDetail}` : "";
        super(
            record,
            reconcile,
            undefined,
            `Taxi could not submit this payment${detail} (${failureCode}). ` +
                "It has not been delivered yet; the Taxi operator may still complete it.",
        );
        this.name = "FailedDirectTaxi";
    }

    /** Clears the record only if the Taxi still reports the failure; any other outcome is `resume()`'s,
     * so a payment that landed meanwhile resolves its txid instead of inviting a second send. */
    async forget(): Promise<string | undefined> {
        try {
            return await this.resume();
        } catch (cause) {
            if (!(cause instanceof FailedDirectTaxi)) throw cause;
        }
        this.forgetRecord();
        return undefined;
    }
}

/** Prefer plain coins; asset funding must leave all holdings in spendable sender change. */
export const selectSatsForTaxi = <C extends Pick<ExtendedVirtualCoin, "value" | "assets">>(
    coins: readonly C[],
    required: bigint,
    vtxoMinAmount: bigint,
    dust: bigint,
): C[] => {
    const selected: C[] = [];
    let total = 0n;
    const covered = () => total === required || total - required >= vtxoMinAmount;
    for (const coin of coins
        .filter((coin) => !coin.assets?.length)
        .sort((a, b) => a.value - b.value)) {
        if (covered()) break;
        selected.push(coin);
        total += BigInt(coin.value);
    }
    if (covered()) return selected;
    const assetMinimum = dust > vtxoMinAmount ? dust : vtxoMinAmount;
    const assetCoins = coins
        .filter((coin) => coin.assets?.length)
        .sort((a, b) => a.value - b.value);
    const sufficient = assetCoins.find(
        (coin) => total + BigInt(coin.value) - required >= assetMinimum,
    );
    if (sufficient) return [...selected, sufficient];
    for (const coin of assetCoins) {
        selected.push(coin);
        total += BigInt(coin.value);
        if (total - required >= assetMinimum) return selected;
    }
    if (assetCoins.length && total >= required)
        throw new Error(
            `This Taxi payment needs ${assetMinimum} sats left for spendable asset change`,
        );
    throw new Error("Insufficient sats for this Taxi payment");
};

/** The journaled payment as history records it, at the moment it was signed. */
export const taxiActivityFromPending = (
    record: PendingTaxiRecord,
    createdAt: number,
): TaxiActivity => {
    const attempt = record.attempt;
    return {
        role: "sender",
        network: record.network,
        taxiUrl: record.taxiUrl,
        transferId: record.transferId,
        mode: record.mode,
        ...(record.assetId ? { assetId: record.assetId } : {}),
        units: record.assetAmount,
        ...(attempt
            ? {
                  carrierSats:
                      attempt.kind === "covenant"
                          ? attempt.quote.params.topup
                          : attempt.quote.params.contribution,
                  fare: { currency: attempt.quote.fare.currency, units: attempt.quote.fare.units },
              }
            : {}),
        destination: record.receiverAddress,
        lockupTxid: record.expectedTxid,
        state: "quoted",
        updatedAt: createdAt,
        createdAt,
    };
};

export interface DirectTaxiSendArgs {
    wallet: IWallet;
    network: string;
    taxi: {
        url: string;
        operatorKey?: string;
        fareId?: Bip21Taxi["fareId"];
        payer?: Bip21Taxi["payer"];
    };
    receiverAddress: string;
    /** Absent for sub-dust bitcoin, whose `amount` is then in sats. */
    assetId?: string;
    amount: bigint;
    mode: DirectTaxiMode;
    confirmPayment: (terms: DirectTaxiTerms) => Promise<boolean>;
}

export type TaxiPaymentCoordinator = <T>(key: string, run: () => Promise<T>) => Promise<T>;

export const taxiPaymentKey = (network: string, senderKey: string) =>
    `directTaxiPending:${network}:${senderKey}`;

export interface TaxiSenderDependencies {
    storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    runExclusive: TaxiPaymentCoordinator;
    checkAssetPayment?: (senderKey: string, network: string) => void;
    getContext: () => Promise<ArkadeContext>;
    serverUnrollScript: Uint8Array;
    unreservedCoins: (wallet: IWallet) => Promise<ExtendedVirtualCoin[]>;
    /**
     * Persist the exact input hold before signing. Scope transferId to this wallet/Taxi;
     * reacquire the same hold idempotently across retries and restarts, rejecting changed inputs.
     * A release without a txid means the lockup can never land; one with its txid keeps each
     * input held until it is seen spent. A failed release goes to onHistoryError and never
     * replaces the payment's own outcome.
     */
    reserveInputs?: (
        wallet: IWallet,
        record: PendingTaxiRecord,
        inputs: readonly { txid: string; vout: number }[],
    ) => Promise<{ release(txid?: string): void | Promise<void> }>;
    client?: typeof taxiClient;
    pageProtocol?: string;
    recordActivity?: (activity: TaxiActivity) => void;
    recordStatus?: (
        activity: TaxiActivity,
        status: Awaited<ReturnType<TaxiClient["status"]>>,
    ) => void;
    /** Reports history and reservation-release failures, which never change the payment's outcome. */
    onHistoryError?: (error: unknown) => void;
}

interface StatusFeed {
    /** The newest streamed status not taken yet. */
    take(): TransferStatusResponse | undefined;
    /** From the stream's first status for this transfer until its next error. */
    live(): boolean;
    /** Resolves on the next streamed status, or after `ms`. One waiter at a time. */
    wait(ms: number): Promise<void>;
    close(): void;
}

/** Undefined when no stream can open, which leaves settlement polling as before. */
const statusFeed = (client: TaxiClient, transferId: string): StatusFeed | undefined => {
    let latest: TransferStatusResponse | undefined;
    let live = false;
    let wake = () => {};
    const receive = ({ transfers }: { transfers: TransferStatusResponse[] }) => {
        const status = transfers.find((transfer) => transfer.transferId === transferId);
        if (!status) return;
        latest = status;
        live = true;
        wake();
    };
    try {
        const close = client.subscribeTransfers({
            transferIds: [transferId],
            onSnapshot: receive,
            onChanged: receive,
            onError: () => {
                live = false;
                wake();
            },
        });
        return {
            take: () => {
                const status = latest;
                latest = undefined;
                return status;
            },
            live: () => live,
            wait: (ms) =>
                new Promise<void>((resolve) => {
                    if (latest) return resolve();
                    const timer = setTimeout(() => wake(), ms);
                    wake = () => {
                        clearTimeout(timer);
                        wake = () => {};
                        resolve();
                    };
                }),
            close,
        };
    } catch {
        return undefined;
    }
};

export const createTaxiSender = (deps: TaxiSenderDependencies) => {
    const active = () => {
        deps.signal?.throwIfAborted();
        if (deps.isCurrent?.() === false) throw new Error("Taxi wallet changed");
    };
    const reportHistoryError = (error: unknown): void => {
        try {
            deps.onHistoryError?.(error);
        } catch {
            // Diagnostics cannot change the payment outcome.
        }
    };
    const releaseInputs = async (
        reservation: { release(txid?: string): void | Promise<void> } | undefined,
        txid?: string,
    ): Promise<boolean> => {
        try {
            await reservation?.release(txid);
            return true;
        } catch (error) {
            reportHistoryError(error);
            return false;
        }
    };

    const readPending = (network: string, senderKey: string): PendingTaxiRecord | undefined => {
        active();
        const key = taxiPaymentKey(network, senderKey);
        const raw = deps.storage.getItem(key);
        if (raw === null) return;
        try {
            const record = JSON.parse(raw) as PendingTaxiRecord;
            if (
                record.network !== network ||
                record.senderKey !== senderKey ||
                !["recycle", "purchase", "sponsored"].includes(record.mode) ||
                !isHttpUrl(record.taxiUrl) ||
                typeof record.operatorKey !== "string" ||
                !/^[0-9a-f]{64}$/.test(record.operatorKey) ||
                typeof record.transferId !== "string" ||
                !record.transferId ||
                !isCanonicalTxid(record.expectedTxid) ||
                !Number.isSafeInteger(record.expectedVout) ||
                record.expectedVout < 0 ||
                typeof record.receiverAddress !== "string" ||
                (record.assetId !== undefined &&
                    (typeof record.assetId !== "string" || !record.assetId)) ||
                typeof record.assetAmount !== "string" ||
                !/^[1-9][0-9]*$/.test(record.assetAmount) ||
                (record.assetId === undefined && BigInt(record.assetAmount) > MAX_SATS)
            )
                throw new Error("The stored record has the wrong shape");
            return record;
        } catch (cause) {
            throw new UnreadableTaxiPayment(key, cause, () => raw);
        }
    };

    const clearPending = (record: PendingTaxiRecord) => {
        const key = taxiPaymentKey(record.network, record.senderKey);
        const current = readPending(record.network, record.senderKey);
        if (!current) return;
        if (
            current?.transferId !== record.transferId ||
            current.expectedTxid !== record.expectedTxid
        )
            throw new Error("Stored Taxi payment changed; new payments are blocked");
        deps.storage.removeItem(key);
    };

    const checkOutpoint = (record: PendingTaxiRecord, outpoint: { txid: string; vout: number }) => {
        if (outpoint.txid !== record.expectedTxid || outpoint.vout !== record.expectedVout)
            throw new Error("Taxi returned a different payment transaction");
    };

    const waitForSettlement = async (
        record: PendingTaxiRecord,
        client: TaxiClient,
        reservation: { release(txid?: string): void | Promise<void> } | undefined,
        submit?: () => Promise<void>,
        wallet?: IWallet,
        feed?: StatusFeed,
    ) => {
        const start = Date.now();
        const deadline = start + 30_000;
        const read = () =>
            record.mode === "sponsored"
                ? client.sponsoredStatus(record.transferId)
                : client.status(record.transferId);
        let last: TransferStatusResponse | undefined;
        /** The txid once paid, undefined while the outcome is open; throws on any other end. */
        const settle = async (status: TransferStatusResponse): Promise<string | undefined> => {
            active();
            last = status;
            if (status.transferId !== record.transferId)
                throw new Error("Taxi returned a different transfer");
            if (status.outpoint) checkOutpoint(record, status.outpoint);
            try {
                deps.recordStatus?.(taxiActivityFromPending(record, status.updatedAt), status);
            } catch (error) {
                reportHistoryError(error);
            }
            if (
                status.outpoint &&
                ["locked", "recycled", "purchased", "recovered", "refunded"].includes(status.state)
            ) {
                clearPending(record);
                await releaseInputs(reservation, record.expectedTxid);
                if (status.state === "refunded") throw new ReturnedDirectTaxi(record);
                if (status.state === "recovered")
                    throw new ReturnedDirectTaxi(
                        record,
                        "Taxi holds this payment for you; no new payment was sent.",
                    );
                return record.expectedTxid;
            }
            if (
                status.state === "expired" &&
                !status.outpoint &&
                !status.spentTxid &&
                (!status.submissionPhase || status.submissionPhase === "failed")
            ) {
                // The record stays until the coins are free, so the next resume retries a failed release.
                if (await releaseInputs(reservation)) clearPending(record);
                throw new ReturnedDirectTaxi(
                    record,
                    status.submissionPhase === "failed"
                        ? "A coin of this payment was spent elsewhere, so the Taxi dropped it; no payment was sent."
                        : "Taxi quote expired before payment submission; no payment was sent.",
                );
            }
            // A failure code on any other phase is a retry the Taxi has scheduled.
            if (
                status.state === "locking" &&
                status.submissionPhase === "failed" &&
                status.failureCode
            )
                throw new FailedDirectTaxi(
                    record,
                    () => resumeStoredPayment(record, wallet),
                    status.failureCode,
                    status.failureDetail,
                    () => {
                        if (!readPending(record.network, record.senderKey))
                            throw new Error(
                                "This Taxi payment is no longer on record; check your history before sending again",
                            );
                        clearPending(record);
                    },
                );
            if (status.state !== "quoted") submit = undefined;
            if (status.state === "quoted" && submit) {
                try {
                    await submit();
                    submit = undefined;
                } catch (cause) {
                    if (!(cause instanceof TaxiError && cause.code === "not_ready")) throw cause;
                }
            } else if (!["quoted", "locking", "recovering"].includes(status.state)) {
                throw new Error(`Taxi transfer is ${status.state}; its outcome is not confirmed`);
            }
            return undefined;
        };
        while (Date.now() < deadline) {
            active();
            // A stream is silent while the transfer stays quoted, so a pending submit retries on the timer.
            const status =
                feed?.take() ??
                (!feed?.live()
                    ? await read()
                    : submit && last?.state === "quoted"
                      ? last
                      : undefined);
            const txid = status && (await settle(status));
            if (txid) return txid;
            const delay = Math.min(retryDelay(start), Math.max(0, deadline - Date.now()));
            await (feed?.live()
                ? feed.wait(delay)
                : new Promise<void>((resolve) => setTimeout(resolve, delay)));
        }
        // A stream can stall or fail after its snapshot; read once before calling the outcome open.
        if (feed) {
            const txid = await settle(await read());
            if (txid) return txid;
        }
        throw new Error("Taxi payment outcome is not confirmed");
    };

    const resumeStoredPayment = async (record: PendingTaxiRecord, wallet?: IWallet) => {
        active();
        const client = (deps.client ?? taxiClient)(record.taxiUrl, boundedFetch);
        const info = await client.info();
        active();
        if (info.operatorKey !== record.operatorKey) throw new Error("Taxi operator key changed");
        const attempt = record.attempt;
        if (attempt && info.serverKey !== attempt.serverKey)
            throw new Error("Taxi uses a different Arkade server");
        if (!wallet || !deps.reserveInputs)
            throw new Error("Wallet input reservation is required to resume Taxi sends");
        const reservation = attempt
            ? await deps.reserveInputs(wallet, record, attempt.senderInputs)
            : undefined;
        const feed = statusFeed(client, record.transferId);
        return waitForSettlement(
            record,
            client,
            reservation,
            async () => {
                if (!attempt)
                    throw new Error("The original Taxi payment authorization is unavailable");
                const receiver = ArkAddress.decode(record.receiverAddress);
                if (
                    receiver.encode() !== record.receiverAddress ||
                    receiver.hrp !== attempt.hrp ||
                    hex.encode(receiver.serverPubKey) !== attempt.serverKey
                )
                    throw new Error("The original Taxi receiver does not match the trusted server");
                const assetId = record.assetId ? taxiAssetId(record.assetId) : undefined;
                const units = BigInt(record.assetAmount);
                const exact = assetId ? {} : { paymentSats: units };
                const senderInputs = attempt.senderInputs.map((input) =>
                    fundingInputFromWire(input),
                );
                const common = {
                    info,
                    trustedServerKey: hex.decode(attempt.serverKey),
                    trustedServerUnrollScript: hex.decode(attempt.serverUnrollScript),
                    vtxoMinAmount: BigInt(attempt.vtxoMinAmount),
                    hrp: attempt.hrp,
                    senderInputs,
                    senderSats: senderInputs.reduce((sum, input) => sum + input.value, 0n),
                    ...(assetId ? { assetUnits: units } : {}),
                };
                const maxFare = {
                    currency: attempt.maxFare.currency,
                    units: BigInt(attempt.maxFare.units),
                    ...(attempt.maxFare.currency === "asset" ? { assetId } : {}),
                };
                const validateOriginal = (verified: {
                    quote: { transferId: string };
                    envelope: { arkTx: string; covenantOutputIndex: number };
                }) => {
                    if (verified.quote.transferId !== record.transferId)
                        throw new Error("The stored Taxi transfer changed");
                    checkOutpoint(record, {
                        txid: Transaction.fromPSBT(base64.decode(verified.envelope.arkTx)).id,
                        vout: verified.envelope.covenantOutputIndex,
                    });
                };
                if (attempt.kind === "sponsored" && record.mode === "sponsored") {
                    const verified = verifySponsoredQuote({
                        ...common,
                        quote: attempt.quote,
                        expect: {
                            receiverAddress: record.receiverAddress,
                            senderKey: hex.decode(record.senderKey),
                            assetId,
                            maxFare,
                            maxContributionSats: BigInt(attempt.carrierCeiling),
                            ...exact,
                        },
                    });
                    validateOriginal(verified);
                    const result = await client.submitSponsoredLockup(verified, attempt.signed);
                    checkOutpoint(record, result.outpoint);
                    if (result.txid !== record.expectedTxid)
                        throw new Error("Taxi returned a different payment transaction");
                } else if (attempt.kind === "covenant" && record.mode !== "sponsored") {
                    const verified = verifyQuote({
                        ...common,
                        quote: attempt.quote,
                        expect: {
                            receiverKey: receiver.vtxoTaprootKey,
                            senderKey: hex.decode(record.senderKey),
                            assetId,
                            maxFare,
                            maxTopupSats: BigInt(attempt.carrierCeiling),
                            minLocktime: BigInt(attempt.minLocktime),
                            claimMode: record.mode,
                            recoveryRecipient: "sender",
                            ...exact,
                        },
                    });
                    validateOriginal(verified);
                    const result = await client.submitLockup(verified, attempt.signed);
                    checkOutpoint(record, result.outpoint);
                    if (result.txid !== record.expectedTxid)
                        throw new Error("Taxi returned a different payment transaction");
                } else throw new Error("The stored Taxi payment mode changed");
            },
            wallet,
            feed,
        ).finally(() => feed?.close());
    };

    const restorePending = (record: PendingTaxiRecord, wallet: IWallet) =>
        new PendingDirectTaxi(record, () => resumeStoredPayment(record, wallet), undefined);

    const getPendingDirectTaxi = async (wallet: IWallet, network: string) => {
        const record = readPending(network, hex.encode(await wallet.identity.xOnlyPublicKey()));
        return record && restorePending(record, wallet);
    };

    /** Journals a signed payment and records it at once: a submit that throws never reaches waitForSettlement. */
    const journalDirectTaxi = (record: PendingTaxiRecord): void => {
        active();
        deps.storage.setItem(
            taxiPaymentKey(record.network, record.senderKey),
            JSON.stringify(record),
        );
        // History only describes the payment, so a record it cannot read must not stop it.
        try {
            deps.recordActivity?.(taxiActivityFromPending(record, Math.floor(Date.now() / 1000)));
        } catch (error) {
            reportHistoryError(error);
        }
    };

    const withTaxiPaymentLock = async <T>(
        wallet: Pick<IWallet, "identity">,
        network: string,
        run: (senderKey: string) => Promise<T>,
    ): Promise<T> => {
        const senderKey = hex.encode(await wallet.identity.xOnlyPublicKey());
        return deps.runExclusive(taxiPaymentKey(network, senderKey), () => {
            active();
            return run(senderKey);
        });
    };

    /** Resumes the journaled payment only when it is this transfer, under the lock a new send takes. */
    const resumePendingDirectTaxi = async (
        wallet: IWallet,
        network: string,
        transferId: string,
    ): Promise<string | undefined> => {
        return withTaxiPaymentLock(wallet, network, async (senderKey) => {
            const record = readPending(network, senderKey);
            return record?.transferId === transferId
                ? restorePending(record, wallet).resume()
                : undefined;
        });
    };

    const sendDirectTaxi = async (args: DirectTaxiSendArgs): Promise<string> => {
        if (args.taxi.payer === "sender" && (!args.assetId || args.mode === "recycle"))
            throw new Error(
                "This request requires sender-covered delivery without receiver repayment",
            );
        return withTaxiPaymentLock(args.wallet, args.network, async (senderKey) => {
            deps.checkAssetPayment?.(senderKey, args.network);
            const pending = readPending(args.network, senderKey);
            if (pending) throw restorePending(pending, args.wallet);
            return sendDirectTaxiLocked(args, senderKey);
        });
    };

    interface QuotePlan {
        selected: ExtendedVirtualCoin[];
        fareId: string;
        maxFare: { currency: "sats" | "asset"; units: bigint; assetId?: AssetIdValue };
        /** The most the Taxi may advance: one whole dust unit. */
        carrierCeiling: bigint;
        payment: { assetId: AssetIdValue; assetUnits: bigint } | { paymentSats: bigint };
    }

    const assetPlan = async (
        info: TaxiInfo,
        ctx: ArkadeContext,
        { wallet, taxi, amount, mode }: DirectTaxiSendArgs,
        assetId: string,
    ): Promise<QuotePlan> => {
        const rule = ruleFor(info, assetId);
        if (!rule?.enabled) throw new Error("Taxi does not carry this asset");
        if (!allowsMode(rule.claim, mode)) throw new Error(`Taxi does not support ${mode} claims`);
        const { currency, base } = fareBasis(mode, ctx.dust, amount);
        const offered = rule.fares.filter((fare) => fare.currency === currency);
        const fare = taxi.fareId
            ? offered.find((candidate) => candidate.id === taxi.fareId)
            : offered[0];
        if (!fare) throw new Error(`Taxi offers no ${mode === "recycle" ? "sats" : "asset"} fare`);
        const fareUnits = priceFare(fare.pricing, base);
        if (fareUnits === undefined) throw new Error("Taxi fare has an invalid rate");
        const available = await deps.unreservedCoins(wallet);
        const requiredUnits = amount + (currency === "sameAsset" ? fareUnits : 0n);
        const { selected, totalAssetAmount } = selectCoinsWithAsset(
            available,
            assetId,
            requiredUnits,
        );
        const hasAssetChange =
            totalAssetAmount > requiredUnits ||
            selected.some((coin) =>
                coin.assets?.some((held) => held.assetId !== assetId && held.amount > 0n),
            );
        const requiredSats =
            (currency === "sats" ? fareUnits : 0n) +
            (hasAssetChange ? (ctx.dust > ctx.vtxoMinAmount ? ctx.dust : ctx.vtxoMinAmount) : 0n);
        let selectedSats = selected.reduce((sum, coin) => sum + BigInt(coin.value), 0n);
        for (const coin of available
            .filter((coin) => !coin.assets?.length)
            .sort((a, b) => a.value - b.value)) {
            if (selectedSats >= requiredSats) break;
            selected.push(coin);
            selectedSats += BigInt(coin.value);
        }
        if (selectedSats < requiredSats)
            throw new Error("Insufficient sats for the Taxi fare and asset change");
        const id = taxiAssetId(assetId);
        return {
            selected,
            fareId: fare.id,
            maxFare: {
                currency: currency === "sats" ? "sats" : "asset",
                units: fareUnits,
                ...(currency === "sameAsset" ? { assetId: id } : {}),
            },
            carrierCeiling: ctx.dust,
            payment: { assetId: id, assetUnits: amount },
        };
    };

    const bitcoinPlan = async (
        info: TaxiInfo,
        ctx: ArkadeContext,
        { wallet, taxi, receiverAddress, amount, mode }: DirectTaxiSendArgs,
    ): Promise<QuotePlan> => {
        if (mode !== "recycle") throw new Error("Only recycle preserves an exact sub-dust amount");
        const offer = vetBitcoinTaxi(info, ctx, {
            receiverAddress,
            amount,
            operatorKey: taxi.operatorKey,
            fareId: taxi.fareId,
        });
        if (!offer.ok) throw new TaxiUnavailableError(offer.reason);
        if (!offer.modes.includes(mode)) throw new Error(`Taxi does not support ${mode} claims`);
        const available = await deps.unreservedCoins(wallet);
        return {
            selected: selectSatsForTaxi(
                available,
                amount + offer.fareUnits,
                ctx.vtxoMinAmount,
                ctx.dust,
            ),
            fareId: offer.fare.id,
            maxFare: { currency: "sats", units: offer.fareUnits },
            carrierCeiling: offer.topup,
            payment: { paymentSats: amount },
        };
    };

    /** A Taxi predating paymentSats quotes its own advance; no response field says so, only the client's binding. */
    const exactly = <T>(quote: () => Promise<T>): Promise<T> =>
        requestQuoteWhenReady(() => {
            active();
            return quote();
        }).catch((cause: unknown) => {
            if (
                cause instanceof QuoteVerificationError &&
                cause.code === VerificationErrorCode.PaymentSats
            )
                throw new Error("This Taxi can't carry an exact sub-dust amount", { cause });
            throw cause;
        });

    const sendDirectTaxiLocked = async (
        args: DirectTaxiSendArgs,
        senderKey: string,
    ): Promise<string> => {
        const { wallet, network, taxi, receiverAddress, assetId, amount, mode } = args;
        if (amount <= 0n) throw new Error("Asset amount must be positive");
        if (deps.pageProtocol === "https:" && new URL(taxi.url).protocol !== "https:")
            throw new Error("Taxi must use HTTPS");
        const ctx = await deps.getContext();
        const client = (deps.client ?? taxiClient)(taxi.url, boundedFetch);
        const info = await client.info();
        if (info.serverKey !== hex.encode(ctx.serverKey))
            throw new Error("Taxi uses a different Arkade server");
        if (taxi.operatorKey && info.operatorKey !== taxi.operatorKey)
            throw new Error("Taxi operator key changed");
        if (BigInt(info.dust) !== ctx.dust || BigInt(info.vtxoMinAmount) !== ctx.vtxoMinAmount)
            throw new Error("Taxi uses different carrier limits");
        if (info.paused) throw new Error("Taxi is paused");
        const plan =
            assetId === undefined
                ? await bitcoinPlan(info, ctx, args)
                : await assetPlan(info, ctx, args, assetId);
        const { selected, maxFare } = plan;
        const request = {
            receiverAddress,
            senderKey: await wallet.identity.xOnlyPublicKey(),
            selectedVtxos: selected,
            ...plan.payment,
            fareId: plan.fareId,
            trustedServerKey: ctx.serverKey,
            trustedServerUnrollScript: deps.serverUnrollScript,
            vtxoMinAmount: ctx.vtxoMinAmount,
            hrp: ctx.hrp,
        };
        // `callerMinimum` bounds funding liveness, a different clock.
        const minLocktime = mode === "sponsored" ? 0n : callerRecoveryMinimum();
        const quoted =
            mode === "sponsored"
                ? {
                      kind: "sponsored" as const,
                      ...(await exactly(() =>
                          client.requestVerifiedSponsoredQuote({
                              ...request,
                              expect: { maxContributionSats: plan.carrierCeiling, maxFare },
                          }),
                      )),
                  }
                : {
                      kind: "covenant" as const,
                      ...(await exactly(() =>
                          client.requestVerifiedQuote({
                              ...request,
                              claimMode: mode,
                              expect: {
                                  maxTopupSats: plan.carrierCeiling,
                                  maxFare,
                                  minLocktime,
                                  claimMode: mode,
                                  recoveryRecipient: "sender",
                              },
                          }),
                      )),
                  };
        const { verified } = quoted;
        if (hex.encode(verified.params.operatorKey) !== info.operatorKey)
            throw new Error("Taxi operator key changed");
        const terms: DirectTaxiTerms = {
            mode,
            assetId,
            assetAmount: amount,
            fareCurrency: verified.quote.fare.currency,
            fareUnits: BigInt(verified.quote.fare.units),
            carrierSats:
                "topup" in verified.params ? verified.params.topup : verified.params.contribution,
        };
        active();
        if (!(await args.confirmPayment(terms))) throw new PaymentDeclined();
        active();
        if (Date.now() / 1000 >= verified.quote.expiresAt)
            throw new Error("Taxi quote expired; request a new quote");
        const fresh = await deps.unreservedCoins(wallet);
        if (
            selected.some(
                (coin) =>
                    !fresh.some((other) => other.txid === coin.txid && other.vout === coin.vout),
            )
        )
            throw new Error("Selected coins are no longer available");
        const expectedTxid = Transaction.fromPSBT(base64.decode(verified.envelope.arkTx)).id;
        const expectedVout = verified.envelope.covenantOutputIndex;
        const transferId = verified.quote.transferId;
        const record: PendingTaxiRecord = {
            network,
            senderKey,
            taxiUrl: taxi.url,
            operatorKey: info.operatorKey,
            transferId,
            expectedTxid,
            expectedVout,
            mode,
            receiverAddress,
            assetId,
            assetAmount: amount.toString(),
        };
        if (!deps.reserveInputs)
            throw new Error("Wallet input reservation is required for Taxi sends");
        active();
        const reservation = await deps.reserveInputs(wallet, record, quoted.senderInputs);
        let signed: string;
        try {
            active();
            signed =
                quoted.kind === "sponsored"
                    ? await signSponsoredPayment({
                          verified: quoted.verified,
                          identity: wallet.identity,
                      })
                    : await signLockup({
                          verified: quoted.verified,
                          identity: wallet.identity,
                      });
            record.attempt = {
                signed,
                senderInputs: quoted.senderInputs.map(fundingInputToWire),
                serverKey: hex.encode(ctx.serverKey),
                serverUnrollScript: hex.encode(request.trustedServerUnrollScript),
                hrp: ctx.hrp,
                vtxoMinAmount: ctx.vtxoMinAmount.toString(),
                carrierCeiling: plan.carrierCeiling.toString(),
                maxFare: { currency: maxFare.currency, units: maxFare.units.toString() },
                ...(quoted.kind === "sponsored"
                    ? { kind: "sponsored", quote: quoted.verified.quote }
                    : {
                          kind: "covenant",
                          quote: quoted.verified.quote,
                          minLocktime: minLocktime.toString(),
                      }),
            };
            journalDirectTaxi(record);
        } catch (error) {
            await releaseInputs(reservation);
            throw error;
        }
        const submit = async () => {
            active();
            const result =
                quoted.kind === "sponsored"
                    ? await client.submitSponsoredLockup(quoted.verified, signed)
                    : await client.submitLockup(quoted.verified, signed);
            if (
                result.txid !== expectedTxid ||
                result.outpoint.txid !== expectedTxid ||
                result.outpoint.vout !== expectedVout
            )
                throw new Error("Taxi returned a different payment transaction");
        };
        // Opened before the lockup POST so its snapshot can land while that request is in flight.
        const feed = statusFeed(client, record.transferId);
        try {
            try {
                await submit();
            } catch (cause) {
                if (!(cause instanceof TaxiError && cause.code === "not_ready")) throw cause;
                return await waitForSettlement(record, client, reservation, submit, wallet, feed);
            }
            return await waitForSettlement(record, client, reservation, undefined, wallet, feed);
        } catch (cause) {
            active();
            if (cause instanceof ReturnedDirectTaxi || cause instanceof FailedDirectTaxi)
                throw cause;
            throw new PendingDirectTaxi(record, () => resumeStoredPayment(record, wallet), cause);
        } finally {
            feed?.close();
        }
    };

    return {
        sendDirectTaxi,
        getPendingDirectTaxi,
        resumePendingDirectTaxi,
        journalDirectTaxi,
        withTaxiPaymentLock,
    };
};
