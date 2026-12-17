import type { Context } from "hono";
import { describe, expect, it } from "vitest";
import { eventStream, type StreamSlots } from "../src/sse";

describe("eventStream", () => {
    it("frees its slot when the response cannot be built", () => {
        const slots: StreamSlots = { open: 0, max: 1 };
        const c = {
            req: { method: "GET", raw: { signal: new AbortController().signal } },
            header: () => {
                throw new Error("header refused");
            },
        } as unknown as Context;
        expect(() =>
            eventStream(c, slots, { event: "snapshot", data: {} }, () => () => {}),
        ).toThrow("header refused");
        expect(slots.open).toBe(0);
    });
});
