import { canSpendOffchain, type ExtendedVirtualCoin } from "@arkade-os/sdk";
import type { ExpiryDeadline, Outpoint } from "@arkade-taxi/core";
import { ServiceError } from "../errors";
import { normalizeExpiry, renewing } from "./providers";
import type { RuntimeSafety } from "./types";

export interface FundingSelection {
    inputs: ExtendedVirtualCoin[];
    totalValue: bigint;
    batchExpiry: ExpiryDeadline;
}

export function assertFreshSafety(safety: RuntimeSafety, nowMs: number, maxAgeMs: number): void {
    if (
        !safety ||
        !safety.walletSynced ||
        !safety.providerIdentityOk ||
        safety.blockers.length ||
        !Number.isFinite(safety.checkedAt) ||
        nowMs < safety.checkedAt ||
        nowMs - safety.checkedAt >= maxAgeMs ||
        safety.chainHeight === null ||
        safety.chainTime === null ||
        safety.chainHeight < 0n ||
        safety.chainHeight > BigInt(Number.MAX_SAFE_INTEGER) ||
        safety.chainTime <= 0n ||
        safety.chainTime > 8640000000000n
    )
        throw new ServiceError(
            "runtime_unsafe",
            503,
            "fresh verified wallet and chain state required",
        );
}

export function selectOperatorFunding(options: {
    spendable: readonly ExtendedVirtualCoin[];
    reserved: readonly Outpoint[];
    requiredSats: bigint;
    safety: RuntimeSafety;
    nowMs: number;
    maxSnapshotAgeMs: number;
    minExpiryHeadroomBlocks: bigint;
    minExpiryHeadroomSeconds: bigint;
    renewalThresholdSeconds: bigint;
    minReserveSats: bigint;
    /** The floor the change this caller derives from `totalValue - requiredSats`
     * must clear; omitted where the operator's output is not that difference. */
    dustSats?: bigint;
    /** Units the caller owes: coins carrying them are taken first, then plain coins
     * top up the sats. Their other units are the caller's to return as change. */
    asset?: { assetId: string; units: bigint };
}): FundingSelection {
    const { safety, requiredSats, minReserveSats, dustSats } = options;
    assertFreshSafety(safety, options.nowMs, options.maxSnapshotAgeMs);
    const owedUnits = options.asset?.units ?? 0n;
    if (
        requiredSats <= 0n ||
        minReserveSats < 0n ||
        (dustSats !== undefined && dustSats <= 0n) ||
        (options.asset && owedUnits <= 0n)
    )
        throw new Error("inventory: invalid funding requirement");
    const reserved = new Set(options.reserved.map(outpointKey));
    const seen = new Set<string>();
    const candidates: { coin: ExtendedVirtualCoin; expiry: ExpiryDeadline; units: bigint }[] = [];
    for (const coin of options.spendable) {
        const key = outpointKey(coin);
        if (seen.has(key))
            throw new ServiceError("runtime_unsafe", 503, "duplicate wallet outpoint");
        seen.add(key);
        if (
            !/^[0-9a-f]{64}$/.test(coin.txid) ||
            !Number.isInteger(coin.vout) ||
            coin.vout < 0 ||
            coin.vout > 0xffff_ffff
        )
            continue;
        const units =
            coin.assets?.find(({ assetId }) => assetId === options.asset?.assetId)?.amount ?? 0n;
        if (reserved.has(key) || (coin.assets?.length && units <= 0n)) continue;
        if (!Number.isSafeInteger(coin.value) || coin.value <= 0) continue;
        let expiry: ExpiryDeadline;
        try {
            expiry = normalizeExpiry(coin);
        } catch {
            continue;
        }
        const clock = expiry.kind === "height" ? safety.chainHeight! : safety.chainTime!;
        const headroom =
            expiry.kind === "height"
                ? options.minExpiryHeadroomBlocks
                : options.minExpiryHeadroomSeconds;
        if (
            expiry.value - clock < headroom ||
            renewing(coin, options.renewalThresholdSeconds) ||
            !canSpendOffchain(coin, {
                height: Number(safety.chainHeight),
                timestamp: new Date(Number(safety.chainTime) * 1000),
            })
        )
            continue;
        candidates.push({ coin, expiry, units });
    }
    // The reserve protects lendable sats, which an asset coin's sats are not.
    const available = candidates
        .filter(({ units }) => units === 0n)
        .reduce((sum, { coin }) => sum + BigInt(coin.value), 0n);
    // Change below dust pays a sub-dust script no collector of ours reaches, so
    // a selection settles the requirement exactly or leaves change worth keeping.
    const fundable = (totalValue: bigint) =>
        totalValue >= requiredSats &&
        (dustSats === undefined ||
            totalValue === requiredSats ||
            totalValue - requiredSats >= dustSats);
    // Expiry domains have no shared ordering; use a stable domain preference.
    for (const kind of ["height", "time"] as const) {
        const group = candidates
            .filter((c) => c.expiry.kind === kind)
            .sort(
                (a, b) =>
                    compare(a.expiry.value, b.expiry.value) ||
                    compare(a.coin.value, b.coin.value) ||
                    compare(a.coin.txid, b.coin.txid) ||
                    compare(a.coin.vout, b.coin.vout),
            );
        const inputs: ExtendedVirtualCoin[] = [];
        let totalValue = 0n;
        let plainValue = 0n;
        let units = 0n;
        let batchExpiry: ExpiryDeadline | undefined;
        const take = (coin: ExtendedVirtualCoin, expiry: ExpiryDeadline) => {
            inputs.push(coin);
            totalValue += BigInt(coin.value);
            if (!batchExpiry || expiry.value < batchExpiry.value) batchExpiry = expiry;
        };
        for (const candidate of group)
            if (candidate.units > 0n && units < owedUnits) {
                take(candidate.coin, candidate.expiry);
                units += candidate.units;
            }
        for (const { coin, expiry, units: carried } of group) {
            if (carried > 0n || fundable(totalValue)) continue;
            if (available - (plainValue + BigInt(coin.value)) < minReserveSats) continue;
            take(coin, expiry);
            plainValue += BigInt(coin.value);
        }
        if (
            units >= owedUnits &&
            fundable(totalValue) &&
            batchExpiry &&
            available - plainValue >= minReserveSats
        )
            return { inputs, totalValue, batchExpiry };
    }
    throw new ServiceError(
        "operator_inventory_insufficient",
        503,
        "insufficient compatible safe inventory after reservations and reserve",
    );
}

const outpointKey = (outpoint: Outpoint): string => `${outpoint.txid}:${outpoint.vout}`;
const compare = <T extends bigint | number | string>(a: T, b: T): number =>
    a < b ? -1 : a > b ? 1 : 0;
