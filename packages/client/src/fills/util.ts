import { TapTreeCoder, VtxoScript } from "@arkade-os/sdk";
import { sameBytes } from "../lockup";
import type { CarrierWriteGuard, TaxiAttempt, TaxiCoin } from "./types";

export const startCarrierWrite = <T>(
    store: CarrierWriteGuard,
    id: string,
    expected: TaxiAttempt,
    start: () => Promise<T>,
): Promise<T> => (store.startCarrierWrite ? store.startCarrierWrite(id, expected, start) : start());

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

export const sameVtxoTaprootTrees = (
    actual: readonly Uint8Array[],
    expected: readonly Uint8Array[],
): boolean => {
    if (actual.length !== expected.length) return false;
    const unmatched = [...expected];
    for (const raw of actual) {
        const match = unmatched.findIndex((held) => {
            if (sameBytes(raw, held)) return true;
            const tree = VtxoScript.decode(held);
            const arkd = TapTreeCoder.encode(
                tree.scripts.map((script, index) => ({
                    depth: Math.min(index + 1, tree.scripts.length - 1),
                    version: 0xc0,
                    script: Uint8Array.from(script),
                })),
            );
            return sameBytes(raw, tree.encode()) || sameBytes(raw, arkd);
        });
        if (match < 0) return false;
        unmatched.splice(match, 1);
    }
    return true;
};
