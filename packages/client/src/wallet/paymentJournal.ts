import { type PendingDirectTaxi, UnreadableTaxiPayment, type TaxiSenderDependencies } from "./send";
type Storage = TaxiSenderDependencies["storage"];
export interface PendingAssetPayment {
    quoteId: string;
    arkAddress: string;
    assetId: string;
    amount: string;
    payAmountSats: string;
}

const key = (sender: string, network: string) => `pending-asset-payment:${network}:${sender}`;

/** A journaled payment that cannot be read, so it may still be in flight; `key` holds it in storage. */
export class UnreadableAssetPayment extends Error {
    readonly key: string;
    constructor(
        key: string,
        cause: unknown,
        readonly snapshot?: () => string,
    ) {
        super("Stored asset payment is unreadable; refusing a new payment", { cause });
        this.name = "UnreadableAssetPayment";
        this.key = key;
    }
}

export function assetPaymentJournal(storage: Storage) {
    const readAssetPayment = (sender: string, network: string): PendingAssetPayment | undefined => {
        const stored = key(sender, network);
        const raw = storage.getItem(stored);
        if (raw === null) return undefined;
        try {
            const value = JSON.parse(raw) as Partial<PendingAssetPayment>;
            if (
                !value ||
                typeof value !== "object" ||
                !["quoteId", "arkAddress", "assetId"].every(
                    (field) =>
                        typeof value[field as keyof PendingAssetPayment] === "string" &&
                        value[field as keyof PendingAssetPayment],
                ) ||
                ![value.amount, value.payAmountSats].every(
                    (amount) => typeof amount === "string" && /^[1-9][0-9]*$/.test(amount),
                )
            )
                throw new Error("The stored record has the wrong shape");
            return value as PendingAssetPayment;
        } catch (cause) {
            throw new UnreadableAssetPayment(stored, cause, () => raw);
        }
    };

    const storeAssetPayment = (sender: string, network: string, value: PendingAssetPayment) => {
        storage.setItem(key(sender, network), JSON.stringify(value));
        if (JSON.stringify(readAssetPayment(sender, network)) !== JSON.stringify(value))
            throw new Error("Cannot retain the asset payment before funding");
    };

    const clearAssetPayment = (sender: string, network: string, quoteId: string) => {
        if (readAssetPayment(sender, network)?.quoteId !== quoteId)
            throw new Error("Asset payment changed while checking");
        storage.removeItem(key(sender, network));
    };
    return { readAssetPayment, storeAssetPayment, clearAssetPayment };
}

export type TaxiPaymentStatus =
    | { state: "checking" | "clear" | "failed" }
    | {
          state: "pending";
          found: { payment?: PendingDirectTaxi; assetPayment?: PendingAssetPayment };
      }
    | { state: "unreadable"; unreadableKey: string; discard: () => boolean };

function unreadable(
    storage: Storage,
    error: UnreadableTaxiPayment | UnreadableAssetPayment,
): TaxiPaymentStatus {
    const { key } = error;
    const snapshot = error.snapshot?.() ?? storage.getItem(key);
    return {
        state: "unreadable",
        unreadableKey: key,
        discard: () => {
            try {
                if (snapshot === null || storage.getItem(key) !== snapshot) return true;
                const copy = `${key}:discarded:${Math.floor(Date.now() / 1000)}`;
                if (storage.getItem(copy) !== null) return false;
                storage.setItem(copy, snapshot);
                if (storage.getItem(copy) !== snapshot) return false;
                if (storage.getItem(key) === snapshot) storage.removeItem(key);
                return true;
            } catch {
                return false;
            }
        },
    };
}

/** Check both journals before allowing another payment. Returns a cancellation function. */
export function checkTaxiPayments(
    deps: {
        storage: Storage;
        direct: () => Promise<PendingDirectTaxi | undefined>;
        asset: () => Promise<PendingAssetPayment | undefined>;
    },
    update: (status: TaxiPaymentStatus) => void,
): () => void {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async (attempt = 0) => {
        let result: TaxiPaymentStatus;
        try {
            const [payment, assetPayment] = await Promise.all([deps.direct(), deps.asset()]);
            result =
                payment || assetPayment
                    ? { state: "pending", found: { payment, assetPayment } }
                    : { state: "clear" };
        } catch (error) {
            if (!active) return;
            if (error instanceof UnreadableTaxiPayment || error instanceof UnreadableAssetPayment) {
                try {
                    result = unreadable(deps.storage, error);
                } catch {
                    result = { state: "failed" };
                }
            } else if (attempt < 3) {
                timer = setTimeout(() => void run(attempt + 1), 1000 * 2 ** attempt);
                return;
            } else result = { state: "failed" };
        }
        if (active) update(result);
    };
    update({ state: "checking" });
    void run();
    return () => {
        active = false;
        clearTimeout(timer);
    };
}
