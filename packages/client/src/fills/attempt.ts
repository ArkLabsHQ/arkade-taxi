import type { TaxiAttempt, TaxiAttemptPhase, TaxiJsonObject, TaxiJsonValue } from "./types";

const VERSION = 1;

const PHASES: ReadonlySet<string> = new Set<TaxiAttemptPhase>([
    "prepared",
    "quoted",
    "submitting",
    "settled",
    "not_submitted",
    "cancelling",
    "cancelled",
]);

const BOUND: ReadonlySet<string> = new Set<TaxiAttemptPhase>([
    "quoted",
    "submitting",
    "settled",
    "cancelling",
    "cancelled",
]);

const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
    "v",
    "phase",
    "snapshot",
    "binding",
    "fill_txid",
]);
const CANONICAL_TXID = /^[0-9a-f]{64}$/;

// Normalize key order on both read and write so compare-and-set uses the same bytes.
const detachJson = (value: unknown, path: string): TaxiJsonValue => {
    if (value === null) return null;
    switch (typeof value) {
        case "boolean":
        case "string":
            return value;
        case "number":
            if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
                throw new Error(
                    `carrier attempt ${path} is not an exactly representable JSON number`,
                );
            }
            return value;
        case "bigint":
            throw new Error(
                `carrier attempt ${path} is a bigint; amounts belong here as canonical decimal strings`,
            );
        case "object":
            break;
        default:
            throw new Error(`carrier attempt ${path} is a ${typeof value}, which is not JSON`);
    }
    if (Array.isArray(value))
        return value.map((entry, index) => detachJson(entry, `${path}[${index}]`));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        throw new Error(`carrier attempt ${path} is a live instance, not a plain JSON object`);
    }
    return Object.fromEntries(
        Object.keys(value as object)
            .sort()
            .map((key) => [
                key,
                detachJson((value as Record<string, unknown>)[key], `${path}.${key}`),
            ]),
    ) as TaxiJsonObject;
};

export const detachTaxiJsonObject = (value: unknown, field: string): TaxiJsonObject => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`carrier attempt ${field} is not a JSON object`);
    }
    return detachJson(value, field) as TaxiJsonObject;
};

const assertBinding = (phase: TaxiAttemptPhase, present: boolean): void => {
    if (BOUND.has(phase) && !present)
        throw new Error(`carrier attempt phase '${phase}' has no quote binding`);
    if (phase === "prepared" && present)
        throw new Error("a prepared carrier attempt has nothing bound to it yet");
};

const assertFillTxid = (phase: TaxiAttemptPhase, fillTxid: unknown): void => {
    if (phase !== "settled") {
        if (fillTxid !== undefined)
            throw new Error(`carrier attempt phase '${phase}' has no fill txid to carry`);
        return;
    }
    if (typeof fillTxid !== "string" || !CANONICAL_TXID.test(fillTxid)) {
        throw new Error(`carrier attempt fill txid '${String(fillTxid)}' is not canonical`);
    }
};

const carrierAttemptToJson = (attempt: TaxiAttempt): Record<string, unknown> => {
    if (!PHASES.has(attempt.phase))
        throw new Error(`carrier attempt phase '${String(attempt.phase)}' is unknown`);
    const binding =
        attempt.binding === undefined
            ? undefined
            : detachTaxiJsonObject(attempt.binding, "binding");
    assertBinding(attempt.phase, binding !== undefined);
    assertFillTxid(attempt.phase, attempt.fillTxid);
    return {
        v: VERSION,
        phase: attempt.phase,
        snapshot: detachTaxiJsonObject(attempt.snapshot, "snapshot"),
        ...(binding === undefined ? {} : { binding }),
        ...(attempt.fillTxid === undefined ? {} : { fill_txid: attempt.fillTxid }),
    };
};

export class TaxiAttemptPhaseError extends Error {
    constructor(
        readonly snapshot: TaxiJsonObject,
        phase: unknown,
    ) {
        const named =
            typeof phase === "string"
                ? `'${phase}'`
                : `of type ${phase === null ? "null" : typeof phase}`;
        super(`carrier attempt phase ${named} is unknown`);
        this.name = "TaxiAttemptPhaseError";
    }
}

const carrierAttemptFromJson = (value: unknown): TaxiAttempt => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("carrier attempt is not an object");
    }
    const raw = value as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
        if (!ENVELOPE_KEYS.has(key)) throw new Error(`carrier attempt has unknown key '${key}'`);
    }
    if (raw.v !== VERSION)
        throw new Error(`carrier attempt version '${String(raw.v)}' is not one this build wrote`);
    const snapshot = detachTaxiJsonObject(raw.snapshot, "snapshot");
    const phase = raw.phase;
    if (typeof phase !== "string" || !PHASES.has(phase)) {
        throw new TaxiAttemptPhaseError(snapshot, phase);
    }
    const binding =
        raw.binding === undefined ? undefined : detachTaxiJsonObject(raw.binding, "binding");
    assertBinding(phase as TaxiAttemptPhase, binding !== undefined);
    assertFillTxid(phase as TaxiAttemptPhase, raw.fill_txid);
    return {
        phase: phase as TaxiAttemptPhase,
        snapshot,
        ...(binding === undefined ? {} : { binding }),
        ...(raw.fill_txid === undefined ? {} : { fillTxid: raw.fill_txid as string }),
    };
};

export const encodeTaxiAttempt = (attempt: TaxiAttempt): string =>
    JSON.stringify(carrierAttemptToJson(attempt));

export const decodeTaxiAttempt = (value: unknown): TaxiAttempt => {
    if (typeof value !== "string") throw new Error("carrier attempt column is not text");
    return carrierAttemptFromJson(JSON.parse(value) as unknown);
};

export const decodeTaxiAttemptOrNull = (value: unknown): TaxiAttempt | null =>
    value === null || value === undefined ? null : decodeTaxiAttempt(value);
