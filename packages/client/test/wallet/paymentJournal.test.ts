import { beforeEach, expect, it } from "vitest";
import {
    assetPaymentJournal,
    checkTaxiPayments,
    type TaxiPaymentStatus,
    UnreadableAssetPayment,
} from "../../src/wallet/paymentJournal";
const values = new Map<string, string>();
const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
        values.set(key, value);
    },
    removeItem: (key: string) => {
        values.delete(key);
    },
};
const { readAssetPayment, storeAssetPayment } = assetPaymentJournal(storage);

const pending = {
    quoteId: "quote-1",
    arkAddress: "original-recipient",
    assetId: "asset",
    amount: "500",
    payAmountSats: "1000",
};

beforeEach(() => {
    values.clear();
});

it.each(["{", "{}"])("names the storage key it refuses to read, for corrupt state %s", (raw) => {
    storeAssetPayment("sender", "network", pending);
    const stored = "pending-asset-payment:network:sender";
    storage.setItem(stored, raw);
    let refusal: unknown;
    try {
        readAssetPayment("sender", "network");
    } catch (error) {
        refusal = error;
    }
    expect(refusal).toBeInstanceOf(UnreadableAssetPayment);
    expect(refusal).toHaveProperty("key", stored);
    expect(refusal).toHaveProperty(
        "message",
        "Stored asset payment is unreadable; refusing a new payment",
    );
});

it.each(["before reporting", "during backup"])("keeps a replacement written %s", async (when) => {
    const key = "pending-asset-payment:network:sender";
    storage.setItem(key, "{");
    const result = await new Promise<TaxiPaymentStatus>((resolve) => {
        checkTaxiPayments(
            {
                storage: {
                    ...storage,
                    setItem: (copy, raw) => {
                        storage.setItem(copy, raw);
                        if (when === "during backup")
                            storeAssetPayment("sender", "network", pending);
                    },
                },
                direct: async () => undefined,
                asset: async () => {
                    try {
                        return readAssetPayment("sender", "network");
                    } finally {
                        if (when === "before reporting")
                            storeAssetPayment("sender", "network", pending);
                    }
                },
            },
            (status) => {
                if (status.state !== "checking") resolve(status);
            },
        );
    });
    if (result.state !== "unreadable") throw new Error(result.state);
    expect(result.discard()).toBe(true);
    expect(readAssetPayment("sender", "network")).toEqual(pending);
    expect(values.size).toBe(when === "during backup" ? 2 : 1);
});
