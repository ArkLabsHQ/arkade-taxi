import { describe, expect, it } from "vitest";
import {
    PROTOCOL_VERSION,
    quoteParamsFromWire,
    quoteParamsToWire,
    type AssetIdWire,
    type AssetRuleWire,
    type CovenantParamsValue,
    type InfoResponse,
    type QuoteParams,
    type QuoteResponse,
    type ReceiveQuoteResponse,
    type ReceiverClaimDescriptorWire,
} from "@arkade-taxi/protocol";
import {
    decodeClaimsSnapshot,
    decodeInfo,
    decodeQuote,
    decodeReceiveQuote,
    decodeReceiverClaimDescriptor,
} from "../src/decode";

const hex32 = (byte: string) => byte.repeat(32);
const fill32 = (byte: number) => new Uint8Array(32).fill(byte);

const receiverKey = hex32("01");
const senderKey = hex32("02");
const operatorKey = hex32("03");

export const anyAsset: AssetIdWire = { txid: hex32("11"), groupIndex: 0 };

const paramsWire = (): QuoteParams => ({
    receiverKey,
    senderKey,
    operatorKey,
    operatorSignerKey: hex32("08"),
    dust: "330",
    topup: "330",
    locktime: "800000",
    exitDelay: { value: "86016", type: "seconds" },
});

const quoteFixture = (): QuoteResponse => ({
    transferId: "tr_01",
    params: paramsWire(),
    covenantAddress: "ark1qcovenant",
    fare: { currency: "sats", units: "3" },
    expiresAt: 1_000_000_060,
    unsignedLockupTx: "e30=",
    lockup: {
        covenantOutputIndex: 0,
        senderInputIndexes: [0],
        operatorInputIndexes: [1],
        unsignedTxId: hex32("aa"),
    },
});

export const receiverPaidParams = (): CovenantParamsValue => ({
    receiverKey: fill32(1),
    senderKey: fill32(2),
    operatorKey: fill32(3),
    operatorSignerKey: fill32(8),
    exitDelay: { value: 86_016n, type: "seconds" },
    dust: 330n,
    topup: 330n,
    locktime: 800_000n,
    assetId: { txid: fill32(0x11), groupIndex: 0 },
    recoveryRecipient: "receiver",
    claimMode: "recycle",
    receiverFare: { currency: "sats", units: 7n },
});

const receiveQuoteWire = (): ReceiveQuoteResponse => ({
    quoteId: "receive-1",
    state: "quoted",
    receiverAddress: "ark1qreceiver",
    senderKey: senderKey,
    params: paramsWire(),
    covenantAddress: "ark1qcovenant",
    fare: { currency: "sats", units: "3" },
    batchExpiry: { kind: "height", value: "900000" },
    inputExpiryFloor: { kind: "height", value: "850000" },
    recoveryLocktime: { kind: "height", value: "849856" },
    createdAt: 1_000_000_000,
    expiresAt: 1_000_000_060,
    operatorInputs: [
        {
            txid: hex32("cc"),
            vout: 0,
            value: "20000",
            tapTree: hex32("ee"),
            spendLeaf: hex32("ef"),
            expiry: { kind: "height", value: "900000" },
        },
    ],
    operatorScript: `5120${"ab".repeat(32)}`,
});

const receiverPaidQuoteWire = (): ReceiveQuoteResponse => ({
    ...receiveQuoteWire(),
    params: quoteParamsToWire(receiverPaidParams()),
    payer: "receiver",
    receiverFare: { currency: "sats", units: "7" },
    unclaimedMode: "reclaim",
});

const descriptorWire = (): ReceiverClaimDescriptorWire => ({
    params: paramsWire(),
    covenantAddress: "ark1qcovenant",
    outpoint: { txid: hex32("aa"), vout: 0 },
    fare: { currency: "sats", units: "3" },
    batchExpiry: { kind: "height", value: "900000" },
    recoveryLocktime: { kind: "height", value: "849856" },
});

const ruleWire = (): AssetRuleWire => ({
    assetId: null,
    enabled: true,
    fares: [{ id: "sats", currency: "sats", pricing: { kind: "flat", units: "0" } }],
    claim: "either",
    maxTopupSats: null,
    unclaimedMode: "reclaim",
});

const infoWire = (): InfoResponse => ({
    protocolVersion: PROTOCOL_VERSION,
    operatorKey,
    serverKey: hex32("04"),
    arkdUrl: "https://arkd.example",
    dust: "330",
    vtxoMinAmount: "10",
    assetRules: [],
    maxPerPaymentTopupSats: "1000",
    paused: false,
});

