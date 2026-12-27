import { afterEach, describe, expect, it, vi } from "vitest";
import { ArkAddress } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { arkadeTaxi, TAXI_CHECK_MS } from "../../src/wallet/arkade";
import { boundedFetch, type AssetTaxiOffer, type BitcoinTaxiOffer } from "../../src/wallet/context";
import {
    planAssetRequest,
    planAssetSend,
    planBitcoinRequest,
    planSubdustSend,
    planTaxiRequest,
    probeAssetRequest,
    probeFreeBitcoinTaxi,
    taxiParamsFor,
    taxiSendRequest,
    taxiSendTarget,
    taxiTargetFor,
    vetFreeBitcoinTaxi,
} from "../../src/wallet/planning";

const DEFAULT = "https://taxi.example";
const OTHER = "http://localhost:7080";
const offer = (
    mode: AssetTaxiOffer["mode"],
    units: bigint,
    fareId = `${mode}-${units}`,
): AssetTaxiOffer => ({
    mode,
    fareId,
    units,
});
const taxi = (...offers: AssetTaxiOffer[]) => ({ ok: true as const, info: {} as never, offers });
const send = {
    payer: "receiver" as const,
    amount: 10n,
    balance: 10n,
    sats: 0n,
    dust: 330n,
};

describe("planAssetSend", () => {
    it.each([
        [
            "free recycle, which the receiver repays",
            { taxi: taxi(offer("recycle", 0n), offer("sponsored", 0n)) },
            "recycle",
        ],
        [
            "no recycle without the receiver asking",
            { payer: undefined, balance: 20n, sats: 330n, taxi: taxi(offer("recycle", 0n)) },
            "refuse",
        ],
        [
            "free sponsored for any receiver",
            { payer: "sender", taxi: taxi(offer("sponsored", 0n)) },
            "sponsored",
        ],
        [
            "a plain send over a paid Taxi",
            { balance: 11n, sats: 660n, taxi: taxi(offer("sponsored", 1n)) },
            "normal",
        ],
        [
            "paid recycle when a plain send is short",
            { balance: 20n, sats: 335n, taxi: taxi(offer("recycle", 5n)) },
            "recycle",
        ],
        [
            "paid sponsored when a plain send is short",
            { balance: 11n, taxi: taxi(offer("sponsored", 1n)) },
            "sponsored",
        ],
        [
            "nothing a priced Taxi cannot fund",
            { balance: 11n, sats: 4n, taxi: taxi(offer("recycle", 5n), offer("sponsored", 2n)) },
            "refuse",
        ],
        [
            "never purchase on a direct send",
            { balance: 20n, taxi: taxi(offer("purchase", 0n)) },
            "refuse",
        ],
    ] as const)("chooses %s", (_, changes, kind) => {
        const plan = planAssetSend({ ...send, ...changes });
        expect(plan.kind === "taxi" ? plan.mode : plan.kind).toBe(kind);
    });

    it("plans the cheapest fare it can fund, and names it", () => {
        const plan = planAssetSend({
            ...send,
            balance: 13n,
            taxi: taxi(
                offer("sponsored", 9n, "dear"),
                offer("sponsored", 2n, "cheap"),
                offer("sponsored", 2n, "later"),
            ),
        });
        expect(plan).toEqual({ kind: "taxi", mode: "sponsored", fareId: "cheap", fare: 2n });
    });

    it("counts the change carrier a partial recycle needs", () => {
        const partial = { ...send, balance: 20n, taxi: taxi(offer("recycle", 0n)) };
        expect(planAssetSend({ ...partial, sats: 329n }).kind).toBe("refuse");
        expect(planAssetSend({ ...partial, sats: 330n })).toMatchObject({
            mode: "recycle",
            fare: 0n,
        });
    });

    it("sends plainly whenever it can: in full, or partly with two carriers", () => {
        expect(planAssetSend({ ...send, payer: undefined }).kind).toBe("normal");
        expect(planAssetSend({ ...send, payer: undefined, balance: 20n, sats: 659n }).kind).toBe(
            "refuse",
        );
        expect(planAssetSend({ ...send, payer: undefined, balance: 20n, sats: 660n }).kind).toBe(
            "normal",
        );
    });

    it("names the Taxi's refusal when nothing else funds the send", () => {
        const paused = { ok: false as const, reason: "paused" as const };
        expect(planAssetSend({ ...send, balance: 20n, taxi: paused })).toEqual({
            kind: "refuse",
            taxiRefusal: "paused",
        });
    });
});

