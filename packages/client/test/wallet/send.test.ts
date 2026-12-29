import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    ArkAddress,
    Transaction,
    asset,
    type ExtendedVirtualCoin,
    type IWallet,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import {
    assetIdToWire,
    fundingInputFromWire,
    type QuoteRequestBody,
    type SponsoredQuoteRequestBody,
    type TransferStatusResponse,
} from "@arkade-taxi/protocol";
import { decodeLockupEnvelope } from "../../../app/src/arkade/psbt";
import { TaxiClient, taxiAssetId, type EventSourceLike } from "../../src/index";
import {
    boundedFetch,
    createTaxiInputReservations,
    createTaxiSender,
    createTaxiWallet,
    PendingDirectTaxi,
    probeBitcoinTaxi,
    ReturnedDirectTaxi,
    taxiSendTarget,
    UnreadableTaxiPayment,
    type ArkadeContext,
    type TaxiSenderDependencies,
} from "../../src/wallet/index";
import {
    HRP,
    NOW,
    VTXO_MIN,
    drive,
    info as baseInfo,
    jsonResponse,
    params,
    quote,
    receiverKey,
    senderIdentity,
    senderTree,
    serverKey,
    sponsoredParams,
    sponsoredQuote,
    unroll,
} from "../fixtures";

let taxiUrl = "";
let taxis = 0;
let paused = false;
const receiverAddress = new ArkAddress(serverKey, receiverKey, HRP).encode();
const ASSET = asset.AssetId.create("12".repeat(32), 7).toString();
const FARE_UNITS = 1_000_000n;
const ctx: ArkadeContext = {
    serverKey,
    hrp: HRP,
    dust: 330n,
    vtxoMinAmount: VTXO_MIN,
    locktimeDomain: "height",
    clock: async () => 700_000n,
};
const info = () => ({
    ...baseInfo(),
    paused,
    assetRules: [
        {
            assetId: null,
            enabled: true,
            claim: "either",
            maxTopupSats: null,
            fares: [{ id: "free", currency: "sats", pricing: { kind: "flat", units: "0" } }],
        },
        {
            assetId: assetIdToWire(taxiAssetId(ASSET)),
            enabled: true,
            claim: "either",
            maxTopupSats: null,
            fares: [
                {
                    id: "asset",
                    currency: "sameAsset",
                    pricing: { kind: "flat", units: FARE_UNITS.toString() },
                },
            ],
        },
    ],
});
const coin = (value: number, assets: ExtendedVirtualCoin["assets"] = []) =>
    ({
        txid: "aa".repeat(32),
        vout: 2,
        value,
        script: hex.encode(senderTree.pkScript),
        tapTree: senderTree.encode(),
        forfeitTapLeafScript: senderTree.findLeaf(hex.encode(senderTree.scripts[0])),
        intentTapLeafScript: senderTree.findLeaf(hex.encode(senderTree.scripts[0])),
        expiresAtHeight: 900_000,
        createdAt: new Date(NOW * 1000),
        status: { confirmed: false },
        isSpent: false,
        isSwept: false,
        isUnrolled: false,
        isPreconfirmed: true,
        spentBy: "",
        commitmentTxIds: [],
        assets,
    }) as unknown as ExtendedVirtualCoin;

type StreamListener = (event: { data: string; target?: { readyState: number } }) => void;

/**
 * A Taxi that refuses quotes until `readyAt` and locks a lockup `lockAfter` ms after it lands.
 * With `expiresAt` it never accepts the lockup, staying quoted until it expires unsubmitted;
 * `end` replaces the fields its status carries beside the state once the lockup has landed.
 */
