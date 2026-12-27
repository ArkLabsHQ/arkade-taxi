import type { TaxiCarrierTerms } from "./types";

const decimal = (value: unknown, field: string): bigint => {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
        throw new Error(`carrier terms ${field} is not a canonical decimal string`);
    return BigInt(value);
};

const rejectUnknown = (raw: Record<string, unknown>, mode: TaxiCarrierTerms["mode"]): void => {
    const allowed = new Set([
        "mode",
        "physical_sats",
        "loan_sats",
        "receipt_sats",
        "service_fare_sats",
        "priced_sats",
        "expires_at",
        ...(mode === "recycle_receiver" ? ["quote_id", "taxi_url", "taxi_key"] : []),
    ]);
    for (const key of Object.keys(raw))
        if (!allowed.has(key)) throw new Error(`carrier terms has unknown key '${key}'`);
};

const positiveDecimal = (value: unknown, field: string): bigint => {
    const parsed = decimal(value, field);
    if (parsed <= 0n) throw new Error(`carrier terms ${field} must be positive`);
    return parsed;
};

export const carrierTermsToJson = (terms: TaxiCarrierTerms): Record<string, unknown> => ({
    mode: terms.mode,
    ...(terms.quoteId === undefined ? {} : { quote_id: terms.quoteId }),
    physical_sats: terms.physicalSats.toString(),
    loan_sats: terms.loanSats.toString(),
    receipt_sats: terms.receiptSats.toString(),
    service_fare_sats: terms.serviceFareSats.toString(),
    priced_sats: terms.pricedSats.toString(),
    expires_at: terms.expiresAt,
    ...(terms.taxiUrl === undefined ? {} : { taxi_url: terms.taxiUrl }),
    ...(terms.taxiKey === undefined ? {} : { taxi_key: terms.taxiKey }),
});

export const carrierTermsFromJson = (value: unknown): TaxiCarrierTerms => {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new Error("carrier terms is not an object");
    const raw = value as Record<string, unknown>;
    const mode = raw.mode;
    if (mode !== "purchase" && mode !== "recycle_receiver")
        throw new Error(`carrier terms mode '${String(mode)}' is unknown`);
    rejectUnknown(raw, mode);
    const quoteId = raw.quote_id;
    if (mode === "recycle_receiver") {
        if (typeof quoteId !== "string" || quoteId.length === 0 || quoteId.length > 128)
            throw new Error(
                "carrier terms quote_id must be a non-empty bounded string on a recycle",
            );
    } else if (quoteId !== undefined) {
        throw new Error("carrier terms quote_id is only meaningful on a recycle");
    }
    const expiresAt = raw.expires_at;
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
        throw new Error("carrier terms expires_at is not a safe positive unix second");
    }
    const physicalSats = positiveDecimal(raw.physical_sats, "physical_sats");
    const loanSats = decimal(raw.loan_sats, "loan_sats");
    const receiptSats = decimal(raw.receipt_sats, "receipt_sats");
    const serviceFareSats = decimal(raw.service_fare_sats, "service_fare_sats");
    const pricedSats = decimal(raw.priced_sats, "priced_sats");
    if (mode === "recycle_receiver") {
        if (loanSats !== physicalSats)
            throw new Error(
                "carrier terms loan_sats must equal physical_sats on a recycle_receiver",
            );
        if (receiptSats !== 0n)
            throw new Error("carrier terms receipt_sats must be zero on a recycle_receiver");
        if (serviceFareSats !== 0n)
            throw new Error("carrier terms service_fare_sats must be zero on a recycle_receiver");
        if (pricedSats !== 0n)
            throw new Error("carrier terms priced_sats must be zero on a recycle_receiver");
    } else {
        if (loanSats !== 0n) throw new Error("carrier terms loan_sats must be zero on a purchase");
        if (receiptSats !== 0n)
            throw new Error("carrier terms receipt_sats must be zero on a purchase");
        if (serviceFareSats < 0n)
            throw new Error("carrier terms service_fare_sats must not be negative");
        if (pricedSats !== physicalSats + serviceFareSats)
            throw new Error(
                "carrier terms priced sats is not the physical carrier plus the service fare",
            );
    }
    const taxiUrl = raw.taxi_url;
    const taxiKey = raw.taxi_key;
    if (mode === "recycle_receiver") {
        if (typeof taxiUrl !== "string" || taxiUrl.length === 0 || taxiUrl.length > 512)
            throw new Error(
                "carrier terms taxi_url must be a non-empty bounded string on a recycle_receiver",
            );
        if (typeof taxiKey !== "string" || !/^[0-9a-f]{64}$/.test(taxiKey))
            throw new Error(
                "carrier terms taxi_key must be 64 lowercase hex on a recycle_receiver",
            );
    }
    return {
        mode,
        ...(mode === "recycle_receiver" ? { quoteId: quoteId as string } : {}),
        physicalSats,
        loanSats,
        receiptSats,
        serviceFareSats,
        pricedSats,
        expiresAt,
        ...(mode === "recycle_receiver"
            ? { taxiUrl: taxiUrl as string, taxiKey: taxiKey as string }
            : {}),
    };
};