describe("planSubdustSend", () => {
    const free: BitcoinTaxiOffer = {
        ok: true,
        info: {} as never,
        topup: 330n,
        fare: { id: "sats" } as never,
        fareUnits: 0n,
        fares: [],
        modes: ["recycle", "sponsored"],
    };

    it("carries the exact amount for free when the receiver repays", () => {
        expect(planSubdustSend("receiver", free)).toEqual({
            kind: "taxi",
            mode: "recycle",
            fareId: "sats",
            fare: 0n,
        });
    });

    it.each([
        ["the receiver did not ask", undefined, free],
        ["the receiver cannot repay", "sender", free],
        ["the Taxi cannot carry it", "receiver", { ok: false, reason: "paused" }],
        ["the fare is not free", "receiver", { ...free, fareUnits: 1n, modes: ["sponsored"] }],
    ] as const)("sends a plain sub-dust coin when %s", (_, payer, vetted) => {
        expect(planSubdustSend(payer, vetted as BitcoinTaxiOffer)).toEqual({ kind: "subdust" });
    });
});

describe("planTaxiRequest", () => {
    it.each([
        [{ asset: true, serves: true, freeRecycle: true, canRepay: true }, "receiver"],
        [{ asset: true, serves: true, freeRecycle: true, canRepay: false }, "sender"],
        [{ asset: true, serves: true, freeRecycle: false, canRepay: true }, "sender"],
        [{ asset: true, serves: false, freeRecycle: false, canRepay: true }, undefined],
        [{ asset: false, serves: true, freeRecycle: true, canRepay: true }, "receiver"],
        [{ asset: false, serves: true, freeRecycle: true, canRepay: false }, undefined],
        [{ asset: false, serves: true, freeRecycle: false, canRepay: true }, undefined],
    ])("asks %o of the sender as %s", (facts, payer) => {
        expect(planTaxiRequest(facts)).toBe(payer);
    });
});

describe("Taxi URL in a request", () => {
    it("names a Taxi only when it is not the network's default", () => {
        expect(taxiParamsFor("receiver", DEFAULT, DEFAULT)).toEqual({ payer: "receiver" });
        expect(taxiParamsFor("sender", OTHER, DEFAULT)).toEqual({ payer: "sender", url: OTHER });
        expect(taxiParamsFor("receiver", OTHER, undefined)).toEqual({
            payer: "receiver",
            url: OTHER,
        });
    });

    it("resolves an unnamed Taxi to the network's default, or to none", () => {
        expect(taxiTargetFor({ payer: "receiver" }, DEFAULT)).toEqual({
            url: DEFAULT,
            payer: "receiver",
        });
        expect(taxiTargetFor({ payer: "sender", url: OTHER }, DEFAULT)).toEqual({
            url: OTHER,
            payer: "sender",
        });
        expect(taxiTargetFor({ payer: "receiver" }, undefined)).toBeUndefined();
        expect(taxiTargetFor(undefined, DEFAULT)).toBeUndefined();
    });
});

