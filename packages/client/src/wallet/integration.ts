import type { IWallet } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { TaxiActivityStore, taxiActivityKey, type TaxiActivity } from "./activity";
import { arkadeTaxi, taxiSpendableCoins, type ArkadeTaxiOptions } from "./arkade";
import type { AssetFundingQuote, AssetRfqSendDeps } from "./assetRfqWorkflow";
import { arkadeContextOf, boundedFetch, taxiClient } from "./context";
import { assetPaymentJournal } from "./paymentJournal";
import { bindSwapPayments } from "./assetPayments";
import {
    createReceiveSession,
    type ReceiveSessionLocks,
    type ReceiveSessionOptions,
    type ReceiveSessionStorage,
} from "./receiveSession";
import { createTaxiSender, type DirectTaxiSendArgs } from "./send";
import { createTaxiInputReservations } from "./taxiInputReservations";

type Operator = ArkadeTaxiOptions["operator"];
type Server = Operator & { url: string; checkpointTapscript: string };
type Send = Omit<DirectTaxiSendArgs, "network"> & { operatorInfo: Server };
type Receive = Omit<
    ReceiveSessionOptions,
    | "network"
    | "signerPubkey"
    | "operatorUrl"
    | "serverUnrollScript"
    | "context"
    | "storage"
    | "isCurrent"
    | "wallet"
> & { wallet: IWallet; operatorInfo: Server };

export interface TaxiWalletOptions {
    storage: ReceiveSessionStorage;
    /** Read the persisted wallet identity synchronously, including before a peer's storage event. */
    getWalletId?: () => string | undefined;
    tipHeight?: (network: string) => Promise<number>;
    urlForNetwork?: (network: string) => string | undefined;
    locks?: ReceiveSessionLocks | null;
    pageProtocol?: string;
    onError?: (error: unknown, message: string) => void;
}

const paymentStorage = (
    storage: ReceiveSessionStorage,
    check: () => void,
): ReceiveSessionStorage => ({
    get length() {
        return storage.length;
    },
    key: (index) => storage.key(index),
    getItem: (key) => {
        check();
        return storage.getItem(key);
    },
    setItem: (key, value) => {
        check();
        storage.setItem(key, value);
    },
    removeItem: (key) => {
        check();
        storage.removeItem(key);
    },
});

