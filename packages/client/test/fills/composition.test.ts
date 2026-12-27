import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
    CarrierReplayUnsentError,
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
