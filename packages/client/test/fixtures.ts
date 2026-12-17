import { vi } from "vitest";
import {
    ArkAddress,
    asset,
    CSVMultisigTapscript,
    MultisigTapscript,
    SingleKey,
    VtxoScript,
} from "@arkade-os/sdk";
import { buildLockupEnvelope } from "../../app/src/arkade/lockupBuilder";
import { buildSponsoredEnvelope } from "../../app/src/arkade/sponsoredBuilder";
import { decodeLockupEnvelope, encodeLockupEnvelope } from "../../app/src/arkade/psbt";
import { config, fundingCoin, operatorTree } from "../../app/test/fixtures";
import { DustCovenantScript, type DustCovenantParams } from "@arkade-taxi/covenant";
import {
    PROTOCOL_VERSION,
    bytesToHex,
    quoteParamsToWire,
    sponsoredParamsToWire,
    type CovenantParamsValue,
    type FundingInputValue,
    type SponsoredParamsValue,
} from "@arkade-taxi/protocol";
import type { InfoResponse, QuoteResponse, SponsoredQuoteResponse } from "@arkade-taxi/protocol";
import type { VerifyQuoteArgs } from "../src/verify";
import type { EventSourceLike } from "../src/client";
import type { VerifySponsoredQuoteArgs } from "../src/sponsored";

type FareSpec =
    | { currency: "sats"; units: bigint }
    | {
          currency: "asset";
          units: bigint;
          assetId: { txid: Uint8Array; groupIndex: number };
      };

// Real curve points: computeArkadeScriptPublicKey lifts the server key to do
// point addition, so 32 arbitrary bytes fail with "cannot find square root".
const xonly = (fill: number) =>
    SingleKey.fromPrivateKey(new Uint8Array(32).fill(fill)).xOnlyPublicKey();

export const receiverKey = await xonly(1);
export const senderKey = await xonly(2);
export const operatorKey = operatorTree.tweakedPublicKey;
export const serverKey = await xonly(4);
export const otherKey = await xonly(6);
export const operatorSignerKey = await xonly(7);

export const HRP = "ark";
export const VTXO_MIN = 10n;
export const NOW = 1_000_000_000;
/** The covenant's wall-clock deadline: NOW + 100 days, in the time domain. */
export const DEADLINE = BigInt(NOW) + 8_640_000n;
export const senderIdentity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(2));
export const operatorIdentity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(3));
export const senderTree = new VtxoScript([
    MultisigTapscript.encode({ pubkeys: [serverKey, senderKey] }).script,
]);
export const unroll = CSVMultisigTapscript.encode({
    pubkeys: [serverKey],
    timelock: { type: "blocks", value: 144n },
});
export const fundingInputs = (): FundingInputValue[] => [
    {
        txid: "aa".repeat(32),
        vout: 2,
        value: 660n,
        tapTree: senderTree.encode(),
        spendLeaf: senderTree.scripts[0],
        expiry: { kind: "height", value: 900_000n },
    },
];

export const params = (): CovenantParamsValue => ({
    receiverKey,
    senderKey,
    operatorKey,
    operatorSignerKey,
    dust: 330n,
    topup: 330n,
    locktime: DEADLINE,
    exitDelay: { value: 86_016n, type: "seconds" },
});

export const addressFor = (
    p: DustCovenantParams,
    keys: { serverKey: Uint8Array } = { serverKey },
): string =>
    new DustCovenantScript({ ...keys, params: p, vtxoMinAmount: VTXO_MIN })
        .address(HRP, keys.serverKey)
        .encode();

export const info = (): InfoResponse => ({
    protocolVersion: PROTOCOL_VERSION,
    operatorKey: bytesToHex(operatorKey),
    serverKey: bytesToHex(serverKey),
    arkdUrl: "https://arkd.example",
    dust: "330",
    vtxoMinAmount: "10",
    assetRules: [],
    maxPerPaymentTopupSats: "1000",
    paused: false,
});

interface QuoteFixtureOptions {
    senderInputs?: FundingInputValue[];
    senderSats?: bigint;
    assetUnits?: bigint;
    fare?: FareSpec;
    satsFarePayer?: "sender";
    serverUnrollScript?: CSVMultisigTapscript.Type;
    /** Sats the operator funds over what it owes, so the graph carries change. */
    operatorChange?: bigint;
    extraPacket?: { type: number; payload: Uint8Array };
}

const fareSats = (fare: FareSpec): bigint => (fare.currency === "sats" ? fare.units : 330n);