/** Shares the activity store, input holds, payment journals and lock across send and receive. */
export function createTaxiWallet(options: TaxiWalletOptions) {
    const { storage, onError, urlForNetwork } = options;
    const pageProtocol = options.pageProtocol ?? globalThis.location?.protocol;
    const activity = new TaxiActivityStore({
        storage,
        client: (url) => taxiClient(url),
        onError,
        pageProtocol,
    });
    const journal = assetPaymentJournal(storage);
    const reservations = createTaxiInputReservations({ storage, onError });
    const context = (operator: Operator) =>
        arkadeContextOf(operator, async () => {
            if (!options.tipHeight) throw new Error("Trusted chain height is unavailable");
            return options.tipHeight(operator.network);
        });
    const session = () => {
        const signal = activity.resetSignal;
        const owner = options.getWalletId?.();
        const isCurrent = () =>
            !signal.aborted &&
            (!options.getWalletId || (!!owner && owner === options.getWalletId()));
        const guarded = paymentStorage(storage, () => {
            signal.throwIfAborted();
            if (!isCurrent()) throw new Error("Taxi wallet changed");
        });
        return { signal, isCurrent, storage: guarded };
    };
    const sender = (operator?: Server, serverUrl = operator?.url, scope = session()) => {
        return createTaxiSender({
            ...scope,
            pageProtocol,
            runExclusive: async (key, run) => {
                const locks =
                    options.locks === undefined ? globalThis.navigator?.locks : options.locks;
                if (!locks) throw new Error("This browser cannot safely coordinate Taxi payments");
                return locks.request(key, run);
            },
            checkAssetPayment: (senderKey, network) => {
                if (journal.readAssetPayment(senderKey, network))
                    throw new Error("Check asset payment before starting another");
            },
            getContext: async () => {
                if (!operator) throw new Error("Trusted Arkade context is unavailable");
                return context(operator);
            },
            serverUnrollScript: hex.decode(operator?.checkpointTapscript ?? ""),
            unreservedCoins: taxiSpendableCoins,
            reserveInputs: (wallet, record, inputs) => {
                if (!serverUrl)
                    throw new Error("Trusted Arkade server is unavailable for payment recovery");
                return createTaxiInputReservations({ storage: scope.storage, onError }).reserve(
                    wallet,
                    record.network,
                    serverUrl,
                    `taxi-send:${record.taxiUrl}:${record.transferId}`,
                    [...inputs],
                    Boolean(record.attempt),
                );
            },
            recordActivity: activity.record,
            recordStatus: activity.recordStatus,
            onHistoryError: (error) =>
                onError?.(error, "cannot record the Taxi payment in history"),
        });
    };
    const getPendingDirectTaxi = (wallet: IWallet, network: string, serverUrl: string) =>
        sender(undefined, serverUrl).getPendingDirectTaxi(wallet, network);
    const resumePendingDirectTaxi = (
        wallet: IWallet,
        network: string,
        transferId: string,
        serverUrl: string,
    ) => sender(undefined, serverUrl).resumePendingDirectTaxi(wallet, network, transferId);
    const checkTaxiPayment = async (
        record: TaxiActivity,
        wallet: IWallet | undefined,
        serverUrl: string,
    ) => {
        const key = taxiActivityKey(record);
        const current = () =>
            activity
                .read(record.network)
                .find((r) => r.createdAt === record.createdAt && taxiActivityKey(r) === key);
        const stored = current();
        if (!stored) return;
        const { isCurrent } = session();
        await activity.refresh(stored);
        if (!isCurrent() || stored.role !== "sender" || !wallet) return;
        const fresh = current();
        if (!fresh || fresh.state === "gone") return;
        if (fresh.submissionPhase === "failed" && fresh.state !== "expired") return;
        await resumePendingDirectTaxi(wallet, record.network, record.transferId, serverUrl);
    };
    const receive = ({ operatorInfo, wallet, ...overrides }: Receive) =>
        createReceiveSession({
            wallet,
            activity,
            pageProtocol,
            onError,
            locks: options.locks,
            network: operatorInfo.network,
            operatorUrl: operatorInfo.url,
            signerPubkey: operatorInfo.signerPubkey,
            serverUnrollScript: operatorInfo.checkpointTapscript,
            context: context(operatorInfo),
            taxiUrl: urlForNetwork?.(operatorInfo.network),
            pending: () => getPendingDirectTaxi(wallet, operatorInfo.network, operatorInfo.url),
            ...overrides,
            ...session(),
            signal: overrides.signal
                ? AbortSignal.any([activity.resetSignal, overrides.signal])
                : activity.resetSignal,
        });
    const assetPayment = <Q extends AssetFundingQuote, R>({
        operatorInfo,
        wallet,
        ...deps
    }: Pick<
        AssetRfqSendDeps<Q, R>,
        "quoteAssetPayment" | "acceptAssetPayment" | "ui" | "refusal"
    > & { operatorInfo: Operator; wallet: IWallet }): AssetRfqSendDeps<Q, R> => ({
        ...deps,
        senderKey: () => wallet.identity.xOnlyPublicKey(),
        arkade: context(operatorInfo),
        fetch: boundedFetch,
        pageProtocol: pageProtocol ?? "",
        unreservedCoins: () => taxiSpendableCoins(wallet),
        onError: (error, message) => onError?.(error, message ?? "cannot pay the asset request"),
    });
    const withTaxiPaymentLock: ReturnType<typeof createTaxiSender>["withTaxiPaymentLock"] = (
        ...args
    ) => sender().withTaxiPaymentLock(...args);
    let payments:
        { isCurrent: () => boolean; bind: ReturnType<typeof bindSwapPayments> } | undefined;
    const swapPayments: ReturnType<typeof bindSwapPayments> = (adapter) => {
        if (!payments?.isCurrent()) {
            const scope = session();
            payments = {
                isCurrent: scope.isCurrent,
                bind: bindSwapPayments({
                    journal: assetPaymentJournal(scope.storage),
                    lock: sender(undefined, undefined, scope).withTaxiPaymentLock,
                    pending: getPendingDirectTaxi,
                    onError,
                }),
            };
        }
        return payments.bind(adapter);
    };
    return {
        activity,
        journal,
        swapPayments,
        reservations,
        receive,
        assetPayment,
        forOperator: (
            operator: Operator,
            wallet?: ArkadeTaxiOptions["wallet"],
            url = urlForNetwork?.(operator.network),
        ) => arkadeTaxi({ operator, wallet, url, onError, pageProtocol }),
        getPendingDirectTaxi,
        resumePendingDirectTaxi,
        checkTaxiPayment,
        withTaxiPaymentLock,
        getPendingAssetPayment: async (wallet: Pick<IWallet, "identity">, network: string) =>
            journal.readAssetPayment(hex.encode(await wallet.identity.xOnlyPublicKey()), network),
        sendDirectTaxi: ({ operatorInfo, ...args }: Send) =>
            sender(operatorInfo).sendDirectTaxi({ ...args, network: operatorInfo.network }),
    };
}
