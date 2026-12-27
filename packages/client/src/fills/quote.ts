import {
    asset,
    MultisigTapscript,
    scriptFromTapLeafScript,
    VtxoScript,
    type IWallet,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { TaxiClient } from "../client";
import { verifyReceiveQuote, type VerifiedReceiveQuote } from "../receiveQuote";
import {
    createPinnedTaxiFetch,
    guardedTaxiFetch,
    normalizeTaxiUrl,
    TaxiFixedWindowLimiter,
    type TaxiUrlPolicy,
} from "./fetch";
import { messageOf, outpointKey, usableSatsOf } from "./util";
import type {
    CarrierOutpoint,
    CarrierPin,
    CarrierPinLedger,
    CarrierTaxi,
    TaxiAttemptRecord,
    TaxiCarrierClient,
    TaxiCarrierQuote,
    TaxiCarrierQuoteRequest,
    TaxiCarrierQuotes,
    TaxiCarrierTrust,
    TaxiCoin,
    TaxiFillRow,
    TaxiJsonObject,
    TaxiQuarantinedAttempt,
} from "./types";

const TAPROOT_PK_SCRIPT = /^5120([0-9a-f]{64})$/;
const XONLY_HEX = /^[0-9a-f]{64}$/;
const CANONICAL_TXID = /^[0-9a-f]{64}$/;
const decimal = (value: unknown): bigint | undefined =>
    typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : undefined;

export const carrierCoins = async (
    wallet: Pick<IWallet, "getSpendableVtxos">,
): Promise<readonly TaxiCoin[]> =>
    (
        await wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
    ).map((coin) => ({
        ...coin,
        script: hex.encode(VtxoScript.decode(coin.tapTree).pkScript),
    }));

export const assetIdValue = (assetId: string): { txid: Uint8Array; groupIndex: number } => {
    const parsed = asset.AssetId.fromString(assetId);
    return { txid: Uint8Array.from(parsed.txid).reverse(), groupIndex: parsed.groupIndex };
};

export const canonicalDecimal = (value: string, label: string): bigint => {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`${label} is not a canonical decimal`);
    return BigInt(value);
};

const locktimeOf = (
    tagged: { kind: "height" | "time"; value: string },
    field: string,
): { kind: "height" | "time"; value: bigint } => ({
    kind: tagged.kind,
    value: canonicalDecimal(tagged.value, `carrier quote ${field}`),
});

type ReceiveQuoteWire = Awaited<ReturnType<TaxiClient["getReceiveQuote"]>>;
type InfoWire = Awaited<ReturnType<TaxiClient["info"]>>;
type FarePricing = InfoWire["assetRules"][number]["fares"][number]["pricing"];

const boundTo = (quote: ReceiveQuoteWire, fillId: string): ReceiveQuoteWire => {
    if (quote.state !== "bound" || quote.boundFillId !== fillId) {
        const to = quote.boundFillId === undefined ? "" : ` to ${quote.boundFillId}`;
        throw new Error(
            `carrier quote ${quote.quoteId} is ${quote.state}${to}, not bound to fill ${fillId}`,
        );
    }
    const quoted: ReceiveQuoteWire = { ...quote, state: "quoted" };
    delete quoted.boundFillId;
    return quoted;
};

const pricedAt = (pricing: FarePricing, loan: bigint): bigint | undefined => {
    if (pricing.kind === "flat") return decimal(pricing.units);
    const min = decimal(pricing.minUnits);
    const max = pricing.maxUnits === null ? null : decimal(pricing.maxUnits);
    const bps = pricing.bps;
    if (min === undefined || max === undefined || !Number.isInteger(bps) || bps < 0 || bps > 10_000)
        return undefined;
    const fare = (loan * BigInt(bps)) / 10_000n;
    const floored = fare < min ? min : fare;
    return max !== null && floored > max ? max : floored;
};

const RECEIVER_FARE_CURRENCY: Readonly<Record<string, "sats" | "asset">> = {
    sats: "sats",
    sameAsset: "asset",
};