const fakeTaxi = ({
    readyAt = 0,
    lockAfter = 0,
    settledAs = "locked",
    expiresAt,
    end = (outpoint) => ({ outpoint }),
}: {
    readyAt?: number;
    lockAfter?: number;
    settledAs?: string;
    expiresAt?: number;
    end?: (outpoint: { txid: string; vout: number }) => Partial<TransferStatusResponse>;
} = {}) => {
    const start = Date.now();
    const hits: { at: number; route: string }[] = [];
    let lockedAt: number | undefined;
    let outpoint: { txid: string; vout: number } | undefined;
    const refuse = () => jsonResponse(503, { error: "proceeds_output_pending", code: "not_ready" });
    const lockup = (body: string) => {
        if (expiresAt !== undefined) return refuse();
        const { arkTx } = decodeLockupEnvelope(JSON.parse(body).signedLockupTx);
        const txid = Transaction.fromPSBT(base64.decode(arkTx)).id;
        outpoint = { txid, vout: 0 };
        lockedAt ??= Date.now() - start + lockAfter;
        return jsonResponse(202, { txid, outpoint });
    };
    const status = () => {
        const at = Date.now() - start;
        const locked = lockedAt !== undefined && at >= lockedAt;
        return {
            transferId: "tr_01",
            state:
                expiresAt === undefined
                    ? locked
                        ? settledAs
                        : "locking"
                    : at >= expiresAt
                      ? "expired"
                      : "quoted",
            updatedAt: NOW,
            ...(locked ? end(outpoint!) : {}),
        };
    };
    /** The status stream: a snapshot once connected, then each new status on a 250 ms sampler. */
    const eventSource =
        ({
            closed = false,
            stalled = false,
            failsAt,
        }: { closed?: boolean; stalled?: boolean; failsAt?: number } = {}) =>
        (url: string): EventSourceLike => {
            hits.push({ at: Date.now() - start, route: `SSE ${new URL(url).pathname}` });
            const listeners = new Map<string, Set<StreamListener>>();
            let sent = "";
            const send = (type: string) => {
                const data = JSON.stringify({ transfers: [status()] });
                if (data === sent) return;
                sent = data;
                listeners.get(type)?.forEach((listener) => listener({ data }));
            };
            const fail = () =>
                listeners
                    .get("error")
                    ?.forEach((listener) => listener({ data: "", target: { readyState: 2 } }));
            let sampler: ReturnType<typeof setInterval> | undefined;
            let failure: ReturnType<typeof setTimeout> | undefined;
            queueMicrotask(() => {
                if (closed) return fail();
                send("transfers-snapshot");
                if (!stalled) sampler = setInterval(() => send("transfers-changed"), 250);
                if (failsAt !== undefined)
                    failure = setTimeout(fail, failsAt - (Date.now() - start));
            });
            return {
                addEventListener(type: string, listener: StreamListener) {
                    listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
                },
                removeEventListener(type: string, listener: StreamListener) {
                    listeners.get(type)?.delete(listener);
                },
                close: () => {
                    clearInterval(sampler);
                    clearTimeout(failure);
                },
            };
        };
    const fetch = async (input: unknown, init: RequestInit = {}) => {
        const route = `${init.method ?? "GET"} ${new URL(String(input)).pathname}`;
        const at = Date.now() - start;
        hits.push({ at, route });
        const body = String(init.body);
        switch (route) {
            case "GET /v1/info":
                return jsonResponse(200, info());
            case "POST /v1/transfers": {
                if (at < readyAt) return refuse();
                const wire = JSON.parse(body) as QuoteRequestBody;
                return jsonResponse(
                    200,
                    quote(
                        {
                            ...params(),
                            paymentSats: BigInt(wire.paymentSats!),
                            claimMode: "recycle",
                        },
                        {
                            senderInputs: wire.senderInputs.map((i) => fundingInputFromWire(i)),
                            fare: { currency: "sats", units: 0n },
                        },
                    ),
                );
            }
            case "POST /v1/sponsored-transfers": {
                if (at < readyAt) return refuse();
                const wire = JSON.parse(body) as SponsoredQuoteRequestBody;
                const assetId = taxiAssetId(ASSET);
                return jsonResponse(
                    200,
                    sponsoredQuote(sponsoredParams(), {
                        senderInputs: wire.senderInputs.map((i) => fundingInputFromWire(i)),
                        assetUnits: BigInt(wire.assetUnits!),
                        assetId,
                        fare: { currency: "asset", assetId, units: FARE_UNITS },
                    }),
                );
            }
            case "POST /v1/transfers/tr_01/lockup":
            case "POST /v1/sponsored-transfers/tr_01/lockup":
                return lockup(body);
            case "GET /v1/transfers/tr_01":
            case "GET /v1/sponsored-transfers/tr_01":
                return jsonResponse(200, status());
        }
        throw new Error(`unexpected ${route}`);
    };
    const count = () =>
        hits.reduce<Record<string, number>>(
            (counts, { route }) => ({ ...counts, [route]: (counts[route] ?? 0) + 1 }),
            {},
        );
    const times = (route: string) => hits.filter((hit) => hit.route === route).map((hit) => hit.at);
    return { fetch, count, times, eventSource, lockedAt: () => lockedAt };
};

const release = vi.fn();
const reserveInputs = vi.fn(async () => ({ release }));
const sender = (changes: Partial<TaxiSenderDependencies> = {}) => {
    const storage = new Map<string, string>();
    return createTaxiSender({
        storage: {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => void storage.set(key, value),
            removeItem: (key) => void storage.delete(key),
        },
        runExclusive: async (_key, run) => run(),
        getContext: async () => ctx,
        serverUnrollScript: unroll.script,
        unreservedCoins: async () => [current],
        reserveInputs,
        ...changes,
    });
};
const outpointKey = ({ txid, vout }: { txid: string; vout: number }) => `${txid}:${vout}`;
const caught = (flow: Promise<unknown>) => drive(flow).catch((cause: unknown) => cause);

