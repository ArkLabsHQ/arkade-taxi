import { TapTreeCoder, VtxoScript } from "@arkade-os/sdk";
import type { TaxiCoin } from "./types";

export const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
export const outpointKey = (txid: string, vout: number): string => `${txid}:${vout}`;
export const usableSatsOf = (coin: Pick<TaxiCoin, "value" | "assets">, dustSats: number): number =>
    coin.assets?.length ? coin.value - dustSats : coin.value;

export const deadlined = <T>(timeoutMs: number, call: string, work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${call} did not answer within ${timeoutMs}ms`)),
            timeoutMs,
        );
        timer.unref();
    });
    void work.catch(() => {});
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
};

const canonical = (value: unknown): unknown => {
    if (typeof value === "bigint") return value.toString();
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([name, field]) => [name, canonical(field)]),
        );
    }
    return value;
};
const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

export const sameVtxoTaprootTrees = (
    actual: readonly Uint8Array[],
    expected: readonly Uint8Array[],
): boolean => {
    if (actual.length !== expected.length) return false;
    const unmatched = [...expected];
    for (const raw of actual) {
        const match = unmatched.findIndex((held) => {
            if (same(raw, held)) return true;
            const tree = VtxoScript.decode(held);
            const arkd = TapTreeCoder.encode(
                tree.scripts.map((script, index) => ({
                    depth: Math.min(index + 1, tree.scripts.length - 1),
                    version: 0xc0,
                    script: Uint8Array.from(script),
                })),
            );
            return same(raw, tree.encode()) || same(raw, arkd);
        });
        if (match < 0) return false;
        unmatched.splice(match, 1);
    }
    return true;
};