const receiverFareId = (
    info: InfoWire,
    quote: ReceiveQuoteWire,
    assetId: ReturnType<typeof assetIdValue>,
    loan: bigint,
): string => {
    const fare = quote.receiverFare;
    const units = decimal(fare?.units);
    const rule =
        info.assetRules.find(
            (candidate) =>
                typeof candidate.assetId === "object" &&
                candidate.assetId?.txid.toLowerCase() === hex.encode(assetId.txid) &&
                candidate.assetId.groupIndex === assetId.groupIndex,
        ) ?? info.assetRules.find((candidate) => candidate.assetId === "*");
    const option = rule?.fares.find(
        (offered) =>
            RECEIVER_FARE_CURRENCY[offered.currency] === fare?.currency &&
            units !== undefined &&
            pricedAt(offered.pricing, loan) === units,
    );
    if (option === undefined)
        throw new Error(`carrier quote ${quote.quoteId} is priced at no fare the Taxi advertises`);
    return option.id;
};

export interface TaxiCarrierReaderDeps {
    clientFor: (url?: string, budget?: TaxiBudget) => TaxiCarrierClient;
    trust: TaxiCarrierTrust;
    maxServiceFareSats: bigint;
    coins: () => Promise<readonly TaxiCoin[]>;
    reserved: () => ReadonlySet<string>;
    solverKeys: readonly string[];
    serverKey: () => Uint8Array;
    quoteValiditySeconds: number;
    tipHeight?: () => Promise<number>;
    verifyQuote?: typeof verifyReceiveQuote;
}

const verifiedQuoteFor = async (
    deps: TaxiCarrierReaderDeps,
    request: TaxiCarrierQuoteRequest,
    anchorFloor: () => Promise<{ kind: "height" | "time"; value: bigint }>,
    serverKey?: Uint8Array,
): Promise<{ verified: VerifiedReceiveQuote; operatorKey: string }> => {
    if (!TAPROOT_PK_SCRIPT.test(request.makerPkScript))
        throw new Error(`carrier payout script ${request.makerPkScript} is not a taproot output`);
    if (!XONLY_HEX.test(request.makerPublicKey))
        throw new Error(`carrier maker key ${request.makerPublicKey} is not an x-only public key`);
    const assetId = assetIdValue(request.assetId);
    const client = deps.clientFor(request.taxi?.url, request.admission ? "quote" : "fill");
    const [info, served] = await Promise.all([
        client.info(),
        client.getReceiveQuote(request.quoteId),
    ]);
    if (served.quoteId !== request.quoteId)
        throw new Error(`carrier quote ${request.quoteId} answered as ${served.quoteId}`);
    const quote = request.boundFillId === undefined ? served : boundTo(served, request.boundFillId);
    const operatorKey = info.operatorKey.toLowerCase();
    if (request.taxi && operatorKey !== request.taxi.operatorKey.toLowerCase()) {
        throw new Error("carrier quote operator key differs from the one the request named");
    }
    const minInputExpiryFloor = await anchorFloor();
    const floor = locktimeOf(quote.inputExpiryFloor, "inputExpiryFloor");
    const verify = deps.verifyQuote ?? verifyReceiveQuote;
    const verified = await verify({
        quote,
        info,
        trustedServerKey: serverKey ?? deps.serverKey(),
        dust: deps.trust.dustSats,
        vtxoMinAmount: deps.trust.vtxoMinAmount,
        hrp: deps.trust.hrp,
        now: request.now,
        expect: {
            receiverAddress: quote.receiverAddress,
            senderKey: hex.decode(request.makerPublicKey),
            assetId,
            fundingExpiry: floor,
            ...(request.receiverPaid
                ? {
                      payer: "receiver" as const,
                      fareId: receiverFareId(info, quote, assetId, deps.trust.dustSats),
                  }
                : {}),
            maxServiceFareSats: deps.maxServiceFareSats,
            minRecoveryLocktime: { kind: "time" as const, value: 1n },
            minInputExpiryFloor,
        },
    });
    if (hex.encode(verified.script.pkScript) !== request.makerPkScript) {
        throw new Error(
            `carrier payout script ${request.makerPkScript} is not the verified quote's receive covenant`,
        );
    }
    return { verified, operatorKey };
};