describe("planning a receive request", () => {
    const SERVER = new Uint8Array(32).fill(0xaa);
    const SIGNER = hex.encode(SERVER);
    const OPERATOR = "cd".repeat(32);
    const ASSET = "aa".repeat(34);
    const RECEIVER = new ArkAddress(SERVER, new Uint8Array(32).fill(1), "tark").encode();
    type Fare = [id: string, currency: "sats" | "sameAsset", units: number];
    const rule = (asset: string | null, claim: "recycle" | "either", fares: Fare[]) => ({
        assetId: asset,
        enabled: true,
        claim,
        maxTopupSats: null,
        unclaimedMode: "reclaim",
        fares: fares.map(([id, currency, units]) => ({
            id,
            currency,
            pricing: { kind: "flat", units: String(units) },
        })),
    });
    const info = (assetRules: object[], paused = false) => ({
        protocolVersion: 1,
        operatorKey: OPERATOR,
        serverKey: SIGNER,
        arkdUrl: "http://operator.local",
        dust: "330",
        vtxoMinAmount: "1",
        assetRules,
        maxPerPaymentTopupSats: "100000",
        paused,
    });
    let taxis = 0;
    const serve = (body: object) =>
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(JSON.stringify(body))),
        );
    const taxiUrl = () => `https://taxi-planning-${++taxis}.test`;
    const request = (value: number, assetId?: string, satoshis = 0) => {
        const script = hex.encode(ArkAddress.decode(RECEIVER).pkScript);
        const getSpendableVtxos = vi.fn(async () => [{ script, value }]);
        const service = arkadeTaxi({
            operator: {
                network: "regtest",
                signerPubkey: SIGNER,
                dust: 330n,
                vtxoMinAmount: 1n,
                vtxoTreeExpiry: 144n,
            },
            url: taxiUrl(),
            wallet: { getSpendableVtxos } as never,
        });
        return service.request({ assetId, satoshis, receiverAddress: RECEIVER });
    };

    it.each([
        [330, ASSET, 0, "receiver"],
        [329, ASSET, 0, "sender"],
        [230, undefined, 100, "receiver"],
        [229, undefined, 100, undefined],
        [329, undefined, 0, "receiver"],
    ] as const)(
        "checks claim coins for %i sats, asset %s, amount %i",
        async (coin, asset, sats, payer) => {
            serve(
                info([
                    rule("*", "either", [["free", "sats", 0]]),
                    rule(null, "either", [
                        ["paid", "sats", 5],
                        ["free", "sats", 0],
                    ]),
                ]),
            );
            const result = await request(coin, asset, sats);
            expect(result?.payer).toBe(payer);
            if (payer) expect(result?.operatorKey).toBe(OPERATOR);
        },
    );

    it("never adds a late Taxi to a request that was already shown", async () => {
        vi.useFakeTimers();
        try {
            let reply!: (response: Response) => void;
            vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (reply = resolve)));
            const result = request(330, ASSET);
            await vi.advanceTimersByTimeAsync(TAXI_CHECK_MS);
            expect(await result).toBeUndefined();
            reply(new Response(JSON.stringify(info([rule("*", "either", [["free", "sats", 0]])]))));
            await vi.advanceTimersByTimeAsync(1);
            expect(await result).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });
    const tip = vi.fn(async () => 0n);
    const ctx = (assetId = ASSET) => ({
        serverKey: SERVER,
        hrp: "tark",
        dust: 330n,
        vtxoMinAmount: 1n,
        locktimeDomain: "height" as const,
        clock: tip,
        assetId,
        receiverAddress: RECEIVER,
        fetch: boundedFetch,
        pageProtocol: "https:",
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        expect(tip).not.toHaveBeenCalled();
    });

    it("asks the receiver to repay an asset request that can fund a free recycle", async () => {
        serve(
            info([
                rule("*", "either", [
                    ["paid", "sats", 5],
                    ["free", "sats", 0],
                ]),
            ]),
        );
        const offers = await probeAssetRequest(taxiUrl(), ctx());
        expect(offers).toMatchObject({ ok: true });
        const canRepay = vi.fn(async () => true);
        expect(await planAssetRequest(offers, 330n, canRepay)).toBe("receiver");
        expect(canRepay).toHaveBeenCalledExactlyOnceWith(330n);
    });

    it("asks the sender for an asset request whose receiver cannot repay, and skips the coin read", async () => {
        serve(info([rule("*", "either", [["free", "sats", 0]])]));
        const offers = await probeAssetRequest(taxiUrl(), ctx());
        expect(await planAssetRequest(offers, 330n, async () => false)).toBe("sender");
    });

    it("names no Taxi for an asset the Taxi does not carry", async () => {
        serve(info([rule(null, "either", [["free", "sats", 0]])]));
        const offers = await probeAssetRequest(taxiUrl(), ctx());
        expect(offers).toEqual({ ok: false, reason: "asset-not-served" });
        const canRepay = vi.fn(async () => true);
        expect(await planAssetRequest(offers, 330n, canRepay)).toBeUndefined();
        expect(canRepay).not.toHaveBeenCalled();
    });

    it("picks the free bitcoin fare even when a paid fare is listed first", async () => {
        serve(
            info([
                rule(null, "either", [
                    ["paid", "sats", 5],
                    ["free", "sats", 0],
                ]),
            ]),
        );
        const offer = await probeFreeBitcoinTaxi(taxiUrl(), ctx(), RECEIVER, 100n);
        expect(offer).toMatchObject({ ok: true, fare: { id: "free" }, fareUnits: 0n });
        expect(planSubdustSend("receiver", offer)).toEqual({
            kind: "taxi",
            mode: "recycle",
            fareId: "free",
            fare: 0n,
        });
    });

    it("needs dust minus the amount for a bitcoin request's repay coin", async () => {
        serve(info([rule(null, "either", [["free", "sats", 0]])]));
        const offer = await probeFreeBitcoinTaxi(taxiUrl(), ctx(), RECEIVER, 100n);
        const needs: bigint[] = [];
        const canRepay = async (sats: bigint) => (needs.push(sats), true);
        expect(await planBitcoinRequest(offer, 100n, 330n, canRepay)).toBe("receiver");
        expect(needs).toEqual([230n]);
        expect(await planBitcoinRequest(offer, 100n, 330n, async () => false)).toBeUndefined();
    });

    it("never asks the receiver to repay a bitcoin request through a paid fare", async () => {
        serve(info([rule(null, "either", [["paid", "sats", 5]])]));
        const offer = await probeFreeBitcoinTaxi(taxiUrl(), ctx(), RECEIVER, 100n);
        expect(offer).toMatchObject({ ok: true, fareUnits: 5n });
        expect(await planBitcoinRequest(offer, 100n, 330n, async () => true)).toBeUndefined();
    });

    it("refuses a paused Taxi and one that cannot be reached", async () => {
        serve(info([rule("*", "either", [["free", "sats", 0]])], true));
        expect(await probeAssetRequest(taxiUrl(), ctx())).toEqual({ ok: false, reason: "paused" });
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Promise.reject(new TypeError("fetch failed"))),
        );
        expect(await probeFreeBitcoinTaxi(taxiUrl(), ctx(), RECEIVER, 100n)).toEqual({
            ok: false,
            reason: "unreachable",
        });
    });

    it("keeps the vetted bitcoin offer when the Taxi has no free fare", async () => {
        serve(info([rule(null, "either", [["paid", "sats", 5]])]));
        const offer = await probeFreeBitcoinTaxi(taxiUrl(), ctx(), RECEIVER, 100n);
        if (!offer.ok) throw new Error("expected an offer");
        const vetted = vetFreeBitcoinTaxi(offer.info, ctx(), {
            receiverAddress: RECEIVER,
            amount: 100n,
        });
        expect(vetted).toMatchObject({ ok: true, fare: { id: "paid" }, fareUnits: 5n });
    });
});

