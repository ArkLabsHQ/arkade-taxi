import { isHttpUrl } from "./wire";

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

/** Never throws: a request with params it cannot read is paid without a Taxi. */
export const decodeTaxiParams = (params: URLSearchParams): TaxiParams | undefined => {
    const first = (name: string): string | undefined => {
        for (const [key, value] of params) if (key.toLowerCase() === name) return value;
        return undefined;
    };
    const payer = first("taxi")?.toLowerCase();
    if (payer !== "receiver" && payer !== "sender") return undefined;
    const url = first("taxiurl");
    if (url === undefined) return { payer };
    return isHttpUrl(url) ? { payer, url } : undefined;
};

export const encodeTaxiParams = (taxi?: TaxiParams): string =>
    taxi ? `&taxi=${taxi.payer}${taxi.url ? `&taxiurl=${encodeURIComponent(taxi.url)}` : ""}` : "";
