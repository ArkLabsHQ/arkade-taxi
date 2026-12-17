import { describe, expect, it } from "vitest";
import { ArkAddress, asset } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { PROTOCOL_VERSION, assetIdToWire } from "@arkade-taxi/protocol";
import { taxiAssetId } from "../src/index";
import { vetAssetTaxi, type TaxiInfo } from "../src/wallet/context";

const serverKey = new Uint8Array(32).fill(1);
const receiverAddress = new ArkAddress(serverKey, new Uint8Array(32).fill(3), "tark").encode();
const ctx = { serverKey, hrp: "tark", dust: 330n, vtxoMinAmount: 1n };
const ASSET = asset.AssetId.create("12".repeat(32), 7).toString();
const ask = { receiverAddress, assetId: ASSET, amount: 10_000n };
const sats = { id: "sats", currency: "sats", pricing: { kind: "flat", units: "0" } };
const share = {
    id: "share",
    currency: "sameAsset",
    pricing: { kind: "proportional", bps: 100, minUnits: "5", maxUnits: "50" },
};
const info = (rule: Record<string, unknown>, changes: Record<string, unknown> = {}) =>
    ({
        protocolVersion: PROTOCOL_VERSION,
        operatorKey: "44".repeat(32),
        serverKey: hex.encode(serverKey),
        arkdUrl: "https://arkd.example",
        dust: "330",
        vtxoMinAmount: "1",
        maxPerPaymentTopupSats: "1000",
        paused: false,
        assetRules: [
            {
                assetId: assetIdToWire(taxiAssetId(ASSET)),
                enabled: true,
                claim: "either",
                maxTopupSats: null,
                fares: [sats, share],
                ...rule,
            },
        ],
        ...changes,
    }) as unknown as TaxiInfo;

describe("vetAssetTaxi", () => {
    it("prices recycle in sats on dust, and the other modes in the asset on the amount", () => {
        expect(vetAssetTaxi(info({}), ctx, ask)).toMatchObject({
            ok: true,
            offers: [
                { mode: "recycle", fareId: "sats", units: 0n },
                { mode: "purchase", fareId: "share", units: 50n },
                { mode: "sponsored", fareId: "share", units: 50n },
            ],
        });
        expect(vetAssetTaxi(info({}), ctx, { ...ask, amount: 100n })).toMatchObject({
            offers: [{}, { units: 5n }, { units: 5n }],
        });
    });

    it.each([
        ["recycle", ["recycle", "sponsored"]],
        ["purchase", ["purchase", "sponsored"]],
    ])("offers sponsored whatever the claim rule, here %s", (claim, modes) => {
        const vetted = vetAssetTaxi(info({ claim }), ctx, ask);
        expect(vetted.ok && vetted.offers.map((offer) => offer.mode)).toEqual(modes);
    });

    it("leaves out a fare it cannot price", () => {
        const broken = { ...share, pricing: { ...share.pricing, bps: 20_000 } };
        const vetted = vetAssetTaxi(info({ fares: [sats, broken] }), ctx, ask);
        expect(vetted.ok && vetted.offers).toEqual([
            { mode: "recycle", fareId: "sats", units: 0n },
        ]);
    });

    it.each([
        ["paused", info({}, { paused: true })],
        ["asset-not-served", info({ enabled: false })],
        ["server-key-mismatch", info({}, { serverKey: "22".repeat(32) })],
        ["carrier-limits-mismatch", info({}, { dust: "331" })],
        ["loan-cap-below-dust", info({}, { maxPerPaymentTopupSats: "329" })],
    ])("refuses a Taxi that is %s", (reason, taxi) => {
        expect(vetAssetTaxi(taxi, ctx, ask)).toEqual({ ok: false, reason });
    });
});
