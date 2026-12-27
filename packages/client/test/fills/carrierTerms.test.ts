import { describe, expect, it } from "vitest";
import { carrierTermsFromJson, carrierTermsToJson, type TaxiCarrierTerms } from "../../src/fills";

const purchase: TaxiCarrierTerms = {
    mode: "purchase",
    physicalSats: 330n,
    loanSats: 0n,
    receiptSats: 0n,
    serviceFareSats: 5n,
    pricedSats: 335n,
    expiresAt: 5_000,
};

const receiver: TaxiCarrierTerms = {
    mode: "recycle_receiver",
    quoteId: "q-2",
    physicalSats: 330n,
    loanSats: 330n,
    receiptSats: 0n,
    serviceFareSats: 0n,
    pricedSats: 0n,
    expiresAt: 5_000,
    taxiUrl: "https://taxi.example.com",
    taxiKey: "11".repeat(32),
};

describe("carrier terms", () => {
    it("round-trips each mode as canonical JSON", () => {
        expect(carrierTermsToJson(purchase)).toEqual({
            mode: "purchase",
            physical_sats: "330",
            loan_sats: "0",
            receipt_sats: "0",
            service_fare_sats: "5",
            priced_sats: "335",
            expires_at: 5_000,
        });
        expect(carrierTermsToJson(receiver)).toEqual({
            mode: "recycle_receiver",
            quote_id: "q-2",
            physical_sats: "330",
            loan_sats: "330",
            receipt_sats: "0",
            service_fare_sats: "0",
            priced_sats: "0",
            expires_at: 5_000,
            taxi_url: "https://taxi.example.com",
            taxi_key: "11".repeat(32),
        });
        for (const terms of [purchase, receiver])
            expect(carrierTermsFromJson(carrierTermsToJson(terms))).toEqual(terms);
    });

    it.each([
        [{ ...carrierTermsToJson(purchase), taxi_url: "https://x" }, "unknown key 'taxi_url'"],
        [
            { ...carrierTermsToJson(receiver), loan_sats: "328" },
            "loan_sats must equal physical_sats",
        ],
        [
            { ...carrierTermsToJson(purchase), priced_sats: "2" },
            "physical carrier plus the service fare",
        ],
        [
            { ...carrierTermsToJson(receiver), service_fare_sats: "1" },
            "service_fare_sats must be zero",
        ],
        [{ ...carrierTermsToJson(purchase), quote_id: "q" }, "unknown key 'quote_id'"],
        [{ ...carrierTermsToJson(receiver), mode: "recycle" }, "mode 'recycle' is unknown"],
    ])("refuses inconsistent terms", (json, error) => {
        expect(() => carrierTermsFromJson(json)).toThrow(error);
    });
});