const operatorOwes = (p: CovenantParamsValue, fare: FareSpec, opts: QuoteFixtureOptions): bigint =>
    p.topup + (opts.satsFarePayer === "sender" ? 0n : fareSats(fare)) + (opts.operatorChange ?? 0n);

export const quote = (p = params(), opts: QuoteFixtureOptions = {}): QuoteResponse => {
    const senderInputs = opts.senderInputs ?? fundingInputs();
    const senderSats =
        opts.senderSats ?? senderInputs.reduce((sum, input) => sum + input.value, 0n);
    const fare = opts.fare ?? { currency: "sats", units: 330n };
    const satsFarePayer =
        opts.satsFarePayer ?? (fare.currency === "sats" && fare.units > 0n ? "sender" : undefined);
    const fundingOptions = { ...opts, satsFarePayer };
    const unsignedLockupTx = buildLockupEnvelope(
        {
            senderInputs,
            senderSats,
            funding: {
                inputs: [fundingCoin({ value: Number(operatorOwes(p, fare, fundingOptions)) })],
                totalValue: operatorOwes(p, fare, fundingOptions),
                batchExpiry: { kind: "height", value: 900_000n },
            },
            params: p,
            covenantAddress: addressFor(p),
            advanceId: "tr_01",
            fare,
            ...(opts.assetUnits !== undefined ? { assetUnits: opts.assetUnits } : {}),
            ...(satsFarePayer ? { satsFarePayer } : {}),
            ...(opts.extraPacket ? { extraPacket: opts.extraPacket } : {}),
        },
        config({ operatorKey: p.operatorKey }),
        opts.serverUnrollScript ?? unroll,
    );
    const envelope = decodeLockupEnvelope(unsignedLockupTx);
    return {
        transferId: "tr_01",
        params: quoteParamsToWire(p),
        covenantAddress: addressFor(p),
        fare:
            fare.currency === "asset"
                ? {
                      currency: "asset",
                      units: fare.units.toString(),
                      assetId: {
                          txid: bytesToHex(fare.assetId.txid),
                          groupIndex: fare.assetId.groupIndex,
                      },
                  }
                : { currency: "sats", units: fare.units.toString() },
        expiresAt: NOW + 60,
        unsignedLockupTx,
        lockup: {
            covenantOutputIndex: 0,
            senderInputIndexes: senderInputs.map((_, i) => i),
            operatorInputIndexes: [senderInputs.length],
            unsignedTxId: envelope.unsignedTxId,
        },
    };
};

export const args = (): VerifyQuoteArgs => ({
    quote: quote(),
    info: info(),
    expect: {
        receiverKey,
        senderKey,
        maxTopupSats: 330n,
        maxFare: { currency: "sats" as const, units: 330n },
        minLocktime: BigInt(NOW),
    },
    trustedServerKey: serverKey,
    vtxoMinAmount: VTXO_MIN,
    hrp: HRP,
    now: NOW,
    senderInputs: fundingInputs(),
    senderSats: 660n,
    trustedServerUnrollScript: unroll.script,
});

export const assetArgs = (): VerifyQuoteArgs => {
    const id = asset.AssetId.create("12".repeat(32), 7);
    const assetId = { txid: Uint8Array.from(id.txid).reverse(), groupIndex: id.groupIndex };
    const assetUnits = 9_007_199_254_740_993n;
    const senderInputs = fundingInputs();
    senderInputs[0] = {
        ...senderInputs[0],
        value: 990n,
        assetPacket: asset.Packet.create([
            asset.AssetGroup.create(
                id,
                null,
                [],
                [asset.AssetOutput.create(senderInputs[0].vout, assetUnits + 22n)],
                [],
            ),
        ]).serialize(),
    };
    const p = { ...params(), assetId };
    const a = args();
    return {
        ...a,
        quote: quote(p, { senderInputs, senderSats: 990n, assetUnits }),
        expect: { ...a.expect, assetId },
        senderInputs,
        senderSats: 990n,
        assetUnits,
    };
};

/** The asset fixture with the fare billed to the sender, as a new quote issues it. */
export const senderPaidAssetArgs = (): VerifyQuoteArgs => {
    const a = assetArgs();
    return {
        ...a,
        quote: quote(
            { ...params(), assetId: a.expect.assetId! },
            {
                senderInputs: a.senderInputs,
                senderSats: a.senderSats,
                assetUnits: a.assetUnits!,
                satsFarePayer: "sender",
            },
        ),
    };
};