const carrierQuoteFrom = (from: {
    verified: VerifiedReceiveQuote;
    operatorKey: string;
}): TaxiCarrierQuote => {
    const { verified, operatorKey } = from;
    return {
        quoteId: verified.descriptor.quoteId,
        makerPkScript: hex.encode(verified.script.pkScript),
        makerPublicKey: verified.descriptor.senderKey,
        assetId: verified.descriptor.assetId,
        physicalSats: verified.descriptor.physicalSats,
        loanSats: verified.descriptor.loanSats,
        receiptSats: verified.descriptor.receiptSats,
        serviceFareSats: verified.descriptor.serviceFareSats,
        taxiKey: operatorKey,
        inputExpiryFloor: locktimeOf(verified.quote.inputExpiryFloor, "inputExpiryFloor"),
        ...(verified.receiverFare === undefined
            ? {}
            : {
                  receiverFare: {
                      currency: verified.receiverFare.currency,
                      units: verified.receiverFare.units,
                  },
              }),
        expiresAt: verified.descriptor.expiresAt,
    };
};

export const clearsFloor = (
    coin: TaxiCoin,
    floor: { kind: "height" | "time"; value: bigint },
): boolean => {
    const height = coin.expiresAtHeight;
    const time = coin.expiresAt;
    if ((height === undefined) === (time === undefined)) return false;
    if (floor.kind === "height") return height !== undefined && BigInt(height) >= floor.value;
    return time !== undefined && BigInt(Math.floor(time.getTime() / 1000)) >= floor.value;
};

export interface CarrierTaprootEvidence {
    tapTree: Uint8Array;
    spendLeaf: Uint8Array;
}

export const carrierTaprootEvidence = (
    coin: TaxiCoin,
    solverKeys: readonly string[],
    serverKey: Uint8Array,
): CarrierTaprootEvidence | undefined => {
    if (
        coin.tapTree === undefined ||
        coin.forfeitTapLeafScript === undefined ||
        coin.script === undefined
    )
        return undefined;
    try {
        const tree = VtxoScript.decode(coin.tapTree);
        if (hex.encode(tree.pkScript) !== coin.script.toLowerCase()) return undefined;
        const spendLeaf = scriptFromTapLeafScript(coin.forfeitTapLeafScript);
        if (!tree.scripts.some((script) => hex.encode(script) === hex.encode(spendLeaf)))
            return undefined;
        const keys = MultisigTapscript.decode(spendLeaf)
            .params.pubkeys.map((key) => hex.encode(key))
            .sort();
        const server = hex.encode(serverKey);
        const collaborative = solverKeys.some(
            (solverKey) =>
                JSON.stringify(keys) === JSON.stringify([solverKey.toLowerCase(), server].sort()),
        );
        return collaborative ? { tapTree: tree.encode(), spendLeaf } : undefined;
    } catch {
        return undefined;
    }
};

export const CARRIER_FILL_MARGIN_SECONDS = 30;
const CARRIER_FAST_BLOCK_SECONDS = 30;
const CARRIER_SLACK_FLOOR_BLOCKS = 6;

export const carrierAdmissionSlack = (
    domain: "height" | "time",
    quoteValiditySeconds: number,
): bigint => {
    const window = Math.max(0, Math.ceil(quoteValiditySeconds));
    if (domain === "time") return BigInt(window + CARRIER_FILL_MARGIN_SECONDS);
    return BigInt(2 * Math.ceil(window / CARRIER_FAST_BLOCK_SECONDS) + CARRIER_SLACK_FLOOR_BLOCKS);
};

export interface TaxiReceiveCarrierReader extends Pick<TaxiCarrierQuotes, "resolve" | "available"> {
    verified: (request: TaxiCarrierQuoteRequest) => Promise<VerifiedReceiveQuote>;
}

