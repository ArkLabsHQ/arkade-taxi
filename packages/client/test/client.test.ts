import { describe, expect, it, vi } from "vitest";
import { ArkAddress } from "@arkade-os/sdk";
import { bytesToHex } from "@arkade-taxi/protocol";
import type { QuoteRequestBody } from "@arkade-taxi/protocol";
import { TaxiClient } from "../src/client";
import {
    decodeClaimsChanged,
    decodeClaimsSnapshot,
    decodeTransfersChanged,
    decodeTransfersSnapshot,
    STREAM_STALE_MS,
    streamHealth,
} from "../src/index";
import { ClientErrorCode, TaxiError } from "../src/errors";
import { signLockup } from "../src/lockup";
import { verifyQuote } from "../src/verify";
import {
    args,
    FakeEventSource,
    info,
    jsonResponse,
    quote,
    receiverKey,
    recordingFetch,
    senderIdentity,
    senderKey,
    serverKey,
} from "./fixtures";

const BASE = "https://taxi.example";

const client = (reply: (url: string, init: RequestInit) => Response | Promise<Response>) => {
    const fetch = recordingFetch(reply);
    return { taxi: new TaxiClient({ baseUrl: BASE, fetch }), fetch };
};

const ok = (body: unknown) => () => jsonResponse(200, body);