describe("direct Taxi send facts", () => {
    it("maps a journaled Taxi payment back to the send it records", () => {
        expect(taxiSendTarget({ receiverAddress: "tark1x", assetAmount: "100" })).toEqual({
            arkAddress: "tark1x",
            satoshis: 100,
        });
        expect(
            taxiSendTarget({
                receiverAddress: "tark1x",
                assetId: "aa".repeat(34),
                assetAmount: "1000",
            }),
        ).toEqual({
            arkAddress: "tark1x",
            satoshis: 0,
            assets: [{ assetId: "aa".repeat(34), amount: 1000n }],
        });
    });

    it("turns a plan and the request's Taxi into the payment's arguments", () => {
        const plan = { kind: "taxi" as const, mode: "recycle" as const, fareId: "cheap", fare: 5n };
        expect(
            taxiSendRequest({
                plan,
                requestTaxi: {
                    url: "http://requested.test",
                    payer: "receiver",
                    operatorKey: "cd".repeat(32),
                },
                url: "http://chosen.test",
                receiverAddress: "tark1x",
                asset: { assetId: "aa".repeat(34), amount: 1000n },
            }),
        ).toEqual({
            taxi: {
                url: "http://chosen.test",
                payer: "receiver",
                operatorKey: "cd".repeat(32),
                fareId: "cheap",
            },
            receiverAddress: "tark1x",
            assetId: "aa".repeat(34),
            amount: 1000n,
            mode: "recycle",
        });
        expect(
            taxiSendRequest({
                plan,
                url: "http://chosen.test",
                receiverAddress: "tark1x",
                satoshis: 100,
            }),
        ).toMatchObject({
            taxi: { url: "http://chosen.test", fareId: "cheap" },
            receiverAddress: "tark1x",
            amount: 100n,
            mode: "recycle",
        });
    });
});