export const sponsoredAddress = (): string => new ArkAddress(serverKey, receiverKey, HRP).encode();

export const sponsoredParams = (): SponsoredParamsValue => ({
    receiverKey,
    senderKey,
    operatorKey,
    dust: 330n,
    contribution: 330n,
});

interface SponsoredQuoteFixtureOptions {
    senderInputs?: FundingInputValue[];
    senderSats?: bigint;
    assetUnits?: bigint;
    fare?: FareSpec;
    satsFarePayer?: "sender";
    assetId?: { txid: Uint8Array; groupIndex: number };
    extraPacket?: { type: number; payload: Uint8Array };
}

export const sponsoredQuote = (
    p = sponsoredParams(),
    opts: SponsoredQuoteFixtureOptions = {},
): SponsoredQuoteResponse => {
    const senderInputs = opts.senderInputs ?? fundingInputs();
    const senderSats =
        opts.senderSats ?? senderInputs.reduce((sum, input) => sum + input.value, 0n);
    const fare = opts.fare ?? { currency: "sats", units: 10n };
    const satsFarePayer =
        opts.satsFarePayer ?? (fare.currency === "sats" && fare.units > 0n ? "sender" : undefined);
    const unsignedSponsoredTx = buildSponsoredEnvelope(
        {
            senderInputs,
            senderSats,
            funding: {
                inputs: [fundingCoin()],
                totalValue: 20_000n,
                batchExpiry: { kind: "height", value: 900_000n },
            },
            params: {
                ...p,
                ...(opts.assetId ? { assetId: opts.assetId } : {}),
                ...(opts.extraPacket ? { extraPacket: opts.extraPacket } : {}),
            },
            receiverAddress: sponsoredAddress(),
            advanceId: "tr_01",
            fare,
            ...(opts.assetUnits !== undefined ? { assetUnits: opts.assetUnits } : {}),
            ...(satsFarePayer ? { satsFarePayer } : {}),
        },
        config({ operatorKey: p.operatorKey }),
        unroll,
    );
    const envelope = decodeLockupEnvelope(unsignedSponsoredTx);
    return {
        transferId: "tr_01",
        params: sponsoredParamsToWire({
            ...p,
            ...(opts.assetId ? { assetId: opts.assetId } : {}),
            ...(opts.extraPacket ? { extraPacket: opts.extraPacket } : {}),
        }),
        receiverAddress: sponsoredAddress(),
        fare:
            fare.currency === "asset"
                ? {
                      currency: "asset",
                      units: fare.units.toString(),
                      assetId: {
                          txid: bytesToHex(fare.assetId.txid),
                          groupIndex: fare.assetId.groupIndex,
                      },
                  }
                : { currency: "sats", units: fare.units.toString() },
        expiresAt: NOW + 60,
        unsignedSponsoredTx,
        commitment: {
            paymentOutputIndex: 0,
            senderInputIndexes: senderInputs.map((_, i) => i),
            operatorInputIndexes: [senderInputs.length],
            unsignedTxId: envelope.unsignedTxId,
        },
    };
};

export const sponsoredArgs = (): VerifySponsoredQuoteArgs => ({
    quote: sponsoredQuote(),
    info: info(),
    expect: {
        receiverAddress: sponsoredAddress(),
        senderKey,
        maxContributionSats: 330n,
        maxFare: { currency: "sats" as const, units: 10n },
    },
    trustedServerKey: serverKey,
    vtxoMinAmount: VTXO_MIN,
    hrp: HRP,
    now: NOW,
    senderInputs: fundingInputs(),
    senderSats: 660n,
    trustedServerUnrollScript: unroll.script,
});

export const sponsoredAssetArgs = (): VerifySponsoredQuoteArgs => {
    const id = asset.AssetId.create("12".repeat(32), 7);
    const assetId = { txid: Uint8Array.from(id.txid).reverse(), groupIndex: id.groupIndex };
    const assetUnits = 200_000_000n;
    const fareUnits = 1_000_000n;
    const senderInputs = fundingInputs();
    senderInputs[0] = {
        ...senderInputs[0],
        value: 700n,
        assetPacket: asset.Packet.create([
            asset.AssetGroup.create(
                id,
                null,
                [],
                [asset.AssetOutput.create(senderInputs[0].vout, assetUnits + fareUnits)],
                [],
            ),
        ]).serialize(),
    };
    const a = sponsoredArgs();
    const fare = { currency: "asset" as const, assetId, units: fareUnits };
    return {
        ...a,
        quote: sponsoredQuote(sponsoredParams(), {
            senderInputs,
            senderSats: 700n,
            assetUnits,
            assetId,
            fare,
        }),
        expect: {
            ...a.expect,
            assetId,
            maxFare: { currency: "asset" as const, assetId, units: fareUnits },
        },
        senderInputs,
        senderSats: 700n,
        assetUnits,
    };
};

