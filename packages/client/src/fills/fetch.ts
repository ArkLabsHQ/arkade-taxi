import { lookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";

export interface TaxiUrlPolicy {
    isMainnet: boolean;
    allowPrivate: boolean;
}

const BODY_CAP_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;
const PRIVATE_SUFFIXES = [".local", ".internal", ".home.arpa", ".localhost"];
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

const stripRootDot = (host: string): string => (host.endsWith(".") ? host.slice(0, -1) : host);
const isIpLiteral = (host: string): boolean => host.startsWith("[") || IPV4_LITERAL.test(host);

const ipv4Octets = (host: string): [number, number, number, number] | null => {
    if (!IPV4_LITERAL.test(host)) return null;
    const parts = host.split(".").map(Number);
    return parts.length === 4 ? (parts as [number, number, number, number]) : null;
};

const isPrivateIPv4 = ([a, b, c, d]: [number, number, number, number]): boolean =>
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0 && d !== 9 && d !== 10) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;

const EMBEDDED_V4_PREFIXES = ["0:0:0:0:0:0:", "0:0:0:0:0:ffff:", "64:ff9b:0:0:0:0:"];
const NON_GLOBAL_V6_PREFIXES = ["2001:db8:", "2002:"];

const expandIPv6 = (bare: string): string[] => {
    const [head = [], tail] = bare.split("::").map((side) => (side === "" ? [] : side.split(":")));
    return tail
        ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail]
        : head;
};

const isPrivateIPv6 = (bare: string): boolean => {
    const hextets = expandIPv6(bare);
    const full = hextets.join(":");
    if (EMBEDDED_V4_PREFIXES.some((prefix) => full.startsWith(prefix))) {
        const [hi = 0, lo = 0] = hextets.slice(6).map((hextet) => parseInt(hextet, 16));
        return isPrivateIPv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
    }
    const [first = 0, second = 0] = hextets.slice(0, 2).map((hextet) => parseInt(hextet, 16));
    if ((first & 0xe000) !== 0x2000) return true;
    if (first === 0x2001 && second < 0x200) return true;
    if (NON_GLOBAL_V6_PREFIXES.some((prefix) => full.startsWith(prefix))) return true;
    return first === 0x3fff && second < 0x1000;
};

const isPrivate = (host: string): boolean => {
    const bare = stripRootDot(host);
    if (bare === "localhost") return true;
    if (bare.startsWith("[")) return isPrivateIPv6(bare.slice(1, -1));
    const octets = ipv4Octets(bare);
    if (octets && isPrivateIPv4(octets)) return true;
    if (!bare.includes(".")) return true;
    return PRIVATE_SUFFIXES.some((suffix) => bare.endsWith(suffix));
};

export const publicTaxiAddress = async (host: string, resolve: typeof lookup = lookup) => {
    const addresses = await resolve(host, { all: true, order: "verbatim" });
    if (addresses.length === 0) throw new Error(`taxi DNS returned no addresses for ${host}`);
    for (const { address, family } of addresses) {
        if (family !== 4 && family !== 6)
            throw new Error(`taxi DNS returned an unknown address family for ${host}`);
        const canonical = family === 6 ? new URL(`http://[${address}]`).hostname : address;
        if (isPrivate(canonical))
            throw new Error(`taxi DNS resolved to a private address for ${host}`);
    }
    return addresses;
};

const headersOf = (raw: IncomingHttpHeaders): Headers => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(raw)) {
        for (const each of Array.isArray(value) ? value : value === undefined ? [] : [value])
            headers.append(name, each);
    }
    return headers;
};

/** A supplied signal owns the request deadline. Otherwise apply the same bound as guardedTaxiFetch. */
export const createPinnedTaxiFetch =
    (
        pin: (host: string) => Promise<readonly { address: string; family: number }[]> = (host) =>
            publicTaxiAddress(host),
    ) =>
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const target = new Request(input, init);
        const url = new URL(target.url);
        const lookup: LookupFunction = (host, options, callback) => {
            pin(host).then(
                (vetted) =>
                    callback(
                        null,
                        options.all ? [...vetted] : vetted[0]!.address,
                        vetted[0]!.family,
                    ),
                (error: unknown) => callback(new TaxiLookupError(error), "", 4),
            );
        };
        const body = target.body === null ? undefined : Buffer.from(await target.arrayBuffer());
        return new Promise<Response>((settle, reject) => {
            const secure = url.protocol === "https:";
            const send = secure ? httpsRequest : httpRequest;
            const options = {
                method: target.method,
                headers: { ...Object.fromEntries(target.headers), "accept-encoding": "identity" },
                lookup,
                autoSelectFamily: true,
                agent: secure ? new HttpsAgent() : new HttpAgent(),
                signal:
                    init?.signal ??
                    AbortSignal.any([target.signal, AbortSignal.timeout(TIMEOUT_MS)]),
            };
            const outgoing = send(url, options, (incoming) => {
                const status = incoming.statusCode ?? 502;
                try {
                    const stream = NULL_BODY_STATUS.has(status)
                        ? null
                        : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
                    settle(
                        new Response(stream, {
                            status,
                            statusText: incoming.statusMessage,
                            headers: headersOf(incoming.headers),
                        }),
                    );
                } catch (error) {
                    incoming.destroy();
                    reject(error instanceof Error ? error : new Error(String(error)));
                }
            });
            outgoing.on("upgrade", (incoming, socket) => {
                socket.destroy();
                reject(
                    new Error(`taxi response was a protocol upgrade: HTTP ${incoming.statusCode}`),
                );
            });
            let connected = false;
            outgoing.once("socket", (socket) =>
                socket.once("connect", () => void (connected = true)),
            );
            outgoing.on("error", (error) =>
                reject(
                    connected || error instanceof TaxiLookupError
                        ? error
                        : new TaxiConnectError(error),
                ),
            );
            outgoing.end(body);
        });
    };