/** The payment journal over the real reservation adapter, so a test reads the coins it holds. */
const tracked = ({ spent = false }: { spent?: boolean } = {}) => {
    const records = new Map<string, string>();
    const journal = new Map<string, string>();
    const coins = new Set<string>();
    let releaseFailure: Error | undefined;
    const seen = (outpoints: readonly { txid: string; vout: number }[]) => ({
        vtxos: outpoints.map((outpoint) => ({ ...outpoint, isSpent: spent })),
    });
    const holder = {
        identity: senderIdentity,
        reserveVtxos: async (outpoints: { txid: string; vout: number }[]) => {
            outpoints.forEach((outpoint) => coins.add(outpointKey(outpoint)));
            return {
                release: async () => {
                    if (releaseFailure) throw releaseFailure;
                    outpoints.forEach((outpoint) => coins.delete(outpointKey(outpoint)));
                },
            };
        },
        getArkadeReader: async () => ({
            getVtxos: async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) =>
                seen(outpoints),
        }),
        getContractManager: async () => ({
            refreshOutpoints: async () => {},
            getStoredContractsWithVtxos: async () => [seen([current])],
        }),
    } as unknown as Parameters<ReturnType<typeof createTaxiInputReservations>["reserve"]>[0];
    const reservations = createTaxiInputReservations({
        storage: {
            get length() {
                return journal.size;
            },
            key: (index: number) => [...journal.keys()][index] ?? null,
            getItem: (key: string) => journal.get(key) ?? null,
            setItem: (key: string, value: string) => void journal.set(key, value),
            removeItem: (key: string) => void journal.delete(key),
        },
    });
    const reserveInputs: NonNullable<TaxiSenderDependencies["reserveInputs"]> = (
        _wallet,
        record,
        inputs,
    ) =>
        reservations.reserve(
            holder,
            record.network,
            "http://arkd.test",
            `taxi-send:${record.taxiUrl}:${record.transferId}`,
            inputs.map(({ txid, vout }) => ({ txid, vout })),
            Boolean(record.attempt),
        );
    return {
        records,
        coins,
        failRelease: (failure?: Error) => void (releaseFailure = failure),
        deps: {
            storage: {
                getItem: (key: string) => records.get(key) ?? null,
                setItem: (key: string, value: string) => void records.set(key, value),
                removeItem: (key: string) => void records.delete(key),
            },
            reserveInputs,
        },
    };
};
let current: ExtendedVirtualCoin;
const wallet = { identity: senderIdentity } as unknown as IWallet;
const send = (mode: "recycle" | "sponsored", service = sender()) =>
    service.sendDirectTaxi({
        wallet,
        network: "regtest",
        taxi: { url: taxiUrl },
        receiverAddress,
        ...(mode === "sponsored" ? { assetId: ASSET, amount: 200_000_000n } : { amount: 50n }),
        mode,
        confirmPayment: async () => true,
    });