export const satsFareSponsoredArgs = (
    opts: { missingFarePayer?: true } = {},
): VerifySponsoredQuoteArgs => {
    const a = sponsoredAssetArgs();
    const fare = { currency: "sats" as const, units: 10n };
    const result = {
        ...a,
        quote: sponsoredQuote(sponsoredParams(), {
            senderInputs: a.senderInputs,
            senderSats: a.senderSats,
            assetUnits: a.assetUnits!,
            assetId: a.expect.assetId!,
            fare,
            satsFarePayer: "sender" as const,
        }),
        expect: { ...a.expect, maxFare: fare },
    };
    if (opts.missingFarePayer) {
        const wire = decodeLockupEnvelope(result.quote.unsignedSponsoredTx);
        delete wire.satsFarePayer;
        result.quote.unsignedSponsoredTx = encodeLockupEnvelope(wire);
    }
    return result;
};

/** The asset-sender fixture with an extra packet declared — the only shape that
 * has an extension for one to ride in. */
export const withExtraPacket = (extraPacket: {
    type: number;
    payload: Uint8Array;
}): VerifySponsoredQuoteArgs => {
    const a = sponsoredAssetArgs();
    const assetId = a.expect.assetId!;
    return {
        ...a,
        quote: sponsoredQuote(sponsoredParams(), {
            senderInputs: a.senderInputs,
            senderSats: a.senderSats,
            assetUnits: a.assetUnits!,
            assetId,
            fare: { currency: "asset" as const, assetId, units: a.expect.maxFare.units },
            extraPacket,
        }),
    };
};

export const jsonResponse = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });

/** Runs a flow on fake timers, firing each pending timer only once the flow is blocked on it. */
export const drive = async <T>(flow: Promise<T>): Promise<T> => {
    let settled = false;
    void flow.then(
        () => (settled = true),
        () => (settled = true),
    );
    for (let idle = 0; !settled;) {
        await new Promise((resolve) => setImmediate(resolve));
        if (settled) break;
        if (vi.getTimerCount() > 0) {
            idle = 0;
            await vi.advanceTimersToNextTimerAsync();
        } else if (++idle > 1_000) throw new Error("flow stalled without a pending timer");
    }
    return flow;
};

export type FetchCall = { url: string; init: RequestInit };

export function recordingFetch(
    reply: (url: string, init: RequestInit) => Response | Promise<Response>,
): typeof fetch & { calls: FetchCall[] } {
    const calls: FetchCall[] = [];
    const fn = async (input: unknown, init: RequestInit = {}) => {
        calls.push({ url: String(input), init });
        return reply(String(input), init);
    };
    return Object.assign(fn as unknown as typeof fetch, { calls });
}

type StreamEvent =
    "claims-snapshot" | "claims-changed" | "transfers-snapshot" | "transfers-changed" | "heartbeat";

export class FakeEventSource implements EventSourceLike {
    readonly close = vi.fn();
    readonly listeners = new Map<
        string,
        Set<((event: { data: string }) => void) | ((event: unknown) => void)>
    >();

    constructor(readonly url: string) {}

    addEventListener(type: StreamEvent, listener: (event: { data: string }) => void): void;
    addEventListener(type: "error", listener: (event: unknown) => void): void;
    addEventListener(
        type: string,
        listener: ((event: { data: string }) => void) | ((event: unknown) => void),
    ): void {
        const listeners = this.listeners.get(type) ?? new Set();
        listeners.add(listener);
        this.listeners.set(type, listeners);
    }

    removeEventListener(type: StreamEvent, listener: (event: { data: string }) => void): void;
    removeEventListener(type: "error", listener: (event: unknown) => void): void;
    removeEventListener(
        type: string,
        listener: ((event: { data: string }) => void) | ((event: unknown) => void),
    ): void {
        this.listeners.get(type)?.delete(listener);
    }

    /** `target.readyState` 2 is how EventSource reports a stream it will not retry. */
    emit(type: string, data?: string, target?: { readyState: number }): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener({ data: data ?? "", ...(target && { target }) });
        }
    }
}