export const normalizeTaxiUrl = (raw: string, policy: TaxiUrlPolicy): string => {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`taxi url must be an absolute URL, got "${raw}"`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error(`taxi url must be http or https, got "${url.protocol}"`);
    if (policy.isMainnet) {
        if (url.protocol !== "https:")
            throw new Error(`taxi url must use https on mainnet, got "${url.protocol}"`);
        if (url.port !== "" && url.port !== "443")
            throw new Error(`taxi url must use port 443 on mainnet, got "${url.port}"`);
    }
    if (url.username !== "" || url.password !== "")
        throw new Error("taxi url must not carry credentials");
    if (url.search !== "") throw new Error("taxi url must not carry a query");
    if (url.hash !== "") throw new Error("taxi url must not carry a fragment");
    if (policy.isMainnet && isIpLiteral(url.hostname))
        throw new Error(`taxi url host must be a DNS name on mainnet, got "${url.hostname}"`);
    if (stripRootDot(url.hostname).split(".").includes(""))
        throw new Error(`taxi url host has an empty label, got "${url.hostname}"`);
    if (!policy.allowPrivate && isPrivate(url.hostname))
        throw new Error(`taxi url host must not be private, got "${url.hostname}"`);
    const host = stripRootDot(url.hostname) + (url.port ? `:${url.port}` : "");
    return `${url.protocol}//${host}${url.pathname === "/" ? "" : url.pathname}`;
};

const readCapped = async (body: ReadableStream<Uint8Array> | null): Promise<Uint8Array> => {
    if (!body) return new Uint8Array(0);
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > BODY_CAP_BYTES) {
            await reader.cancel();
            throw new Error(`taxi response body too large: over ${BODY_CAP_BYTES} bytes`);
        }
        chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
};

export class TaxiRateLimitedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TaxiRateLimitedError";
    }
}

export class TaxiLookupError extends Error {
    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.name = "TaxiLookupError";
    }
}

export class TaxiConnectError extends Error {
    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.name = "TaxiConnectError";
    }
}

export interface TaxiRateLimiter {
    hasRoom(key: string): boolean;
    take(key: string): boolean;
}

export class TaxiFixedWindowLimiter implements TaxiRateLimiter {
    private readonly windows = new Map<string, { start: number; count: number }>();

    constructor(
        private readonly limit: number,
        private readonly windowSeconds: number,
        private readonly now: () => number,
    ) {}

    take(key: string): boolean {
        const now = this.now();
        if (this.windows.size >= 10_000) this.prune(now);
        const window = this.windows.get(key);
        if (!window || now - window.start >= this.windowSeconds) {
            this.windows.delete(key);
            this.windows.set(key, { start: now, count: 1 });
            return true;
        }
        if (window.count >= this.limit) return false;
        window.count += 1;
        return true;
    }

    hasRoom(key: string): boolean {
        const window = this.windows.get(key);
        return (
            !window || this.now() - window.start >= this.windowSeconds || window.count < this.limit
        );
    }

    private prune(now: number): void {
        for (const [key, window] of this.windows) {
            if (now - window.start >= this.windowSeconds) this.windows.delete(key);
        }
        if (this.windows.size < 10_000) return;
        const excess = this.windows.size - 5_000;
        let dropped = 0;
        for (const key of this.windows.keys()) {
            if (dropped++ >= excess) break;
            this.windows.delete(key);
        }
    }
}

export const guardedTaxiFetch =
    (
        base: typeof fetch,
        limiter: TaxiRateLimiter,
        options: { timeoutMs?: number; global?: TaxiRateLimiter } = {},
    ): typeof fetch =>
    async (input, init) => {
        const target =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const host = stripRootDot(new URL(target).hostname);
        if (!limiter.hasRoom(host))
            throw new TaxiRateLimitedError(`taxi host is rate-limited: ${host}`);
        if (options.global && !options.global.take("*")) {
            throw new TaxiRateLimitedError("taxi quote reads are rate-limited across every host");
        }
        if (!limiter.take(host))
            throw new TaxiRateLimitedError(`taxi host is rate-limited: ${host}`);

        const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
        const response = await base(input, { ...init, redirect: "error", signal });
        const discard = () => response.body?.cancel().catch(() => undefined);
        if (response.status >= 300 && response.status < 400) {
            await discard();
            throw new Error(`taxi response was a redirect: HTTP ${response.status}`);
        }
        const declared = response.headers.get("content-length");
        if (declared !== null && Number(declared) > BODY_CAP_BYTES) {
            await discard();
            throw new Error(`taxi response body too large: content-length ${declared} bytes`);
        }
        const body = await readCapped(response.body);
        return new Response(
            NULL_BODY_STATUS.has(response.status) ? null : (body as unknown as BodyInit),
            {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            },
        );
    };