describe("decode", () => {
    it("round-trips receiverFare through the params codec", () => {
        const params = receiverPaidParams();
        expect(quoteParamsFromWire(quoteParamsToWire(params))).toEqual(params);
    });

    it("decodes a receive quote carrying payer, receiverFare and unclaimedMode", () => {
        expect(decodeReceiveQuote(receiverPaidQuoteWire()).payer).toBe("receiver");
    });

    it("still rejects an unknown receive-quote field", () => {
        expect(() => decodeReceiveQuote({ ...receiveQuoteWire(), surprise: 1 })).toThrow(
            /surprise/,
        );
    });

    it("rejects payer without receiverFare, and receiverFare without payer", () => {
        expect(() => decodeReceiveQuote({ ...receiveQuoteWire(), payer: "receiver" })).toThrow(
            /together/,
        );
        expect(() =>
            decodeReceiveQuote({
                ...receiveQuoteWire(),
                receiverFare: { currency: "sats", units: "7" },
            }),
        ).toThrow(/together/);
    });

    it("rejects an unclaimedMode this build does not implement, on the quote", () => {
        expect(() =>
            decodeReceiveQuote({ ...receiverPaidQuoteWire(), unclaimedMode: "custody" }),
        ).toThrow(/unclaimedMode/);
    });

    it("rejects an unclaimedMode this build does not implement, on the claim descriptor", () => {
        expect(() =>
            decodeReceiverClaimDescriptor({ ...descriptorWire(), unclaimedMode: "custody" }),
        ).toThrow(/unclaimedMode/);
        expect(() =>
            decodeReceiverClaimDescriptor({ ...descriptorWire(), unclaimedMode: "reclaim" }),
        ).not.toThrow();
        expect(() => decodeReceiverClaimDescriptor({ ...descriptorWire(), surprise: 1 })).toThrow(
            /surprise/,
        );
    });

    it("requires assetId on an asset receiverFare and refuses it on a sats one", () => {
        expect(() =>
            decodeReceiveQuote({
                ...receiverPaidQuoteWire(),
                receiverFare: { currency: "asset", units: "9" },
            }),
        ).toThrow(/assetId/);
        expect(() =>
            decodeReceiveQuote({
                ...receiverPaidQuoteWire(),
                receiverFare: { currency: "sats", units: "7", assetId: anyAsset },
            }),
        ).toThrow(/assetId/);
    });

    it("reads /v1/info features, none when the field is absent", () => {
        expect(decodeInfo(infoWire()).features).toEqual([]);
        expect(decodeInfo({ ...infoWire(), features: ["custody-release/1"] }).features).toEqual([
            "custody-release/1",
        ]);
        expect(() => decodeInfo({ ...infoWire(), features: [1 as never] })).toThrow(/features/);
    });

    it("ignores an unknown asset-rule field on /v1/info", () => {
        const info = {
            ...infoWire(),
            assetRules: [{ ...ruleWire(), unclaimedMode: "reclaim" as const, future: 1 }],
        };
        expect(() => decodeInfo(info)).not.toThrow();
    });
});

describe.each([
    [
        "decodeQuote",
        (params: unknown) => decodeQuote({ ...quoteFixture(), params } as QuoteResponse),
    ],
    [
        "decodeReceiveQuote",
        (params: unknown) => decodeReceiveQuote({ ...receiveQuoteWire(), params }),
    ],
    [
        "decodeReceiverClaimDescriptor",
        (params: unknown) => decodeReceiverClaimDescriptor({ ...descriptorWire(), params }),
    ],
])("%s exit params", (_, decode) => {
    it.each(["operatorSignerKey", "exitDelay"] as const)("rejects params that omit %s", (field) => {
        const { [field]: _omitted, ...rest } = paramsWire();
        expect(() => decode(rest)).toThrow(new RegExp(`params is missing ${field}`));
    });

    it("rejects an unknown key inside exitDelay", () => {
        const params = { ...paramsWire(), exitDelay: { value: "512", type: "seconds", x: 1 } };
        expect(() => decode(params)).toThrow(/params.exitDelay has unexpected x/);
    });

    it("accepts paymentSats and rejects a malformed one", () => {
        expect(() => decode({ ...paramsWire(), paymentSats: "100" })).not.toThrow();
        expect(() => decode({ ...paramsWire(), paymentSats: "-1" })).toThrow(/paymentSats/);
    });

    it.each([
        ["a negative value", { value: "-1", type: "seconds" }],
        ["an unknown domain", { value: "512", type: "fortnights" }],
    ])("rejects %s", (_name, exitDelay) => {
        expect(() => decode({ ...paramsWire(), exitDelay })).toThrow(/params.exitDelay/);
    });
});

describe("held entries", () => {
    const held = (over: Record<string, unknown> = {}) => ({
        transferId: "held-1",
        owner: "sender",
        ownerKey: senderKey,
        state: "held",
        owedSats: "200",
        fareSats: "0",
        neededSats: "130",
        collectable: true,
        expiresAt: 1_757_000_000,
        updatedAt: 1_757_000_000,
        ...over,
    });

    it("decodes them only where the snapshot carries them", () => {
        expect(decodeClaimsSnapshot({ claims: [] })).toEqual({ claims: [] });
        const released = held({
            state: "released",
            collectable: false,
            releaseTxid: hex32("ab"),
            asset: { assetId: anyAsset, owedUnits: "5", fareUnits: "0" },
        });
        expect(decodeClaimsSnapshot({ claims: [], held: [held(), released] })).toEqual({
            claims: [],
            held: [held(), released],
        });
    });

    it.each([
        ["an unknown owner", { owner: "taxi" }],
        ["a sender entry with an address", { receiverAddress: "ark1" }],
        ["a receiver entry with a key", { owner: "receiver", receiverAddress: "ark1" }],
        ["a short owner key", { ownerKey: "ab" }],
        ["a collectable release", { state: "releasing" }],
        ["a payout without its txid", { state: "released", collectable: false }],
        ["a txid before the payout", { releaseTxid: hex32("ab") }],
        ["a negative amount", { neededSats: "-1" }],
        ["an unknown field", { future: 1 }],
    ])("rejects %s", (_name, over) => {
        expect(() => decodeClaimsSnapshot({ claims: [], held: [held(over)] })).toThrow();
    });
});