export const createTaxiReceiveCarrierReader = (
    deps: TaxiCarrierReaderDeps,
): TaxiReceiveCarrierReader => {
    const tip = deps.trust.locktimeDomain === "height" ? deps.tipHeight : undefined;
    const slack = carrierAdmissionSlack(deps.trust.locktimeDomain, deps.quoteValiditySeconds);
    const anchoredFloor = async (now: number, admission: boolean) => {
        if (deps.trust.locktimeDomain === "height" && tip === undefined) {
            throw new Error(
                "a height-typed deployment needs a chain tip to anchor the carrier input expiry floor on",
            );
        }
        return {
            kind: deps.trust.locktimeDomain,
            value:
                (tip === undefined ? BigInt(now) : BigInt(await tip())) +
                deps.trust.inputExpiryMargin +
                (admission ? slack : 0n),
        };
    };
    const checkedQuote = async (request: TaxiCarrierQuoteRequest, serverKey?: Uint8Array) =>
        verifiedQuoteFor(
            deps,
            request,
            () => anchoredFloor(request.now, request.admission),
            serverKey,
        );
    const quoteFor = async (request: TaxiCarrierQuoteRequest): Promise<TaxiCarrierQuote> =>
        carrierQuoteFrom(await checkedQuote(request));

    return {
        resolve: quoteFor,
        verified: async (request) => (await checkedQuote(request)).verified,
        available: async (request) => {
            const serverKey = deps.serverKey();
            const verified = carrierQuoteFrom(await checkedQuote(request, serverKey));
            const floor = verified.inputExpiryFloor;
            const coins = await deps.coins();
            const reserved = deps.reserved();
            if (hex.encode(deps.serverKey()) !== hex.encode(serverKey)) {
                throw new Error(
                    "the server key rotated while the carrier quote and its inventory were read",
                );
            }
            const dust = Number(deps.trust.dustSats);
            const inventory = new Map<string | null, bigint>([[null, 0n]]);
            for (const coin of coins) {
                if (reserved.has(outpointKey(coin.txid, coin.vout))) continue;
                if (!clearsFloor(coin, floor)) continue;
                if (carrierTaprootEvidence(coin, deps.solverKeys, serverKey) === undefined)
                    continue;
                const sats = usableSatsOf(coin, dust);
                if (sats > 0) inventory.set(null, (inventory.get(null) ?? 0n) + BigInt(sats));
                for (const held of coin.assets ?? []) {
                    const amount = BigInt(held.amount);
                    if (amount > 0n)
                        inventory.set(held.assetId, (inventory.get(held.assetId) ?? 0n) + amount);
                }
            }
            return { inventory, verified };
        },
    };
};

export type TaxiBudget = "quote" | "fill";

export const createCarrierPinLedger = (): CarrierPinLedger => {
    const held = new Map<string, Set<CarrierPin>>();
    return {
        adopt(id, release) {
            const owed = held.get(id) ?? new Set<CarrierPin>();
            held.set(id, owed);
            const pin: CarrierPin = {
                id,
                release() {
                    if (!owed.delete(pin)) return;
                    if (owed.size === 0) held.delete(id);
                    release();
                },
            };
            owed.add(pin);
            return pin;
        },
        heldFor: (id) => [...(held.get(id) ?? [])],
    };
};

const checkedOutpoints = (value: unknown, label: string): CarrierOutpoint[] => {
    if (!Array.isArray(value) || value.length === 0) throw new Error(`${label}: names no inputs`);
    return value.map((raw) => {
        const input = raw as { txid?: unknown; vout?: unknown };
        if (typeof input?.txid !== "string" || !CANONICAL_TXID.test(input.txid)) {
            throw new Error(`${label}: non-canonical input txid`);
        }
        if (!Number.isInteger(input.vout) || (input.vout as number) < 0) {
            throw new Error(`${label}: non-canonical input vout`);
        }
        return { txid: input.txid, vout: input.vout as number };
    });
};

export const encodeCarrierAttemptInputs = (
    outpoints: readonly CarrierOutpoint[],
): TaxiJsonObject => ({
    inputs: checkedOutpoints(outpoints, "carrier attempt inputs").map(({ txid, vout }) => ({
        txid,
        vout,
    })),
});

export const decodeCarrierAttemptInputs = (
    snapshot: TaxiJsonObject,
    id: string,
): readonly CarrierOutpoint[] => checkedOutpoints(snapshot.inputs, `carrier attempt ${id} inputs`);

export const TAXI_QUOTE_RATE_LIMIT = 20;
export const TAXI_FILL_RATE_LIMIT = 60;
export const TAXI_QUOTE_GLOBAL_RATE_LIMIT = 40;
export const TAXI_QUOTE_TIMEOUT_MS = 2_000;
export const TAXI_FILL_TIMEOUT_MS = 5_000;
const TAXI_CLIENT_RATE_WINDOW_SECONDS = 60;
const TAXI_CLIENT_CACHE_SIZE = 32;

