import { describe, expect, it } from "vitest";
import { decodeTaxiParams, encodeTaxiParams } from "../../src/wallet/index";

const decode = (query: string) => decodeTaxiParams(new URLSearchParams(query));
const TAXI = "http://localhost:7080";

describe("Taxi request params", () => {
    it("reads who repays the carrier, and the Taxi only when it is not the default", () => {
        expect(decode("ark=ark1x&taxi=receiver")).toEqual({ payer: "receiver" });
        expect(decode(`taxi=sender&taxiurl=${encodeURIComponent(TAXI)}`)).toEqual({
            payer: "sender",
            url: TAXI,
        });
    });

    it("matches names and values in any case, and keeps the first of each", () => {
        const query = `TAXI=Receiver&taxi=sender&TaxiUrl=${encodeURIComponent(TAXI)}&taxiurl=https%3A%2F%2Fother.example`;
        expect(decode(query)).toEqual({ payer: "receiver", url: TAXI });
    });

    it.each([
        ["no taxi", "ark=ark1x"],
        ["an unknown payer", "taxi=maybe"],
        ["the old url form", "taxi=https%3A%2F%2Ftaxi.example&taxipayer=receiver"],
        ["a taxiurl that is not http", "taxi=receiver&taxiurl=ftp%3A%2F%2Ftaxi.example"],
        ["a taxiurl alone", `taxiurl=${encodeURIComponent(TAXI)}`],
    ])("ignores %s without throwing", (_, query) => {
        expect(decode(query)).toBeUndefined();
    });

    it("writes params it reads back", () => {
        expect(encodeTaxiParams()).toBe("");
        expect(encodeTaxiParams({ payer: "receiver" })).toBe("&taxi=receiver");
        const params = encodeTaxiParams({ payer: "sender", url: TAXI });
        expect(params).toBe(`&taxi=sender&taxiurl=${encodeURIComponent(TAXI)}`);
        expect(decode(params.slice(1))).toEqual({ payer: "sender", url: TAXI });
    });

    it("trims padding and ignores ambiguous base URLs", () => {
        const request = (url: string) =>
            decode(`taxi=receiver&taxiurl=+${encodeURIComponent(url)}+`);
        expect(request(TAXI)?.url).toBe(TAXI);
        for (const url of ["https://a.test/wrong service", "https://a@b.test", TAXI + "#x"]) {
            expect(request(url)).toBeUndefined();
        }
    });
});