describe("info", () => {
    it("shares a read across displays and refreshes only a cached answer", async () => {
        let paused = false;
        const { taxi, fetch } = client(() => jsonResponse(200, { ...info(), paused }));
        const first = vi.fn();
        const second = vi.fn();
        taxi.observeInfo(first);
        const stop = taxi.observeInfo(second);
        stop();
        await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
        expect(second).not.toHaveBeenCalled();
        expect(fetch.calls).toHaveLength(1);

        paused = true;
        const shown: boolean[] = [];
        taxi.observeInfo((terms) => shown.push(!!terms?.paused));
        taxi.observeInfo(second);
        await vi.waitFor(() => expect(shown).toEqual([false, true]));
        expect(fetch.calls).toHaveLength(2);
        expect(second).toHaveBeenCalledTimes(2);
        expect(second).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }));
    });

    it("does not redraw identical terms when the server changes JSON key order", async () => {
        const terms = info();
        const reversed = Object.fromEntries(Object.entries(terms).reverse());
        let body: unknown = terms;
        const { taxi, fetch } = client(() => jsonResponse(200, body));
        await taxi.info();
        body = reversed;
        const update = vi.fn();
        const stop = taxi.observeInfo(update);
        await vi.waitFor(() => expect(fetch.calls).toHaveLength(2));
        await taxi.info({ maxAgeMs: 30_000 });
        stop();
        expect(update).toHaveBeenCalledExactlyOnceWith(terms);
    });

    it("reports an unavailable Taxi once, without an immediate second request", async () => {
        const { taxi, fetch } = client(() => jsonResponse(503, {}));
        const update = vi.fn();
        const error = vi.fn();
        taxi.observeInfo(update, { onError: error });
        await vi.waitFor(() => expect(update).toHaveBeenCalledWith(undefined));
        expect(error).toHaveBeenCalledOnce();
        expect(fetch.calls).toHaveLength(1);
    });

    it("GETs /v1/info and returns the wire body", async () => {
        const { taxi, fetch } = client(ok(info()));
        expect(await taxi.info()).toEqual(info());
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/info`);
        expect(fetch.calls[0]?.init.method).toBe("GET");
    });

    it("does not double the slash when baseUrl has a trailing one", async () => {
        const fetch = recordingFetch(ok(info()));
        await new TaxiClient({ baseUrl: `${BASE}/`, fetch }).info();
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/info`);
    });

    it("keeps the approved service path and query for both requests and streams", async () => {
        const fetch = recordingFetch(ok(info()));
        const factory = vi.fn(() => new FakeEventSource("unused"));
        const service = new TaxiClient({
            baseUrl: `${BASE}/edge/?region=north%20sea&path=a?b/`,
            fetch,
            eventSourceFactory: factory,
        });
        await service.info();
        const close = service.subscribeTransfers({
            transferIds: ["tr/02"],
            onSnapshot: vi.fn(),
            onChanged: vi.fn(),
            onError: vi.fn(),
        });
        close();
        expect(fetch.calls[0]?.url).toBe(`${BASE}/edge/v1/info?region=north%20sea&path=a?b/`);
        expect(factory).toHaveBeenCalledWith(
            `${BASE}/edge/v1/transfers/events?transfer=tr%2F02&region=north%20sea&path=a?b/`,
        );
    });

    it("throws a TaxiError carrying the server's code on a non-2xx ErrorResponse", async () => {
        const { taxi } = client(() =>
            jsonResponse(503, { error: "operator paused", code: "OPERATOR_PAUSED" }),
        );
        await expect(taxi.info()).rejects.toMatchObject({
            code: "OPERATOR_PAUSED",
            message: "operator paused",
        });
        await expect(taxi.info()).rejects.toBeInstanceOf(TaxiError);
    });

    it("falls back to HTTP_ERROR when a non-2xx body is not an ErrorResponse", async () => {
        const { taxi } = client(() => new Response("<html>502</html>", { status: 502 }));
        await expect(taxi.info()).rejects.toMatchObject({ code: "HTTP_ERROR" });
    });

    it("throws INVALID_RESPONSE when a 2xx body fails the codecs", async () => {
        const { taxi } = client(ok({ ...info(), dust: "-1" }));
        await expect(taxi.info()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("throws INVALID_RESPONSE when a key decodes to the wrong length", async () => {
        const { taxi } = client(ok({ ...info(), operatorKey: "aabb" }));
        await expect(taxi.info()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("throws INVALID_RESPONSE on an unparseable 2xx body", async () => {
        const { taxi } = client(() => new Response("not json", { status: 200 }));
        await expect(taxi.info()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("reads afresh unless the caller accepts a read of a given age", async () => {
        vi.useFakeTimers({ now: 0, toFake: ["Date"] });
        try {
            const { taxi, fetch } = client(ok(info()));
            const recent = () => taxi.info({ maxAgeMs: 30_000 });
            await Promise.all([recent(), recent()]);
            vi.setSystemTime(29_999);
            await recent();
            expect(fetch.calls).toHaveLength(1);
            await taxi.info();
            expect(fetch.calls).toHaveLength(2);
            vi.setSystemTime(59_999);
            await recent();
            expect(fetch.calls).toHaveLength(3);
            vi.setSystemTime(0);
            await recent();
            expect(fetch.calls).toHaveLength(4);
        } finally {
            vi.useRealTimers();
        }
    });

    it("never keeps a failed read and hands each caller its own copy", async () => {
        let up = false;
        const { taxi, fetch } = client(() =>
            up
                ? jsonResponse(200, info())
                : jsonResponse(503, { error: "down", code: "not_ready" }),
        );
        const recent = () => taxi.info({ maxAgeMs: 30_000 });
        await expect(recent()).rejects.toMatchObject({ code: "not_ready" });
        up = true;
        (await recent()).paused = true;
        expect((await recent()).paused).toBe(false);
        expect(fetch.calls).toHaveLength(2);
    });

    it("throws NETWORK_ERROR when fetch itself rejects", async () => {
        const boom = new Error("socket hang up");
        const taxi = new TaxiClient({
            baseUrl: BASE,
            fetch: (() => Promise.reject(boom)) as unknown as typeof fetch,
        });
        await expect(taxi.info()).rejects.toMatchObject({ code: "NETWORK_ERROR", cause: boom });
    });
});

describe("requestQuote", () => {
    it("POSTs the request encoded as wire hex and decimal strings", async () => {
        const { taxi, fetch } = client(ok(quote()));
        expect(
            await taxi.requestQuote({ receiverKey, senderKey, senderSats: 0n, senderInputs: [] }),
        ).toEqual(quote());
        const call = fetch.calls[0]!;
        expect(call.url).toBe(`${BASE}/v1/transfers`);
        expect(call.init.method).toBe("POST");
        expect(JSON.parse(String(call.init.body)) as QuoteRequestBody).toEqual({
            receiverKey: bytesToHex(receiverKey),
            senderKey: bytesToHex(senderKey),
            senderSats: "0",
            senderInputs: [],
        });
    });

    it("encodes an asset id when one is given", async () => {
        const { taxi, fetch } = client(ok(quote()));
        await taxi.requestQuote({
            receiverKey,
            senderKey,
            senderSats: 1n,
            senderInputs: [],
            assetId: { txid: new Uint8Array(32).fill(0x11), groupIndex: 3 },
        });
        expect(JSON.parse(String(fetch.calls[0]!.init.body)).assetId).toEqual({
            txid: "11".repeat(32),
            groupIndex: 3,
        });
    });

    it("encodes an exact large asset quantity and selected fare", async () => {
        const { taxi, fetch } = client(ok(quote()));
        await taxi.requestQuote({
            receiverKey,
            senderKey,
            senderSats: 1n,
            senderInputs: [],
            assetUnits: 9_007_199_254_740_993n,
            fareId: "same-asset",
        });
        expect(JSON.parse(String(fetch.calls[0]!.init.body))).toMatchObject({
            assetUnits: "9007199254740993",
            fareId: "same-asset",
        });
    });

    it("encodes an exact paymentSats and omits it otherwise", async () => {
        const { taxi, fetch } = client(ok(quote()));
        await taxi.requestQuote({
            receiverKey,
            senderKey,
            senderSats: 1_000n,
            senderInputs: [],
            paymentSats: 100n,
        });
        expect(JSON.parse(String(fetch.calls[0]!.init.body)).paymentSats).toBe("100");
        await taxi.requestQuote({ receiverKey, senderKey, senderSats: 0n, senderInputs: [] });
        expect(JSON.parse(String(fetch.calls[1]!.init.body))).not.toHaveProperty("paymentSats");
    });

    it("encodes an extra packet as type and hex payload, and omits it otherwise", async () => {
        const { taxi, fetch } = client(ok(quote()));
        await taxi.requestQuote({
            receiverKey,
            senderKey,
            senderSats: 0n,
            senderInputs: [],
            extraPacket: { type: 5, payload: Uint8Array.from([0xab, 0xcd]) },
        });
        expect(JSON.parse(String(fetch.calls[0]!.init.body)).extraPacket).toEqual({
            type: 5,
            payload: "abcd",
        });
        await taxi.requestQuote({ receiverKey, senderKey, senderSats: 0n, senderInputs: [] });
        expect(JSON.parse(String(fetch.calls[1]!.init.body))).not.toHaveProperty("extraPacket");
    });

    it("throws INVALID_RESPONSE when the quote fails the codecs", async () => {
        const { taxi } = client(ok({ ...quote(), fare: { currency: "sats", units: "1e3" } }));
        await expect(
            taxi.requestQuote({ receiverKey, senderKey, senderSats: 0n, senderInputs: [] }),
        ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });
});

describe("submitLockup", () => {
    it("takes the transfer id from the verified quote, not from the caller", async () => {
        const verified = verifyQuote(args());
        const signedLockupTx = await signLockup({ verified, identity: senderIdentity });
        const { taxi, fetch } = client(
            ok({ txid: "aa".repeat(32), outpoint: { txid: "aa".repeat(32), vout: 0 } }),
        );
        const res = await taxi.submitLockup(verified, signedLockupTx);
        expect(res.outpoint.vout).toBe(0);
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/transfers/tr_01/lockup`);
        expect(JSON.parse(String(fetch.calls[0]!.init.body))).toEqual({
            signedLockupTx,
        });
    });

    it("does not reread a transferId accessor that redirects after validation", async () => {
        const verified = verifyQuote(args());
        const signedLockupTx = await signLockup({ verified, identity: senderIdentity });
        let reads = 0;
        try {
            Object.defineProperty(verified.quote, "transferId", {
                configurable: true,
                enumerable: true,
                get: () => {
                    reads += 1;
                    return reads === 1 ? "tr_01" : "../../redirect";
                },
            });
        } catch {
            // A frozen public view is also an acceptable defense.
        }
        const { taxi, fetch } = client(
            ok({ txid: "aa".repeat(32), outpoint: { txid: "aa".repeat(32), vout: 0 } }),
        );
        await taxi.submitLockup(verified, signedLockupTx);
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/transfers/tr_01/lockup`);
        expect(reads).toBe(0);
    });

    it("throws INVALID_RESPONSE when the lockup response is malformed", async () => {
        const verified = verifyQuote(args());
        const signedLockupTx = await signLockup({ verified, identity: senderIdentity });
        const { taxi } = client(ok({ txid: "zz", outpoint: { txid: "aa", vout: 0 } }));
        await expect(taxi.submitLockup(verified, signedLockupTx)).rejects.toMatchObject({
            code: "INVALID_RESPONSE",
        });
    });

    it("rejects an unsigned envelope before sending it", async () => {
        const verified = verifyQuote(args());
        const { taxi, fetch } = client(ok({}));
        await expect(
            taxi.submitLockup(verified, verified.quote.unsignedLockupTx),
        ).rejects.toThrow();
        expect(fetch.calls).toHaveLength(0);
    });

    it("prepares, verifies, and submits through one safe method", async () => {
        const verified = verifyQuote(args());
        const { taxi, fetch } = client(
            ok({ txid: "aa".repeat(32), outpoint: { txid: "aa".repeat(32), vout: 0 } }),
        );
        await expect(taxi.prepareAndSubmitLockup(verified, senderIdentity)).resolves.toMatchObject({
            txid: "aa".repeat(32),
        });
        expect(fetch.calls).toHaveLength(1);
    });

    it("surfaces the Task 5 submission-unavailable response", async () => {
        const verified = verifyQuote(args());
        const { taxi } = client(() =>
            jsonResponse(503, {
                error: "sender signing and validated submission are not configured",
                code: "lockup_submission_unavailable",
            }),
        );
        await expect(taxi.prepareAndSubmitLockup(verified, senderIdentity)).rejects.toMatchObject({
            code: "lockup_submission_unavailable",
        });
    });
});

describe("status", () => {
    it("GETs the transfer and returns its parsed state", async () => {
        const body = { transferId: "tr_01", state: "locked", updatedAt: 1 };
        const { taxi, fetch } = client(ok(body));
        expect(await taxi.status("tr_01")).toEqual(body);
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/transfers/tr_01`);
    });

    it("percent-encodes an id that would otherwise change the path", async () => {
        const { taxi, fetch } = client(ok({ transferId: "a/b", state: "quoted", updatedAt: 1 }));
        await taxi.status("a/b");
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/transfers/a%2Fb`);
    });

    it("throws INVALID_RESPONSE when state is missing", async () => {
        const { taxi } = client(ok({ transferId: "tr_01", updatedAt: 1 }));
        await expect(taxi.status("tr_01")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });
});

describe("prepareCollect", () => {
    const graph = {
        transferId: "tr_01",
        graphId: "cd".repeat(32),
        arkTx: "ark",
        checkpoints: ["c0", "c1"],
        payoutSats: "800",
    };
    const coin = {
        txid: "aa".repeat(32),
        vout: 1,
        tapTree: Uint8Array.of(1),
        spendLeaf: Uint8Array.of(2),
    };
    const sent = async (ownerCoin: Parameters<TaxiClient["prepareCollect"]>[1]) => {
        const { taxi, fetch } = client(ok(graph));
        await taxi.prepareCollect("tr_01", ownerCoin);
        return JSON.parse(String(fetch.calls[0]?.init.body)).ownerCoin;
    };

    it("sends the coin's operator key tweaks as hex, and omits none it lacks", async () => {
        const tweak = new Uint8Array(32).fill(0x1a);
        expect(await sent({ ...coin, operatorKeyTweaks: [tweak] })).toEqual({
            txid: coin.txid,
            vout: 1,
            tapTree: "01",
            spendLeaf: "02",
            operatorKeyTweaks: [bytesToHex(tweak)],
        });
        expect(await sent({ ...coin, operatorKeyTweaks: [] })).not.toHaveProperty(
            "operatorKeyTweaks",
        );
        expect(await sent(coin)).not.toHaveProperty("operatorKeyTweaks");
    });
});

describe("receiver claims", () => {
    const receiverAddress = new ArkAddress(serverKey, receiverKey, "ark");
    const USDT_WIRE = { txid: "12".repeat(32), groupIndex: 7 };
    const lockedClaim = () => {
        const lockedQuote = quote();
        return {
            transferId: "adv-1",
            receiverAddress: receiverAddress.encode(),
            state: "locked",
            claimable: true,
            updatedAt: 1_000_000_000,
            claim: {
                params: lockedQuote.params,
                covenantAddress: lockedQuote.covenantAddress,
                outpoint: { txid: "ab".repeat(32), vout: 0 },
                assetUnits: "200000000",
                fare: { currency: "asset", units: "1000000", assetId: USDT_WIRE },
                batchExpiry: { kind: "height", value: "900000" },
                recoveryLocktime: { kind: "height", value: "899928" },
            },
        };
    };

    it("decodes complete locked claim batches and changed events", () => {
        const claim = lockedClaim();
        expect(decodeClaimsSnapshot({ claims: [claim] })).toEqual({ claims: [claim] });
        expect(decodeClaimsChanged({ claims: [claim] })).toEqual({ claims: [claim] });
    });

    it.each([
        [
            "assetUnits",
            (claim: ReturnType<typeof lockedClaim>) => ({
                ...claim,
                claim: { ...claim.claim, assetUnits: "1e3" },
            }),
        ],
        [
            "receiverAddress",
            (claim: ReturnType<typeof lockedClaim>) => ({
                ...claim,
                receiverAddress: "",
            }),
        ],
        [
            "claimable",
            (claim: ReturnType<typeof lockedClaim>) => ({
                ...claim,
                claimable: "yes",
            }),
        ],
        ["claim", (claim: ReturnType<typeof lockedClaim>) => ({ ...claim, claim: undefined })],
        [
            "batchExpiry",
            (claim: ReturnType<typeof lockedClaim>) => ({
                ...claim,
                claim: { ...claim.claim, batchExpiry: { kind: "other", value: "900000" } },
            }),
        ],
        [
            "recoveryLocktime",
            (claim: ReturnType<typeof lockedClaim>) => ({
                ...claim,
                claim: { ...claim.claim, recoveryLocktime: { kind: "height", value: "-1" } },
            }),
        ],
        [
            "outpoint",
            (claim: ReturnType<typeof lockedClaim>) => ({
                ...claim,
                claim: { ...claim.claim, outpoint: { txid: "zz", vout: 0 } },
            }),
        ],
        ["updatedAt", (claim: ReturnType<typeof lockedClaim>) => ({ ...claim, updatedAt: -1 })],
    ])("rejects a malformed %s without returning a valid sibling", (_field, mutate) => {
        const batch = { claims: [lockedClaim(), mutate(lockedClaim())] };
        expect(() => decodeClaimsSnapshot(batch)).toThrowError(TaxiError);
        expect(() => decodeClaimsSnapshot(batch)).toThrowError(
            expect.objectContaining({ code: ClientErrorCode.InvalidResponse }),
        );
    });

    it("lists claims with one receiver query parameter per unique address", async () => {
        const first = receiverAddress.encode();
        const second = `${first}/second`;
        const { taxi, fetch } = client(ok({ claims: [lockedClaim()] }));

        await expect(
            taxi.listClaims({ receiverAddresses: [first, first, second, first] }),
        ).resolves.toEqual({ claims: [lockedClaim()] });
        expect(fetch.calls[0]?.url).toBe(
            `${BASE}/v1/claims?receiver=${encodeURIComponent(first)}&receiver=${encodeURIComponent(second)}`,
        );
    });

    it.each([
        ["empty", []],
        ["too-large", Array.from({ length: 65 }, (_, index) => `receiver-${index}`)],
    ])(
        "rejects a %s receiver batch before creating a transport",
        async (_name, receiverAddresses) => {
            const fetch = recordingFetch(ok({ claims: [] }));
            const eventSourceFactory = vi.fn(() => new FakeEventSource("unused"));
            const taxi = new TaxiClient({ baseUrl: BASE, fetch, eventSourceFactory });

            await expect(taxi.listClaims({ receiverAddresses })).rejects.toMatchObject({
                code: ClientErrorCode.InvalidReceiverBatch,
            });
            expect(() =>
                taxi.subscribeClaims({
                    receiverAddresses,
                    onSnapshot: vi.fn(),
                    onChanged: vi.fn(),
                    onError: vi.fn(),
                }),
            ).toThrow(expect.objectContaining({ code: ClientErrorCode.InvalidReceiverBatch }));
            expect(fetch.calls).toHaveLength(0);
            expect(eventSourceFactory).not.toHaveBeenCalled();
        },
    );

    it("names senders after receivers, and senders alone, in one batch of 64", async () => {
        const sender = bytesToHex(senderKey);
        const { taxi, fetch } = client(ok({ claims: [], held: [] }));
        await taxi.listClaims({ receiverAddresses: [], senderKeys: [sender, sender] });
        await taxi.listClaims({
            receiverAddresses: [receiverAddress.encode()],
            senderKeys: [sender],
        });
        expect(fetch.calls.map(({ url }) => url)).toEqual([
            `${BASE}/v1/claims?sender=${sender}`,
            `${BASE}/v1/claims?receiver=${encodeURIComponent(receiverAddress.encode())}&sender=${sender}`,
        ]);
        const receivers = Array.from({ length: 63 }, (_, index) => `receiver-${index}`);
        for (const owners of [
            { receiverAddresses: receivers, senderKeys: [sender, "ff".repeat(32)] },
            { receiverAddresses: [], senderKeys: [sender.toUpperCase()] },
        ])
            await expect(taxi.listClaims(owners)).rejects.toMatchObject({
                code: ClientErrorCode.InvalidReceiverBatch,
            });
        expect(fetch.calls).toHaveLength(2);
    });

    it("rejects a malformed claims list response", async () => {
        const { taxi } = client(ok({ claims: [{ ...lockedClaim(), updatedAt: -1 }] }));
        await expect(
            taxi.listClaims({ receiverAddresses: [receiverAddress.encode()] }),
        ).rejects.toMatchObject({ code: ClientErrorCode.InvalidResponse });
    });

    it("subscribes once for multiple receivers and dispatches named claim events", () => {
        const source = new FakeEventSource("unused");
        const onSnapshot = vi.fn();
        const onChanged = vi.fn();
        const first = receiverAddress.encode();
        const second = `${first}/second`;
        const eventSourceFactory = vi.fn((url: string) => {
            expect(url).toBe(
                `${BASE}/v1/claims/events?receiver=${encodeURIComponent(first)}&receiver=${encodeURIComponent(second)}`,
            );
            return source;
        });
        const taxi = new TaxiClient({
            baseUrl: BASE,
            eventSourceFactory,
        });

        const close = taxi.subscribeClaims({
            receiverAddresses: [first, first, second, first],
            onSnapshot,
            onChanged,
            onError: vi.fn(),
        });
        const body = { claims: [lockedClaim()] };
        source.emit("claims-snapshot", JSON.stringify(body));
        source.emit("claims-changed", JSON.stringify(body));

        expect(onSnapshot).toHaveBeenCalledWith(body);
        expect(onChanged).toHaveBeenCalledWith(body);
        expect(eventSourceFactory).toHaveBeenCalledTimes(1);
        close();
    });

    it("reports malformed event data without dispatching a partial claim batch", () => {
        const source = new FakeEventSource("unused");
        const onSnapshot = vi.fn();
        const onChanged = vi.fn();
        const onError = vi.fn();
        const taxi = new TaxiClient({ baseUrl: BASE, eventSourceFactory: () => source });
        taxi.subscribeClaims({
            receiverAddresses: [receiverAddress.encode()],
            onSnapshot,
            onChanged,
            onError,
        });

        source.emit("claims-snapshot", "not json");
        source.emit(
            "claims-changed",
            JSON.stringify({ claims: [lockedClaim(), { ...lockedClaim(), updatedAt: -1 }] }),
        );

        expect(onSnapshot).not.toHaveBeenCalled();
        expect(onChanged).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenLastCalledWith(
            expect.objectContaining({ code: ClientErrorCode.InvalidResponse }),
        );
    });

    it("does not treat a consumer callback failure as malformed event data", () => {
        const source = new FakeEventSource("unused");
        const onError = vi.fn();
        const boom = new Error("consumer failed");
        const onSnapshot = vi
            .fn<(snapshot: { claims: unknown[] }) => void>()
            .mockImplementationOnce(() => {
                throw boom;
            });
        const onChanged = vi
            .fn<(event: { claims: unknown[] }) => void>()
            .mockImplementationOnce(() => {
                throw boom;
            });
        const taxi = new TaxiClient({ baseUrl: BASE, eventSourceFactory: () => source });
        taxi.subscribeClaims({
            receiverAddresses: [receiverAddress.encode()],
            onSnapshot,
            onChanged,
            onError,
        });

        expect(() =>
            source.emit("claims-snapshot", JSON.stringify({ claims: [lockedClaim()] })),
        ).toThrow(boom);
        source.emit("claims-snapshot", JSON.stringify({ claims: [lockedClaim()] }));
        expect(() =>
            source.emit("claims-changed", JSON.stringify({ claims: [lockedClaim()] })),
        ).toThrow(boom);
        source.emit("claims-changed", JSON.stringify({ claims: [lockedClaim()] }));
        expect(onSnapshot).toHaveBeenCalledTimes(2);
        expect(onChanged).toHaveBeenCalledTimes(2);
        expect(onError).not.toHaveBeenCalled();
    });

    it("surfaces transport errors without closing the reconnecting EventSource", () => {
        const source = new FakeEventSource("unused");
        const onError = vi.fn();
        const taxi = new TaxiClient({ baseUrl: BASE, eventSourceFactory: () => source });
        taxi.subscribeClaims({
            receiverAddresses: [receiverAddress.encode()],
            onSnapshot: vi.fn(),
            onChanged: vi.fn(),
            onError,
        });

        source.emit("error");

        expect(onError).toHaveBeenCalledWith(
            expect.objectContaining({ code: ClientErrorCode.Network }),
        );
        expect(source.close).not.toHaveBeenCalled();
    });

    it("removes handlers and closes an EventSource only once", () => {
        const source = new FakeEventSource("unused");
        const onSnapshot = vi.fn();
        const taxi = new TaxiClient({ baseUrl: BASE, eventSourceFactory: () => source });
        const close = taxi.subscribeClaims({
            receiverAddresses: [receiverAddress.encode()],
            onSnapshot,
            onChanged: vi.fn(),
            onError: vi.fn(),
        });

        close();
        close();
        source.emit("claims-snapshot", JSON.stringify({ claims: [lockedClaim()] }));

        expect(source.close).toHaveBeenCalledTimes(1);
        expect(onSnapshot).not.toHaveBeenCalled();
        expect(source.listeners.get("claims-snapshot")).toEqual(new Set());
        expect(source.listeners.get("claims-changed")).toEqual(new Set());
        expect(source.listeners.get("error")).toEqual(new Set());
    });

    it("fails with a stable error when EventSource is unavailable", () => {
        const saved = globalThis.EventSource;
        try {
            Object.defineProperty(globalThis, "EventSource", {
                configurable: true,
                value: undefined,
            });
            const taxi = new TaxiClient({ baseUrl: BASE });
            expect(() =>
                taxi.subscribeClaims({
                    receiverAddresses: [receiverAddress.encode()],
                    onSnapshot: vi.fn(),
                    onChanged: vi.fn(),
                    onError: vi.fn(),
                }),
            ).toThrow(expect.objectContaining({ code: "EVENT_SOURCE_UNAVAILABLE" }));
        } finally {
            Object.defineProperty(globalThis, "EventSource", { configurable: true, value: saved });
        }
    });

    it("uses an EventSource installed after the client was built", () => {
        const saved = globalThis.EventSource;
        try {
            Object.defineProperty(globalThis, "EventSource", {
                configurable: true,
                value: undefined,
            });
            const taxi = new TaxiClient({ baseUrl: BASE });
            const source = new FakeEventSource("unused");
            const installed = vi.fn(function () {
                return source;
            });
            Object.defineProperty(globalThis, "EventSource", {
                configurable: true,
                value: installed,
            });
            taxi.subscribeClaims({
                receiverAddresses: [receiverAddress.encode()],
                onSnapshot: vi.fn(),
                onChanged: vi.fn(),
                onError: vi.fn(),
            });
            expect(installed).toHaveBeenCalledWith(
                `${BASE}/v1/claims/events?receiver=${encodeURIComponent(receiverAddress.encode())}`,
            );
        } finally {
            Object.defineProperty(globalThis, "EventSource", { configurable: true, value: saved });
        }
    });
});

describe("transfer status stream", () => {
    const status = (state = "locking") => ({ transferId: "tr_01", state, updatedAt: 1 });
    const subscribe = (source: FakeEventSource, transferIds = ["tr_01"]) => {
        const handlers = {
            onSnapshot: vi.fn(),
            onChanged: vi.fn(),
            onHeartbeat: vi.fn(),
            onError: vi.fn(),
        };
        const factory = vi.fn(() => source);
        const close = new TaxiClient({
            baseUrl: BASE,
            eventSourceFactory: factory,
        }).subscribeTransfers({ transferIds, ...handlers });
        return { ...handlers, factory, close };
    };

    it("decodes strict transfer batches with lenient statuses", () => {
        const body = { transfers: [{ ...status(), futureField: true }] };
        expect(decodeTransfersSnapshot(body)).toEqual(body);
        expect(decodeTransfersChanged(body)).toEqual(body);
        for (const bad of [{}, { transfers: [status()], extra: 1 }, { transfers: [{}] }])
            expect(() => decodeTransfersSnapshot(bad)).toThrow(
                expect.objectContaining({ code: ClientErrorCode.InvalidResponse }),
            );
    });

    it("opens one stream for its distinct ids and delivers snapshot, change and heartbeat", () => {
        const source = new FakeEventSource("unused");
        const stream = subscribe(source, ["tr_01", "tr/02", "tr_01"]);
        source.emit("transfers-snapshot", JSON.stringify({ transfers: [status()] }));
        source.emit("transfers-changed", JSON.stringify({ transfers: [status("locked")] }));
        source.emit("heartbeat", "{}");

        expect(stream.factory).toHaveBeenCalledExactlyOnceWith(
            `${BASE}/v1/transfers/events?transfer=tr_01&transfer=tr%2F02`,
        );
        expect(stream.onSnapshot).toHaveBeenCalledExactlyOnceWith({ transfers: [status()] });
        expect(stream.onChanged).toHaveBeenCalledExactlyOnceWith({
            transfers: [status("locked")],
        });
        expect(stream.onHeartbeat).toHaveBeenCalledOnce();
        expect(stream.onError).not.toHaveBeenCalled();
        stream.close();
        stream.close();
        expect(source.close).toHaveBeenCalledOnce();
        for (const type of ["transfers-snapshot", "transfers-changed", "heartbeat", "error"])
            expect(source.listeners.get(type)).toEqual(new Set());
    });

    it("reports a malformed event and a transport error without closing the stream", () => {
        const source = new FakeEventSource("unused");
        const stream = subscribe(source);
        source.emit("transfers-changed", JSON.stringify({ transfers: [status()], extra: 1 }));
        source.emit("error");

        expect(stream.onChanged).not.toHaveBeenCalled();
        expect(stream.onError.mock.calls.map(([error]) => error.code)).toEqual([
            ClientErrorCode.InvalidResponse,
            ClientErrorCode.Network,
        ]);
        expect(stream.onError.mock.calls[1]![0].cause).toEqual({ data: "" });
        expect(source.close).not.toHaveBeenCalled();
    });

    it("refuses an empty or oversized id batch before connecting", () => {
        for (const transferIds of [[], Array.from({ length: 65 }, (_, i) => `tr_${i}`)]) {
            const source = new FakeEventSource("unused");
            expect(() => subscribe(source, transferIds)).toThrow(
                expect.objectContaining({ code: ClientErrorCode.InvalidTransferBatch }),
            );
        }
    });
});

describe("streamHealth", () => {
    it("is live for 35 s after each event and reports one stale stream", () => {
        vi.useFakeTimers();
        try {
            const stale = vi.fn();
            const health = streamHealth(stale);
            expect(health.live()).toBe(false);
            health.seen();
            vi.advanceTimersByTime(STREAM_STALE_MS - 1);
            expect(health.live()).toBe(true);
            health.seen();
            vi.advanceTimersByTime(STREAM_STALE_MS - 1);
            expect(stale).not.toHaveBeenCalled();
            vi.advanceTimersByTime(1);
            expect(health.live()).toBe(false);
            expect(stale).toHaveBeenCalledOnce();
            expect(STREAM_STALE_MS).toBe(35_000);
        } finally {
            vi.useRealTimers();
        }
    });

    it("reports a stream that never delivers, unless stopped", () => {
        vi.useFakeTimers();
        try {
            const stale = vi.fn();
            streamHealth(stale);
            streamHealth(stale).stop();
            vi.advanceTimersByTime(STREAM_STALE_MS);
            expect(stale).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
