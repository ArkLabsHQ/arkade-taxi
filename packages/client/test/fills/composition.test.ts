import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
    CarrierReplayUnsentError,
    type CarrierWriteGuard,
    TaxiConnectError,
    TaxiLookupError,
    TaxiRateLimitedError,
    createCarrierPinLedger,
} from "../../src/fills";
import { MemoryAttemptStore, carrierFor, rowFor, seedSubmitting } from "./carrierFixture";

const captureFetch = (respond: () => Response | Promise<Response>) => {
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        posted.push(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return respond();
    });
    onTestFinished(() => {
        vi.unstubAllGlobals();
    });
    return posted;
};

describe("the Taxi carrier composition", () => {
    it("replays an unanswered fill once on a store without a write guard", async () => {
        const store = new MemoryAttemptStore();
        const legacy: CarrierWriteGuard = store;
        legacy.startCarrierWrite = undefined;
        const { attempt } = seedSubmitting(store);
        const posted = captureFetch(() => new Response(null, { status: 503 }));
        const reconcile = await carrierFor(store, { unanswered: ["row"] });
        await expect(reconcile(rowFor())).rejects.toThrow();
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        expect(posted).toHaveLength(1);
        expect(await store.readCarrierAttempt("row")).toEqual(attempt);
    });

    it("does not replay a fill parked while awaiting proof", async () => {
        const store = new MemoryAttemptStore();
        const { attempt } = seedSubmitting(store);
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const posted = captureFetch(() => new Response(null, { status: 503 }));
        const reconcile = await carrierFor(store, {
            pins,
            unanswered: ["row"],
            chain: {
                getVtxos: async () => {
                    store.parked = true;
                    return { vtxos: [] };
                },
                getVirtualTxs: async () => ({ txs: [] }),
            },
        });
        const replay = () =>
            expect(reconcile(rowFor())).rejects.toBeInstanceOf(CarrierReplayUnsentError);
        await replay();
        await replay();
        expect(posted).toEqual([]);
        expect(await store.readCarrierAttempt("row")).toEqual(attempt);
        expect(pins.heldFor("row")).toHaveLength(1);
    });

    it("skips a replay that expires while waiting for permission to write", async () => {
        const store = new MemoryAttemptStore();
        seedSubmitting(store);
        let now = 1_000;
        store.startCarrierWrite = async (_id, _expected, start) => {
            now = 1_530;
            return start();
        };
        const posted = captureFetch(() => new Response(null, { status: 503 }));
        const reconcile = await carrierFor(store, { unanswered: ["row"], now: () => now });
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        expect(now).toBe(1_530);
        expect(posted).toEqual([]);
    });

    it.each([
        ["the limiter", () => new TaxiRateLimitedError("taxi host is rate-limited: taxi.example")],
        [
            "a failed pinned lookup",
            () => new TaxiLookupError(new Error("getaddrinfo EAI_AGAIN taxi.example")),
        ],
        [
            "a refused connection",
            () => new TaxiConnectError(new Error("connect ECONNREFUSED 203.0.113.7:443")),
        ],
    ])(
        "keeps the replay token for a refusal by %s before the POST, and spends it for a failure after one",
        async (_, refusal) => {
            const store = new MemoryAttemptStore();
            seedSubmitting(store);
            const pins = createCarrierPinLedger();
            pins.adopt("row", () => {});
            let reply: () => Response = () => {
                throw refusal();
            };
            const posted = captureFetch(() => reply());
            const reconcile = await carrierFor(store, { pins, unanswered: ["row"] });
            const pass = async () => reconcile(rowFor()).catch((error: unknown) => error);
            const row = rowFor();

            expect(await pass()).toBeInstanceOf(CarrierReplayUnsentError);
            expect(posted).toHaveLength(1);

            reply = () =>
                new Response(
                    new ReadableStream({
                        start: (controller) =>
                            controller.error(new Error("connection reset while reading the reply")),
                    }),
                    { status: 200 },
                );
            const lostReply = await pass();
            expect(lostReply).toBeInstanceOf(Error);
            expect(lostReply).not.toBeInstanceOf(CarrierReplayUnsentError);
            expect(posted).toHaveLength(2);

            expect(await reconcile(row)).toEqual({ status: "pending" });
            expect(posted).toHaveLength(2);
            expect(pins.heldFor("row")).toHaveLength(1);
        },
    );
});
