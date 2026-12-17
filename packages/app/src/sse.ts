import type { Context } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { ServiceError } from "./errors";

export type SendEvent = (event: string, data: unknown) => Promise<void>;

/** Every open stream holds a socket and adds its keys to each feed sample. */
export const MAX_OPEN_STREAMS = 512;

export interface StreamSlots {
    open: number;
    readonly max: number;
}

const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Writes `snapshot`, then whatever `subscribe` sends, and a named heartbeat
 * every 15 seconds until either side ends the stream. */
export function eventStream(
    c: Context,
    slots: StreamSlots,
    snapshot: { event: string; data: unknown },
    subscribe: (send: SendEvent, stop: () => void) => () => void,
): Response {
    // Hono runs HEAD through this GET handler and the node adapter never aborts
    // the discarded body, so a subscription here would never be released.
    if (c.req.method === "HEAD") {
        return c.body(null, 200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "close",
        });
    }
    if (slots.open >= slots.max)
        throw new ServiceError("stream_capacity", 503, "too many open streams; retry later");
    slots.open++;
    let held = true;
    const release = () => {
        if (held) {
            held = false;
            slots.open--;
        }
    };
    const serve = async (stream: SSEStreamingApi) => {
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let resolveEnded!: () => void;
        const ended = new Promise<void>((resolve) => {
            resolveEnded = resolve;
        });
        const stop = () => stream.abort();
        const cleanup = () => {
            release();
            clearInterval(heartbeat);
            unsubscribe?.();
            c.req.raw.signal.removeEventListener("abort", stop);
            resolveEnded();
        };
        stream.onAbort(cleanup);
        c.req.raw.signal.addEventListener("abort", stop, { once: true });
        if (c.req.raw.signal.aborted) {
            stop();
            return;
        }
        let writing = Promise.resolve();
        const write = (text: string): Promise<void> => {
            const next = writing.then(async () => {
                if (stream.aborted) return;
                // Hono write/writeSSE swallow transport errors; pipe propagates them.
                await stream.pipe(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode(text));
                            controller.close();
                        },
                    }),
                );
            });
            writing = next.catch(stop);
            return next;
        };
        try {
            const initial = write(frame(snapshot.event, snapshot.data));
            unsubscribe = subscribe((event, data) => write(frame(event, data)), stop);
            await initial;
            if (stream.aborted) return;
            let heartbeatPending = false;
            heartbeat = setInterval(() => {
                if (heartbeatPending) return;
                heartbeatPending = true;
                void write(frame("heartbeat", {}))
                    .catch(stop)
                    .finally(() => {
                        heartbeatPending = false;
                    });
            }, 15_000);
            await ended;
        } catch {
            stop();
        } finally {
            cleanup();
        }
    };
    try {
        const response = streamSSE(c, serve);
        response.headers.set("Connection", "close");
        return response;
    } catch (error) {
        release();
        throw error;
    }
}
