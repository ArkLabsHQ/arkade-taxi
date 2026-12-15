import { advanceKind } from "./ledger";
import type { Advance, ExpiryDeadline } from "./types";

/** Whether a covenant may still be renewed at `now`, wall-clock unix seconds. Within
 * `guardSeconds` of the reclaim CLTV the coin belongs to recovery, which a renewal
 * moving its outpoint would race. */
export const renewable = (advance: Advance, now: bigint, guardSeconds: bigint): boolean =>
    advance.state === "locked" &&
    advanceKind(advance) === "covenant" &&
    advance.failureCode === undefined &&
    advance.recoveryLocktime?.kind === "time" &&
    advance.recoveryLocktime.value - now > guardSeconds;

/** Due once the coin's expiry is inside the window, capped at half the coin's own life: a
 * successor is born with all of it left, so a renewal cannot make it due at once. A coin
 * whose life cannot be measured in seconds, height expiry or unknown birth, is never due.
 * The SDK reads a zero or null wire birth as the epoch, which would lift the cap. */
export const renewalDue = (
    advance: Advance,
    coin: { expiry?: ExpiryDeadline; createdAt?: bigint } | undefined,
    now: bigint,
    window: { beforeExpirySeconds: bigint; guardSeconds: bigint },
): boolean => {
    const expiry = coin?.expiry;
    if (expiry?.kind !== "time" || coin?.createdAt === undefined || coin.createdAt <= 0n)
        return false;
    const half = (expiry.value - coin.createdAt) / 2n;
    return (
        renewable(advance, now, window.guardSeconds) &&
        expiry.value - now <=
            (half < window.beforeExpirySeconds ? half : window.beforeExpirySeconds)
    );
};

export interface RenewalWindows {
    /** Seconds before expiry the renewal is due. */
    dueSeconds: bigint;
    /** Seconds before expiry an unrenewed coin raises a warning, then pauses quoting. */
    warningSeconds: bigint;
    criticalSeconds: bigint;
}

/**
 * The Executor renews at expiry minus the smaller of its reserve and the template's window,
 * and is given a third of that lead to land. Until this many seconds before expiry the renewal
 * is the Executor's: neither the keeper nor an alarm acts on it.
 */
export const executorHandoverSeconds = (reserveSeconds: bigint, windowSeconds: bigint): bigint => {
    const lead = reserveSeconds < windowSeconds ? reserveSeconds : windowSeconds;
    if (lead <= 0n) throw new Error("the Executor's renewal lead must be positive");
    return lead - lead / 3n;
};

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** The keeper's and the alarms' windows, held back to the Executor's handover when one renews. */
export const renewalWindows = (
    windows: RenewalWindows,
    executor?: { reserveSeconds: bigint },
): RenewalWindows => {
    if (!executor) return windows;
    const handover = executorHandoverSeconds(executor.reserveSeconds, windows.dueSeconds);
    return {
        dueSeconds: min(windows.dueSeconds, handover),
        warningSeconds: min(windows.warningSeconds, handover),
        criticalSeconds: min(windows.criticalSeconds, handover / 2n),
    };
};

/** The least life a foreign coin may have, which the setting raises but never lowers. A
 * covenant born with R seconds is first due at R/2, so at four critical windows that
 * first pass lands on the Executor's handover (2C) and the keeper still has a whole
 * window in hand before an unrenewed coin latches the pause. */
export const senderExpiryFloorSeconds = (
    configured: bigint | undefined,
    windows: Pick<RenewalWindows, "criticalSeconds">,
): bigint => {
    const bound = 4n * windows.criticalSeconds;
    return configured !== undefined && configured > bound ? configured : bound;
};
