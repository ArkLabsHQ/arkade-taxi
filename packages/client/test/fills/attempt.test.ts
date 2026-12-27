import { describe, expect, it } from "vitest";
import {
    decodeTaxiAttempt,
    detachTaxiJsonObject,
    encodeTaxiAttempt,
    TaxiAttemptPhaseError,
    type TaxiAttempt,
} from "../../src/fills";

describe("the carrier attempt envelope", () => {
    it("decodes only the envelope this build wrote", () => {
        const quoted: TaxiAttempt = {
            phase: "quoted",
            snapshot: { b: 1, a: [true, null] },
            binding: { q: "x" },
        };
        const encoded = encodeTaxiAttempt(quoted);
        expect(encoded).toBe(
            '{"v":1,"phase":"quoted","snapshot":{"a":[true,null],"b":1},"binding":{"q":"x"}}',
        );
        expect(decodeTaxiAttempt(encoded)).toEqual(quoted);
        const unsorted = JSON.stringify({ v: 1, ...quoted });
        expect(encodeTaxiAttempt(decodeTaxiAttempt(unsorted))).toBe(encoded);
        expect(() => decodeTaxiAttempt('{"v":2,"phase":"prepared","snapshot":{}}')).toThrow(
            "version",
        );
        expect(() => decodeTaxiAttempt('{"v":1,"phase":"quoted","snapshot":{}}')).toThrow(
            "no quote binding",
        );
        expect(() =>
            encodeTaxiAttempt({
                phase: "settled",
                snapshot: {},
                binding: {},
                fillTxid: "AB".repeat(32),
            }),
        ).toThrow("not canonical");
        expect(() => detachTaxiJsonObject({ amount: 1n }, "snapshot")).toThrow("bigint");
        expect(() => detachTaxiJsonObject({ at: new Date() }, "snapshot")).toThrow("live instance");
        expect(() => detachTaxiJsonObject({ n: 2 ** 53 }, "snapshot")).toThrow(
            "exactly representable",
        );
    });

    it("keeps the pinned inputs when an unknown phase is quarantined", () => {
        const input = { txid: "ab".repeat(32), vout: 2 };
        let caught: unknown;
        try {
            decodeTaxiAttempt(
                JSON.stringify({ v: 1, phase: "warping", snapshot: { inputs: [input] } }),
            );
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(TaxiAttemptPhaseError);
        expect((caught as TaxiAttemptPhaseError).snapshot).toEqual({ inputs: [input] });
    });

    it("preserves own __proto__ keys through copies", () => {
        const parsed = JSON.parse('{"__proto__":{"evil":1},"quote":"q-1"}') as object;
        const copy = detachTaxiJsonObject(parsed, "snapshot");
        expect(Object.keys(copy)).toEqual(["__proto__", "quote"]);
        expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    });
});