export const taxiClientCache = (deps: {
    configuredUrl?: string;
    policy: TaxiUrlPolicy;
}): ((url?: string, budget?: TaxiBudget) => TaxiCarrierClient) => {
    const configured = deps.configuredUrl
        ? new TaxiClient({
              baseUrl: deps.configuredUrl,
              fetch: guardedTaxiFetch(
                  fetch,
                  new TaxiFixedWindowLimiter(
                      Number.MAX_SAFE_INTEGER,
                      TAXI_CLIENT_RATE_WINDOW_SECONDS,
                      () => Math.floor(Date.now() / 1000),
                  ),
              ),
          })
        : undefined;
    const requestFetch = deps.policy.allowPrivate ? fetch : createPinnedTaxiFetch();
    const limiters: Record<TaxiBudget, TaxiFixedWindowLimiter> = {
        quote: new TaxiFixedWindowLimiter(
            TAXI_QUOTE_RATE_LIMIT,
            TAXI_CLIENT_RATE_WINDOW_SECONDS,
            () => Math.floor(Date.now() / 1000),
        ),
        fill: new TaxiFixedWindowLimiter(
            TAXI_FILL_RATE_LIMIT,
            TAXI_CLIENT_RATE_WINDOW_SECONDS,
            () => Math.floor(Date.now() / 1000),
        ),
    };
    const globalQuote = new TaxiFixedWindowLimiter(
        TAXI_QUOTE_GLOBAL_RATE_LIMIT,
        TAXI_CLIENT_RATE_WINDOW_SECONDS,
        () => Math.floor(Date.now() / 1000),
    );
    const guards: Record<TaxiBudget, Parameters<typeof guardedTaxiFetch>[2]> = {
        quote: { timeoutMs: TAXI_QUOTE_TIMEOUT_MS, global: globalQuote },
        fill: { timeoutMs: TAXI_FILL_TIMEOUT_MS },
    };
    const cache = new Map<string, TaxiCarrierClient>();
    return (url, budget = "quote") => {
        if (url === undefined) {
            if (!configured)
                throw new Error("no receive-carrier Taxi is configured for this request");
            return configured;
        }
        const normalized = normalizeTaxiUrl(url, deps.policy);
        const key = `${budget} ${normalized}`;
        const cached = cache.get(key);
        if (cached) return cached;
        if (cache.size >= TAXI_CLIENT_CACHE_SIZE) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
        }
        const client = new TaxiClient({
            baseUrl: normalized,
            fetch: guardedTaxiFetch(requestFetch, limiters[budget], guards[budget]),
        });
        cache.set(key, client);
        return client;
    };
};

export const carrierTaxiFor = (deps: {
    taxiUrl?: string;
    policy: TaxiUrlPolicy;
    clientFor?: (url?: string, budget?: TaxiBudget) => TaxiCarrierClient;
}): ((row: TaxiFillRow) => CarrierTaxi) => {
    const configured = deps.taxiUrl?.trim() || undefined;
    const clientFor =
        deps.clientFor ?? taxiClientCache({ configuredUrl: configured, policy: deps.policy });
    return (row) => {
        const terms = row.carrierTerms;
        if (terms?.mode === "recycle_receiver") {
            let provider: string;
            try {
                provider = normalizeTaxiUrl(terms.taxiUrl ?? "", deps.policy);
            } catch (cause) {
                throw new Error(
                    `carrier fill ${row.id} names Taxi ${String(terms.taxiUrl)}, which this solver's URL policy refuses: ${messageOf(cause)}`,
                    { cause },
                );
            }
            return { provider, providerKey: terms.taxiKey, fills: clientFor(provider, "fill") };
        }
        const fills = clientFor(undefined);
        return { provider: configured!, fills };
    };
};

export const restoreCarrierAttemptPins = async (deps: {
    attempts: () => Promise<readonly TaxiAttemptRecord[]>;
    quarantined?: readonly TaxiQuarantinedAttempt[];
    reserve: (outpoints: readonly CarrierOutpoint[]) => () => void;
    pins: CarrierPinLedger;
}): Promise<readonly string[]> => {
    const records = await deps.attempts();
    const named = [
        ...records.map(({ row, attempt }) => ({ id: row.id, snapshot: attempt.snapshot })),
        ...(deps.quarantined ?? []),
    ];
    const pinned = named.map(({ id, snapshot }) => ({
        id,
        inputs: decodeCarrierAttemptInputs(snapshot, id),
    }));
    for (const { id, inputs } of pinned) deps.pins.adopt(id, deps.reserve(inputs));
    return pinned.map(({ id }) => id);
};
