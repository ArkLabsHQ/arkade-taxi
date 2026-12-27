/** A Taxi to probe or send through, resolved from a request's params and the wallet's default. */
export interface Bip21Taxi {
    url: string;
    operatorKey?: string;
    fareId?: string;
    payer?: "receiver" | "sender";
}

/**
 * `&taxi=receiver|sender`: who repays the carrier. `&taxiurl=` names the Taxi only when it is not the
 * network's default, which the wallet resolves; the fare is the sender's pick from that Taxi's own terms.
 */
export interface TaxiParams {
    payer: "receiver" | "sender";
    url?: string;
}

export const taxiBaseUrl = (value: string): string | undefined => {
    try {
        const url = new URL(value);
        if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password ||
            /[\s#]/.test(value)
        )
            return undefined;
        return url.origin + url.pathname.replace(/\/+$/, "") + url.search;
    } catch {
        return undefined;
    }
};

/** Never throws: a request with params it cannot read is paid without a Taxi. */
export const decodeTaxiParams = (params: URLSearchParams): TaxiParams | undefined => {
    const first = (name: string): string | undefined => {
        for (const [key, value] of params) if (key.toLowerCase() === name) return value;
        return undefined;
    };
    const payer = first("taxi")?.toLowerCase();
    if (payer !== "receiver" && payer !== "sender") return undefined;
    const url = first("taxiurl")?.trim();
    if (url === undefined) return { payer };
    return taxiBaseUrl(url) ? { payer, url } : undefined;
};

export const encodeTaxiParams = (taxi?: TaxiParams): string =>
    taxi ? `&taxi=${taxi.payer}${taxi.url ? `&taxiurl=${encodeURIComponent(taxi.url)}` : ""}` : "";