beforeEach(() => {
    taxiUrl = `https://taxi-${++taxis}.example`;
    paused = false;
    release.mockReset();
    reserveInputs.mockReset().mockResolvedValue({ release });
    vi.useFakeTimers({
        now: NOW * 1000,
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

// Quotes are refused until 2.5 s in; the lockup locks 1.5 s after it lands.
describe("sender round trips", () => {
    it.each(["reserve", "settle", "other tab", "resume", "delayed event"] as const)(
        "keeps a reset wallet's send out of the next wallet during %s",
        async (when) => {
            const browser = new EventTarget();
            vi.stubGlobal("window", browser);
            const data = new Map<string, string>();
            const storage = {
                get length() {
                    return data.size;
                },
                key: (i: number) => [...data.keys()][i] ?? null,
                getItem: (key: string) => data.get(key) ?? null,
                setItem: (key: string, value: string) => void data.set(key, value),
                removeItem: (key: string) => void data.delete(key),
            };
            let owner: string | undefined = "original";
            const taxi = createTaxiWallet({
                storage,
                getWalletId: () => owner,
                locks: { request: (_key, run) => run() },
                tipHeight: async () => 700_000,
            });
            const reset = vi.fn(() => {
                if (when === "delayed event") owner = undefined;
                else if (when !== "other tab") taxi.activity.forget();
                data.clear();
                if (when === "other tab")
                    browser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
            });
            const api = fakeTaxi({
                end: (outpoint) => {
                    if (when !== "reserve") reset();
                    return { outpoint };
                },
            });
            vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
                const response = await api.fetch(input, init);
                if (when === "resume" && String(input).endsWith("/lockup"))
                    throw new Error("response lost");
                return response;
            });
            const payer = {
                identity: senderIdentity,
                getSpendableVtxos: async () => [coin(1_000)],
                reserveVtxos: async () => {
                    if (when === "reserve") reset();
                    return { release };
                },
            } as unknown as IWallet;
            const outcome = await caught(
                taxi.sendDirectTaxi({
                    wallet: payer,
                    operatorInfo: {
                        network: "bitcoin",
                        url: "https://ark.example",
                        signerPubkey: hex.encode(serverKey),
                        checkpointTapscript: hex.encode(unroll.script),
                        dust: ctx.dust,
                        vtxoMinAmount: VTXO_MIN,
                        vtxoTreeExpiry: 144n,
                    },
                    taxi: { url: taxiUrl },
                    receiverAddress,
                    amount: 50n,
                    mode: "recycle",
                    confirmPayment: async () => true,
                }),
            );
            if (when === "resume") {
                if (!(outcome instanceof PendingDirectTaxi)) throw outcome;
                const restored = await taxi.getPendingDirectTaxi(
                    payer,
                    "bitcoin",
                    "https://ark.example",
                );
                expect(restored?.record).toEqual(outcome.record);
                reset();
                const before = api.count();
                await expect(outcome.resume()).rejects.toBeInstanceOf(PendingDirectTaxi);
                await expect(restored!.resume()).rejects.toBeInstanceOf(PendingDirectTaxi);
                expect(api.count()).toEqual(before);
            }
            expect(reset, String(outcome)).toHaveBeenCalledOnce();
            expect(taxi.activity.read("bitcoin")).toEqual([]);
            expect([...data.keys()]).toEqual([]);
            expect(api.count()["POST /v1/transfers/tr_01/lockup"] ?? 0).toBe(
                when === "reserve" ? 0 : 1,
            );
            if (when === "delayed event") {
                const start = vi.fn(async () => "sent");
                for (const missing of [undefined, ""]) {
                    owner = missing;
                    await expect(taxi.withTaxiPaymentLock(payer, "bitcoin", start)).rejects.toThrow(
                        "Taxi wallet changed",
                    );
                }
                expect(start).not.toHaveBeenCalled();
                owner = "replacement";
            }
            expect(await taxi.withTaxiPaymentLock(payer, "bitcoin", async () => "ready")).toBe(
                "ready",
            );
        },
    );

    it("requires a wallet reservation adapter before authorizing a transfer", async () => {
        const taxi = fakeTaxi();
        vi.stubGlobal("fetch", taxi.fetch);
        current = coin(1_000);
        await expect(drive(send("recycle", sender({ reserveInputs: undefined })))).rejects.toThrow(
            "Wallet input reservation is required",
        );
        expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBeUndefined();
    });

    it.each([false, true])(
        "releases an unsent input if the signed payment cannot be journaled (release fails: %s)",
        async (releaseFails) => {
            const taxi = fakeTaxi();
            vi.stubGlobal("fetch", taxi.fetch);
            current = coin(1_000);
            const held = tracked();
            const failure = new Error("reservation cleanup unavailable");
            if (releaseFails) held.failRelease(failure);
            const onHistoryError = vi.fn();
            const service = sender({
                ...held.deps,
                onHistoryError,
                storage: {
                    ...held.deps.storage,
                    setItem: () => {
                        throw new Error("journal unavailable");
                    },
                },
            });
            await expect(drive(send("recycle", service))).rejects.toThrow("journal unavailable");
            expect([...held.coins]).toEqual(releaseFails ? [outpointKey(current)] : []);
            expect(onHistoryError.mock.calls).toEqual(releaseFails ? [[failure]] : []);
            expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBeUndefined();
        },
    );

    it("refuses signing when shared wallet inputs cannot be reserved", async () => {
        const taxi = fakeTaxi();
        vi.stubGlobal("fetch", taxi.fetch);
        current = coin(1_000);
        reserveInputs.mockRejectedValueOnce(new Error("coin is already being spent"));
        await expect(drive(send("recycle"))).rejects.toThrow("coin is already being spent");
        expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBeUndefined();
        expect(release).not.toHaveBeenCalled();
    });

    it("stops a send whose selected coin is spent while the confirm sheet is open", async () => {
        const taxi = fakeTaxi();
        vi.stubGlobal("fetch", taxi.fetch);
        let available = [coin(1_000)];
        const service = sender({ unreservedCoins: async () => available });
        await expect(
            drive(
                service.sendDirectTaxi({
                    wallet,
                    network: "regtest",
                    taxi: { url: taxiUrl },
                    receiverAddress,
                    amount: 50n,
                    mode: "recycle",
                    confirmPayment: async () => {
                        available = [];
                        return true;
                    },
                }),
            ),
        ).rejects.toThrow("Selected coins are no longer available");
        expect(reserveInputs).not.toHaveBeenCalled();
        expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBeUndefined();
    });

    it("retains sender inputs when the submission response is lost", async () => {
        const taxi = fakeTaxi();
        vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
            const response = await taxi.fetch(input, init);
            if (String(input).endsWith("/lockup")) throw new Error("reply lost");
            return response;
        });
        current = coin(1_000);
        await expect(drive(send("recycle"))).rejects.toMatchObject({ name: "PendingDirectTaxi" });
        expect(reserveInputs).toHaveBeenCalledOnce();
        expect(release).not.toHaveBeenCalled();
    });

    it.each(["recycle", "sponsored"] as const)(
        "resumes a lost %s reply with the same authorization and idempotent input hold",
        async (mode) => {
            const taxi = fakeTaxi();
            vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
                const response = await taxi.fetch(input, init);
                if (String(input).endsWith("/lockup")) throw new Error("reply lost");
                return response;
            });
            current =
                mode === "sponsored"
                    ? coin(700, [{ assetId: ASSET, amount: 200_000_000n + FARE_UNITS }])
                    : coin(1_000);
            const records = new Map<string, string>();
            const storage = {
                getItem: (key: string) => records.get(key) ?? null,
                setItem: (key: string, value: string) => void records.set(key, value),
                removeItem: (key: string) => void records.delete(key),
            };
            const holds = new Map<string, string[]>();
            const release = vi.fn(async () => void holds.delete("tr_01"));
            let acquisitions = 0;
            const reserve = vi.fn(
                async (
                    _wallet: IWallet,
                    record: { transferId: string },
                    inputs: readonly { txid: string; vout: number }[],
                ) => {
                    const outpoints = inputs.map(({ txid, vout }) => `${txid}:${vout}`);
                    if (holds.has(record.transferId))
                        expect(outpoints).toEqual(holds.get(record.transferId));
                    else {
                        holds.set(record.transferId, outpoints);
                        acquisitions++;
                    }
                    return { release };
                },
            );
            const first = sender({ storage, reserveInputs: reserve });
            const pending = await drive(send(mode, first)).catch((error: unknown) => error);
            expect(pending).toBeInstanceOf(PendingDirectTaxi);
            if (!(pending instanceof PendingDirectTaxi)) throw pending;
            expect(holds.size).toBe(1);
            expect(release).not.toHaveBeenCalled();
            const restored = await sender({ storage, reserveInputs: reserve }).getPendingDirectTaxi(
                wallet,
                "regtest",
            );
            expect(restored?.record).toEqual(pending.record);
            const amount = 9_007_199_254_740_993n;
            const read = (assetId?: string) => {
                const raw = JSON.stringify({
                    ...pending.record,
                    assetId,
                    assetAmount: String(amount),
                });
                return sender({ storage: { ...storage, getItem: () => raw } }).getPendingDirectTaxi(
                    wallet,
                    "regtest",
                );
            };
            await expect(read("")).rejects.toBeInstanceOf(UnreadableTaxiPayment);
            if (mode === "recycle")
                await expect(read()).rejects.toBeInstanceOf(UnreadableTaxiPayment);
            else
                expect(taxiSendTarget((await read(ASSET))!.record).assets?.[0].amount).toBe(amount);
            await expect(drive(restored!.resume())).resolves.toBe(pending.record.expectedTxid);
            expect(reserve).toHaveBeenCalledTimes(2);
            expect(acquisitions).toBe(1);
            expect(holds.size).toBe(0);
            expect(release).toHaveBeenCalledExactlyOnceWith(pending.record.expectedTxid);
            expect(records.size).toBe(0);
            const prefix = mode === "sponsored" ? "/v1/sponsored-transfers" : "/v1/transfers";
            expect(taxi.count()[`POST ${prefix}`]).toBe(1);
            expect(taxi.count()[`POST ${prefix}/tr_01/lockup`]).toBe(1);
        },
    );

    it("preserves a pending transfer when recovery has no reservation adapter", async () => {
        const taxi = fakeTaxi();
        vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
            const response = await taxi.fetch(input, init);
            if (String(input).endsWith("/lockup")) throw new Error("reply lost");
            return response;
        });
        current = coin(1_000);
        const records = new Map<string, string>();
        const storage = {
            getItem: (key: string) => records.get(key) ?? null,
            setItem: (key: string, value: string) => void records.set(key, value),
            removeItem: (key: string) => void records.delete(key),
        };
        await expect(drive(send("recycle", sender({ storage })))).rejects.toBeInstanceOf(
            PendingDirectTaxi,
        );
        const stored = [...records];
        const restored = await sender({ storage, reserveInputs: undefined }).getPendingDirectTaxi(
            wallet,
            "regtest",
        );
        expect(restored).toBeInstanceOf(PendingDirectTaxi);
        await expect(drive(restored!.resume())).rejects.toMatchObject({
            name: "PendingDirectTaxi",
            cause: expect.objectContaining({
                message: "Wallet input reservation is required to resume Taxi sends",
            }),
        });
        expect([...records]).toEqual(stored);
        expect(taxi.count()["POST /v1/transfers"]).toBe(1);
        expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBe(1);
        expect(taxi.count()["GET /v1/transfers/tr_01"]).toBeUndefined();
        expect(release).not.toHaveBeenCalled();
        const recovered = await sender({ storage }).getPendingDirectTaxi(wallet, "regtest");
        await expect(drive(recovered!.resume())).resolves.toBe(restored!.record.expectedTxid);
        expect(taxi.count()["POST /v1/transfers"]).toBe(1);
        expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBe(1);
        expect(records.size).toBe(0);
        expect(release).toHaveBeenCalledExactlyOnceWith(restored!.record.expectedTxid);
    });

    it.each([false, true])(
        "returns a confirmed payment when release fails (diagnostic throws: %s)",
        async (diagnosticThrows) => {
            const taxi = fakeTaxi();
            vi.stubGlobal("fetch", taxi.fetch);
            current = coin(1_000);
            const held = tracked({ spent: true });
            const failure = new Error("reservation cleanup unavailable");
            held.failRelease(failure);
            const onHistoryError = vi.fn(() => {
                if (diagnosticThrows) throw new Error("diagnostic unavailable");
            });
            await expect(
                drive(send("recycle", sender({ ...held.deps, onHistoryError }))),
            ).resolves.toMatch(/^[0-9a-f]{64}$/);
            expect(onHistoryError).toHaveBeenCalledExactlyOnceWith(failure);
            expect(held.records.size).toBe(0);
            expect(taxi.count()["POST /v1/transfers/tr_01/lockup"]).toBe(1);
        },
    );

    it("probes twice, then quotes, locks up and waits for a sub-dust recycle", async () => {
        const taxi = fakeTaxi({ readyAt: 2_500, lockAfter: 1_500 });
        vi.stubGlobal("fetch", taxi.fetch);
        current = coin(1_000);
        const probe = { ...ctx, fetch: boundedFetch, pageProtocol: "https:" };
        for (const amount of [40n, 50n])
            expect(
                (await probeBitcoinTaxi({ url: taxiUrl }, probe, receiverAddress, amount)).ok,
            ).toBe(true);
        await expect(drive(send("recycle"))).resolves.toMatch(/^[0-9a-f]{64}$/);
        expect(taxi.count()).toEqual({
            "GET /v1/info": 2,
            "POST /v1/transfers": 6,
            "POST /v1/transfers/tr_01/lockup": 1,
            "GET /v1/transfers/tr_01": 4,
        });
        expect(taxi.times("POST /v1/transfers")).toEqual([0, 500, 1_000, 1_500, 2_000, 3_000]);
        expect(taxi.times("GET /v1/transfers/tr_01")).toEqual([3_000, 3_500, 4_000, 4_500]);
        expect(taxi.lockedAt()).toBe(4_500);
        expect(reserveInputs).toHaveBeenCalledWith(
            wallet,
            expect.objectContaining({ transferId: "tr_01" }),
            [expect.objectContaining({ txid: current.txid, vout: current.vout })],
        );
        expect(release).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/));
    });

    const ends: {
        ending: string;
        taxi: Parameters<typeof fakeTaxi>[0];
        /** The indexer sees the selected coin spent, as a landed lockup leaves it. */
        spent?: boolean;
        /** The payment is still open, so its coin and its record stay. */
        open?: boolean;
        name: string;
        message: string;
        modes?: readonly ("recycle" | "sponsored")[];
    }[] = [
        {
            ending: "a quote that expired unsubmitted",
            taxi: { expiresAt: 2_000 },
            name: "ReturnedDirectTaxi",
            message: "Taxi quote expired before payment submission; no payment was sent.",
            modes: ["recycle", "sponsored"],
        },
        {
            ending: "a submission the Taxi cancelled",
            taxi: {
                lockAfter: 1_500,
                settledAs: "expired",
                end: () => ({
                    submissionPhase: "failed",
                    failureCode: "lockup_sender_input_spent",
                }),
            },
            name: "ReturnedDirectTaxi",
            message:
                "A coin of this payment was spent elsewhere, so the Taxi dropped it; no payment was sent.",
        },
        {
            ending: "a refund",
            taxi: { settledAs: "refunded" },
            spent: true,
            name: "ReturnedDirectTaxi",
            message: "Taxi reports a refund. This wallet has not confirmed the payout.",
        },
        {
            ending: "a recovery",
            taxi: { settledAs: "recovered" },
            spent: true,
            name: "ReturnedDirectTaxi",
            message: "Taxi holds this payment for you; no new payment was sent.",
        },
        {
            ending: "a failed submission",
            taxi: {
                settledAs: "locking",
                end: (outpoint) => ({
                    outpoint,
                    submissionPhase: "failed",
                    failureCode: "arkd_rejected",
                }),
            },
            open: true,
            name: "FailedDirectTaxi",
            message:
                "Taxi could not submit this payment (arkd_rejected). It has not been delivered yet; " +
                "the Taxi operator may still complete it.",
        },
        {
            ending: "a lockup still locking after thirty seconds",
            taxi: { lockAfter: 120_000 },
            open: true,
            name: "PendingDirectTaxi",
            message: "Payment may have been submitted; retry checks the same transfer",
        },
    ];

    it.each(
        ends.flatMap(({ modes = ["recycle"], ...row }) =>
            ["send", "resume"].flatMap((path) => modes.map((mode) => ({ ...row, path, mode }))),
        ),
    )(
        "a $mode $path that ends in $ending reports $name",
        async ({ taxi: options, path, mode, spent, open, name, message }) => {
            const taxi = fakeTaxi(options);
            let lost = path === "resume";
            vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
                const response = await taxi.fetch(input, init);
                if (lost && String(input).endsWith("/lockup")) {
                    lost = false;
                    throw new Error("reply lost");
                }
                return response;
            });
            current =
                mode === "sponsored"
                    ? coin(700, [{ assetId: ASSET, amount: 200_000_000n + FARE_UNITS }])
                    : coin(1_000);
            const held = tracked({ spent });
            let error: unknown;
            if (path === "resume") {
                await expect(drive(send(mode, sender(held.deps)))).rejects.toBeInstanceOf(
                    PendingDirectTaxi,
                );
                expect([...held.coins]).toEqual([outpointKey(current)]);
                expect(held.records.size).toBe(1);
                const restored = await sender(held.deps).getPendingDirectTaxi(wallet, "regtest");
                error = await caught(restored!.resume());
            } else error = await caught(send(mode, sender(held.deps)));
            expect(error).toBeInstanceOf(
                name === "ReturnedDirectTaxi" ? ReturnedDirectTaxi : PendingDirectTaxi,
            );
            expect(error).toMatchObject({ name, message });
            expect([...held.coins]).toEqual(open ? [outpointKey(current)] : []);
            expect(held.records.size).toBe(open ? 1 : 0);
        },
    );

    it.each(["locked", "recycled", "purchased", "refunded", "recovered"])(
        "keeps the coin of a %s payment held until it is seen spent",
        async (settledAs) => {
            vi.stubGlobal("fetch", fakeTaxi({ settledAs }).fetch);
            current = coin(1_000);
            const held = tracked();
            await caught(send("recycle", sender(held.deps)));
            expect([...held.coins]).toEqual([outpointKey(current)]);
            expect(held.records.size).toBe(0);
        },
    );

    it("clears an expired record that has no authorization", async () => {
        const taxi = fakeTaxi({ expiresAt: 0 });
        vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
            if (String(input).endsWith("/lockup")) throw new Error("offline");
            return taxi.fetch(input, init);
        });
        current = coin(1_000);
        const held = tracked();
        await caught(send("recycle", sender(held.deps)));
        for (const [key, raw] of held.records)
            held.records.set(key, JSON.stringify({ ...JSON.parse(raw), attempt: undefined }));
        const restored = await sender(held.deps).getPendingDirectTaxi(wallet, "regtest");
        expect(restored!.record.attempt).toBeUndefined();
        await expect(drive(restored!.resume())).rejects.toBeInstanceOf(ReturnedDirectTaxi);
        expect(held.records.size).toBe(0);
    });

    it.each<[string, string, Parameters<typeof fakeTaxi>[0]]>([
        ["expired", "an outpoint", {}],
        ["expired", "a spent txid", { end: () => ({ spentTxid: "cc".repeat(32) }) }],
        ["expired", "another submission phase", { end: () => ({ submissionPhase: "claimed" }) }],
        ["locked", "no outpoint", { end: () => ({}) }],
    ])("keeps a payment open when its status is %s with %s", async (state, _with, options) => {
        vi.stubGlobal("fetch", fakeTaxi({ settledAs: state, ...options }).fetch);
        current = coin(1_000);
        const held = tracked();
        const error = await caught(send("recycle", sender(held.deps)));
        expect(error).toMatchObject({
            name: "PendingDirectTaxi",
            cause: expect.objectContaining({
                message: `Taxi transfer is ${state}; its outcome is not confirmed`,
            }),
        });
        expect([...held.coins]).toEqual([outpointKey(current)]);
        expect(held.records.size).toBe(1);
    });

    it("keeps an expired payment on record for its next resume when the release fails", async () => {
        vi.stubGlobal("fetch", fakeTaxi({ expiresAt: 2_000 }).fetch);
        current = coin(1_000);
        const held = tracked();
        const failure = new Error("reservation cleanup unavailable");
        held.failRelease(failure);
        const onHistoryError = vi.fn();
        const returned = {
            name: "ReturnedDirectTaxi",
            message: "Taxi quote expired before payment submission; no payment was sent.",
        };
        await expect(
            drive(send("recycle", sender({ ...held.deps, onHistoryError }))),
        ).rejects.toMatchObject(returned);
        expect(onHistoryError).toHaveBeenCalledExactlyOnceWith(failure);
        expect([...held.coins]).toEqual([outpointKey(current)]);
        expect(held.records.size).toBe(1);
        held.failRelease();
        const restored = await sender(held.deps).getPendingDirectTaxi(wallet, "regtest");
        await expect(drive(restored!.resume())).rejects.toMatchObject(returned);
        expect([...held.coins]).toEqual([]);
        expect(held.records.size).toBe(0);
    });

    it("quotes, locks up and waits for a sponsored asset send", async () => {
        const taxi = fakeTaxi({ readyAt: 2_500, lockAfter: 1_500 });
        vi.stubGlobal("fetch", taxi.fetch);
        current = coin(700, [{ assetId: ASSET, amount: 200_000_000n + FARE_UNITS }]);
        await expect(drive(send("sponsored"))).resolves.toMatch(/^[0-9a-f]{64}$/);
        expect(taxi.count()).toEqual({
            "GET /v1/info": 1,
            "POST /v1/sponsored-transfers": 6,
            "POST /v1/sponsored-transfers/tr_01/lockup": 1,
            "GET /v1/sponsored-transfers/tr_01": 4,
        });
        expect(taxi.times("POST /v1/sponsored-transfers")).toEqual([
            0, 500, 1_000, 1_500, 2_000, 3_000,
        ]);
        expect(taxi.times("GET /v1/sponsored-transfers/tr_01")).toEqual([
            3_000, 3_500, 4_000, 4_500,
        ]);
    });

    describe("with a transfer status stream", () => {
        const streaming = (factory: (url: string) => EventSourceLike) =>
            sender({
                client: (url, fetch) =>
                    new TaxiClient({ baseUrl: url, fetch, eventSourceFactory: factory }),
            });

        it.each([
            ["recycle", "/v1/transfers/tr_01"],
            ["sponsored", "/v1/sponsored-transfers/tr_01"],
        ] as const)(
            "settles a %s send from the stream without a status GET",
            async (mode, path) => {
                const taxi = fakeTaxi({ readyAt: 2_500, lockAfter: 1_500 });
                vi.stubGlobal("fetch", taxi.fetch);
                current =
                    mode === "recycle"
                        ? coin(1_000)
                        : coin(700, [{ assetId: ASSET, amount: 200_000_000n + FARE_UNITS }]);
                const start = Date.now();
                await expect(drive(send(mode, streaming(taxi.eventSource())))).resolves.toMatch(
                    /^[0-9a-f]{64}$/,
                );
                expect(taxi.count()[`GET ${path}`]).toBeUndefined();
                expect(taxi.times("SSE /v1/transfers/events")).toEqual([3_000]);
                expect(Date.now() - start).toBe(4_500);
                expect(vi.getTimerCount()).toBe(0);
            },
        );

        it("polls with today's timing when the stream closes at once", async () => {
            const taxi = fakeTaxi({ readyAt: 2_500, lockAfter: 1_500 });
            vi.stubGlobal("fetch", taxi.fetch);
            current = coin(1_000);
            await expect(
                drive(send("recycle", streaming(taxi.eventSource({ closed: true })))),
            ).resolves.toMatch(/^[0-9a-f]{64}$/);
            expect(taxi.times("GET /v1/transfers/tr_01")).toEqual([3_000, 3_500, 4_000, 4_500]);
        });

        it("reads the status once at the deadline when the stream stalls after its snapshot", async () => {
            const taxi = fakeTaxi({ readyAt: 2_500, lockAfter: 1_500 });
            vi.stubGlobal("fetch", taxi.fetch);
            current = coin(1_000);
            await expect(
                drive(send("recycle", streaming(taxi.eventSource({ stalled: true })))),
            ).resolves.toMatch(/^[0-9a-f]{64}$/);
            expect(taxi.times("GET /v1/transfers/tr_01")).toEqual([33_000]);
        });

        it.each([32_500, 33_000])(
            "reads the status when a stalled stream fails at %i ms",
            async (failsAt) => {
                const taxi = fakeTaxi({ readyAt: 2_500, lockAfter: 1_500 });
                vi.stubGlobal("fetch", taxi.fetch);
                current = coin(1_000);
                await expect(
                    drive(send("recycle", streaming(taxi.eventSource({ stalled: true, failsAt })))),
                ).resolves.toMatch(/^[0-9a-f]{64}$/);
                expect(taxi.times("GET /v1/transfers/tr_01")).toEqual([failsAt]);
            },
        );
    });

    it("sends on a fresh /v1/info read after a probe saw the Taxi paused", async () => {
        const taxi = fakeTaxi();
        vi.stubGlobal("fetch", taxi.fetch);
        current = coin(1_000);
        paused = true;
        const probe = { ...ctx, fetch: boundedFetch, pageProtocol: "https:" };
        expect(await probeBitcoinTaxi({ url: taxiUrl }, probe, receiverAddress, 50n)).toEqual({
            ok: false,
            reason: "paused",
        });
        paused = false;
        await expect(drive(send("recycle"))).resolves.toMatch(/^[0-9a-f]{64}$/);
        expect(taxi.count()["GET /v1/info"]).toBe(2);
    });
});

describe("the payment journal", () => {
    it.each(["", "{"])("names the storage key of a journal it cannot read (%j)", async (raw) => {
        const key = `directTaxiPending:regtest:${hex.encode(await senderIdentity.xOnlyPublicKey())}`;
        const service = sender({
            storage: {
                getItem: (k) => (k === key ? raw : null),
                setItem: () => {},
                removeItem: () => {},
            },
        });
        const error = await service
            .getPendingDirectTaxi(wallet, "regtest")
            .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(UnreadableTaxiPayment);
        expect(error).toMatchObject({
            key,
            message: "Stored Taxi payment is invalid; new payments are blocked",
        });
        expect((error as UnreadableTaxiPayment).snapshot?.()).toBe(raw);
    });
});
