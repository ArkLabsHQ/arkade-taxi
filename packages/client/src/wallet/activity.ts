import type { HeldWire } from "@arkade-taxi/protocol";
import { heldAssetId } from "./collect";
import { ClientErrorCode, streamHealth, TaxiClient, TaxiError, type StreamHealth } from "../index";
import { FIRST_RETRY_MS, MAX_RETRY_MS, MAX_TRANSFER_BATCH, feedClosed } from "../client";
import { claimKey } from "./claims";
import { boundedFetch } from "./context";
import { DECIMAL, isCanonicalTxid, isHttpUrl, isTransferId } from "./wire";

export interface RememberedTaxi {
    network: string;
    url: string;
    operatorKey: string;
}

export interface TaxiActivity {
    role: "sender" | "receiver";
    network: string;
    taxiUrl: string;
    transferId: string;
    mode?: "recycle" | "purchase" | "sponsored";
    /** Bitcoin records omit assetId and express units in sats. */
    assetId?: string;
    units: string;
    carrierSats?: string;
    fare?: { currency: "sats" | "asset"; units: string };
    destination?: string;
    returnsTo?: "sender" | "receiver";
    lockupTxid?: string;
    claimTxid?: string;
    spentTxid?: string;
    expectedReleaseTxid?: string;
    otherReleaseTxids?: string[];
    reportedReleaseTxid?: string;
    releaseTxid?: string;
    state: string;
    submissionPhase?: string;
    failureCode?: string;
    failureDetail?: string;
    updatedAt: number;
    createdAt: number;
}

type Status = Awaited<ReturnType<TaxiClient["status"]>>;
type StatusClient = Pick<TaxiClient, "status" | "sponsoredStatus"> &
    Partial<Pick<TaxiClient, "subscribeTransfers">>;

export interface TaxiActivityStoreOptions {
    storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> &
        Partial<Pick<Storage, "key" | "length">>;
    client?: (url: string) => StatusClient;
    onError?: (error: unknown, message: string) => void;
    /** Unix seconds. */
    now?: () => number;
    pageProtocol?: string;
}

const STORAGE_KEY = "taxiActivity";
const REVISION = STORAGE_KEY + ":";
const MAX_CLOSED = 200;
const MAX_TEXT = 512;
const MAX_UNITS = 2n ** 64n - 1n;
// A larger Unix timestamp cannot be rendered as a JavaScript Date.
const MAX_TIME = 8_640_000_000_000;
const RANK = new Map([
    ["quoted", 0],
    ["locking", 1],
    ["locked", 2],
    ["recovering", 3],
    ["recycled", 4],
    ["purchased", 4],
    ["refunded", 4],
    ["recovered", 4],
    ["expired", 4],
]);
const isUnits = (value: unknown): value is string =>
    typeof value === "string" && DECIMAL.test(value) && BigInt(value) <= MAX_UNITS;
const isText = (value: unknown): value is string =>
    typeof value === "string" && value.length <= MAX_TEXT;
const isTime = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_TIME;
const optional = (value: unknown, check: (value: unknown) => boolean): boolean =>
    value === undefined || check(value);
const validOtherReturns = (r: Partial<TaxiActivity>) =>
    r.otherReleaseTxids === undefined ||
    (r.expectedReleaseTxid !== undefined &&
        Array.isArray(r.otherReleaseTxids) &&
        r.otherReleaseTxids.every(isCanonicalTxid));
const signedReturns = (r: TaxiActivity) =>
    r.expectedReleaseTxid ? [r.expectedReleaseTxid, ...(r.otherReleaseTxids ?? [])] : [];

export const isTaxiActivity = (value: unknown): value is TaxiActivity => {
    const r = value as Partial<TaxiActivity> | null;
    return (
        typeof r === "object" &&
        r !== null &&
        (r.role === "sender" || r.role === "receiver") &&
        typeof r.network === "string" &&
        isHttpUrl(r.taxiUrl) &&
        isTransferId(r.transferId) &&
        optional(
            r.mode,
            (mode) => mode === "recycle" || mode === "purchase" || mode === "sponsored",
        ) &&
        optional(r.assetId, (id) => typeof id === "string" && /^[0-9a-fA-F]{68}$/.test(id)) &&
        isUnits(r.units) &&
        optional(r.carrierSats, isUnits) &&
        optional(r.fare, (fare) => {
            const { currency, units } = (fare ?? {}) as Partial<NonNullable<TaxiActivity["fare"]>>;
            return (currency === "sats" || currency === "asset") && isUnits(units);
        }) &&
        optional(r.destination, isText) &&
        optional(r.returnsTo, (to) => to === "sender" || to === "receiver") &&
        validOtherReturns(r) &&
        optional(r.reportedReleaseTxid, isCanonicalTxid) &&
        [r.lockupTxid, r.claimTxid, r.spentTxid, r.releaseTxid, r.expectedReleaseTxid].every(
            (txid) => optional(txid, isCanonicalTxid),
        ) &&
        (r.state === "gone" || RANK.has(r.state as string)) &&
        [r.submissionPhase, r.failureCode, r.failureDetail].every((text) =>
            optional(text, isText),
        ) &&
        isTime(r.updatedAt) &&
        isTime(r.createdAt)
    );
};

// Older records may have invalid release metadata. Keep the underlying payment recoverable.
const storedActivity = (value: unknown): value is TaxiActivity => {
    const r = value as Partial<TaxiActivity> | null;
    if (!r || typeof r !== "object") return false;
    if (!optional(r.releaseTxid, isCanonicalTxid)) delete r.releaseTxid;
    if (!optional(r.expectedReleaseTxid, isCanonicalTxid)) delete r.expectedReleaseTxid;
    if (!validOtherReturns(r)) delete r.otherReleaseTxids;
    if (r.releaseTxid && r.releaseTxid !== r.expectedReleaseTxid) {
        if (!r.expectedReleaseTxid && (r.state === "refunded" || r.state === "recovered"))
            r.reportedReleaseTxid = r.releaseTxid;
        delete r.releaseTxid;
    }
    return isTaxiActivity(r);
};

export const taxiActivityKey = ({
    role,
    taxiUrl,
    transferId,
}: Pick<TaxiActivity, "role" | "taxiUrl" | "transferId">): string =>
    `${role} ${taxiUrl} ${transferId}`;

const storageId = (row: TaxiActivity) => `${row.network}\0${taxiActivityKey(row)}`;

export const isTaxiActivityOpen = ({
    mode,
    state,
}: Pick<TaxiActivity, "mode" | "state">): boolean =>
    ["quoted", "locking", ...(mode === "sponsored" ? [] : ["locked", "recovering"])].includes(
        state,
    );

const advances = (current: TaxiActivity, next: TaxiActivity): boolean => {
    if (next.state === "gone") return isTaxiActivityOpen(current);
    if (current.state === "gone") return true;
    const [from, to] = [RANK.get(current.state)!, RANK.get(next.state)!];
    return to > from || (to === from && next.updatedAt >= current.updatedAt);
};
const statusOf = ({
    state,
    submissionPhase,
    failureCode,
    failureDetail,
    updatedAt,
}: TaxiActivity) => ({ state, submissionPhase, failureCode, failureDetail, updatedAt });
const merge = (current: TaxiActivity, next: TaxiActivity): TaxiActivity => {
    const merged = {
        ...current,
        ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
        ...statusOf(advances(current, next) ? next : current),
        createdAt: current.createdAt,
    };
    if (current.expectedReleaseTxid) {
        const ids = new Set([...signedReturns(current), ...signedReturns(next)]);
        // Keep the paid transaction in the original field for readers that know only one attempt.
        merged.expectedReleaseTxid =
            current.releaseTxid ?? next.expectedReleaseTxid ?? current.expectedReleaseTxid;
        ids.delete(merged.expectedReleaseTxid);
        if (ids.size) merged.otherReleaseTxids = [...ids];
        else delete merged.otherReleaseTxids;
    }
    return merged;
};

export const releaseTxidOf = (r: TaxiActivity): string | undefined =>
    r.releaseTxid === r.expectedReleaseTxid && isCanonicalTxid(r.releaseTxid)
        ? r.releaseTxid
        : undefined;

export const isTaxiActivityUnresolved = (r: TaxiActivity): boolean => {
    if (isTaxiActivityOpen(r)) return true;
    if (r.expectedReleaseTxid) return !releaseTxidOf(r);
    return (
        (r.state === "recovered" || r.state === "refunded") && r.role === (r.returnsTo ?? "sender")
    );
};

const withinCap = (records: TaxiActivity[]): TaxiActivity[] => {
    let closed = 0;
    return records.filter((r) => isTaxiActivityUnresolved(r) || ++closed <= MAX_CLOSED);
};

export const taxiActivityTxids = (r: TaxiActivity): string[] => {
    const locked = (RANK.get(r.state) ?? 0) >= 2 && r.state !== "expired";
    return [locked ? r.lockupTxid : undefined, r.claimTxid, r.spentTxid, releaseTxidOf(r)].filter(
        isCanonicalTxid,
    );
};

export const taxiPaymentTxids = (record: TaxiActivity): string[] =>
    (record.role === "sender"
        ? [
              record.lockupTxid,
              ["refunded", "recovered"].includes(record.state) ? record.spentTxid : undefined,
          ]
        : [record.claimTxid, record.spentTxid]
    ).filter((id): id is string => Boolean(id));

/** Join only the wallet owner's transactions. A release pays an existing transfer. */
export function mergeTaxiActivity<Row>(
    rows: readonly Row[],
    records: readonly TaxiActivity[],
    view: {
        transactions: (row: Row) => { txids: readonly string[]; releaseCandidate?: string };
        attach: (row: Row, record: TaxiActivity) => Row;
        standalone: (record: TaxiActivity) => Row;
    },
): Row[] {
    const releases = new Set(records.map(releaseTxidOf).filter(isCanonicalTxid));
    const output: Row[] = [];
    const positions = new Map<string, number[]>();
    for (const row of rows) {
        const { txids, releaseCandidate } = view.transactions(row);
        if (releaseCandidate && releases.has(releaseCandidate)) continue;
        for (const id of new Set(txids)) {
            if (!id) continue;
            const indices = positions.get(id);
            if (indices) indices.push(output.length);
            else positions.set(id, [output.length]);
        }
        output.push(row);
    }
    for (const record of records) {
        const ids = taxiPaymentTxids(record);
        const matches = new Set(ids.flatMap((id) => positions.get(id) ?? []));
        for (const i of matches) output[i] = view.attach(output[i], record);
        if (!matches.size) output.push(view.standalone(record));
    }
    return output;
}

export class TaxiActivityStore {
    private version = 0;
    private generation = 0;
    private lifetime?: AbortController;
    private readonly listeners = new Set<() => void>();
    private readonly inFlight = new Map<string, Promise<void>>();
    private readonly failing = new Set<string>();
    private readonly unknownStates = new Set<string>();

    constructor(private readonly options: TaxiActivityStoreOptions) {}

    private report(error: unknown, message: string): void {
        try {
            this.options.onError?.(error, message);
        } catch {
            /* Diagnostics cannot abort a payment. */
        }
    }

    private revisions(): string[] {
        const { storage } = this.options;
        const keys: string[] = [];
        if (storage.key) {
            const count = storage.length ?? 0;
            for (let i = 0; i < count; i++) {
                const key = storage.key(i);
                if (key?.startsWith(REVISION)) keys.push(key);
            }
        }
        return keys.sort();
    }

    private snapshot(strict = false) {
        const { storage } = this.options;
        const records = new Map<string, TaxiActivity>();
        const revisions = new Map<string, string>();
        let next = 1;
        const parse = (key: string, empty?: unknown): unknown => {
            try {
                const raw = storage.getItem(key);
                return raw === null ? empty : JSON.parse(raw);
            } catch (error) {
                if (strict) throw error;
            }
        };
        const stored = parse(STORAGE_KEY, []);
        let mirror = Array.isArray(stored);
        const add = (value: unknown, key?: string) => {
            if ((strict || !key) && !isTaxiActivity(value)) {
                if (strict) throw new Error("Unreadable Taxi activity");
                if (!key) mirror = false;
            }
            if (!storedActivity(value)) return;
            const id = storageId(value);
            if (key) revisions.set(key, id);
            const before = records.get(id);
            records.delete(id);
            records.set(id, before ? merge(before, value) : value);
        };
        if (strict && !mirror) throw new Error("Unreadable Taxi activity");
        if (Array.isArray(stored)) for (const row of stored.reverse()) add(row);
        for (const key of this.revisions()) {
            const n = Number(key.split(":")[1]);
            if (Number.isSafeInteger(n)) next = Math.max(next, n + 1);
            add(parse(key), key);
        }
        return { records: [...records.values()].reverse(), revisions, next, mirror };
    }

    private readAll(): TaxiActivity[] {
        try {
            return withinCap(this.snapshot().records);
        } catch {
            return [];
        }
    }

    private notify(): void {
        this.version += 1;
        this.listeners.forEach((fn) => fn());
    }

    readonly read = (network: string): TaxiActivity[] =>
        this.readAll().filter((r) => r.network === network);
    readonly unresolved = (network: string): TaxiActivity[] =>
        this.snapshot(true).records.filter(
            (r) => r.network === network && isTaxiActivityUnresolved(r),
        );
    readonly getVersion = (): number => this.version;
    get resetSignal(): AbortSignal {
        if (!this.lifetime) {
            this.lifetime = new AbortController();
            globalThis.window?.addEventListener("storage", this.onStorage);
        }
        return this.lifetime.signal;
    }

    private reset(): void {
        const previous = this.lifetime;
        this.generation += 1;
        this.lifetime = undefined;
        if (!this.listeners.size) globalThis.window?.removeEventListener("storage", this.onStorage);
        previous?.abort();
    }

    private readonly onStorage = (event: StorageEvent): void => {
        if (event.key?.startsWith(REVISION)) return this.notify();
        if (event.key !== STORAGE_KEY && event.key !== null) return;
        if (event.key === null || (event.newValue === null && event.oldValue !== null))
            this.reset();
        this.notify();
    };
    readonly subscribe = (listener: () => void): (() => void) => {
        if (!this.listeners.size) globalThis.window?.addEventListener("storage", this.onStorage);
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
            if (!this.listeners.size && !this.lifetime)
                globalThis.window?.removeEventListener("storage", this.onStorage);
        };
    };

    readonly record = (next: TaxiActivity): void => {
        try {
            const { records, revisions, next: sequence, mirror } = this.snapshot();
            const id = storageId(next);
            const current = records.find((r) => storageId(r) === id);
            const merged = current ? merge(current, next) : next;
            if (!isTaxiActivity(merged))
                return this.report(merged, `not recording Taxi transfer ${next.transferId}`);
            if (current && JSON.stringify(current) === JSON.stringify(merged)) return;
            const { storage } = this.options;
            const kept = withinCap([merged, ...records.filter((r) => r !== current)]);
            if (!storage.key || storage.length === undefined) {
                if (!mirror) throw new Error("Unreadable Taxi activity");
                storage.setItem(STORAGE_KEY, JSON.stringify(kept));
                return this.notify();
            }
            // A tab can still see an older localStorage snapshot after acquiring a Web Lock.
            const nonce = crypto.getRandomValues(new Uint32Array(4)).join("-");
            const key = REVISION + String(sequence).padStart(16, "0") + ":" + nonce;
            storage.setItem(key, JSON.stringify(merged));
            try {
                const retained = new Set(kept.slice(1).map(storageId));
                for (const [prior, owner] of revisions)
                    if (!retained.has(owner)) storage.removeItem(prior);
                if (mirror) storage.setItem(STORAGE_KEY, JSON.stringify(kept));
            } finally {
                this.notify();
            }
        } catch (error) {
            this.report(error, `could not record Taxi transfer ${next.transferId}`);
        }
    };

    /** Bind the checked payout to the local payment before handing over the signature. */
    readonly expectSenderRelease = (
        network: string,
        url: string,
        held: HeldWire,
        txid: string,
    ): void => {
        const key = claimKey(url, held.transferId);
        const find = () =>
            this.read(network).find(
                (r) => r.role === held.owner && claimKey(r.taxiUrl, r.transferId) === key,
            );
        const r = find();
        if (!r) return;
        if (
            !isCanonicalTxid(txid) ||
            r.releaseTxid ||
            (r.returnsTo ?? "sender") !== held.owner ||
            (r.assetId
                ? heldAssetId(held) !== r.assetId || held.asset?.owedUnits !== r.units
                : held.owedSats !== r.units) ||
            this.read(network).some(
                (other) =>
                    signedReturns(other).includes(txid) &&
                    taxiActivityKey(other) !== taxiActivityKey(r),
            )
        )
            throw new Error("Taxi return does not match the recorded payment");
        if (signedReturns(r).includes(txid)) return;
        this.record({ ...r, expectedReleaseTxid: txid });
        if (find()?.expectedReleaseTxid !== txid)
            throw new Error("Could not save the expected Taxi return");
    };

    /** Only the wallet's own output feed can confirm either owner's payout, including after reload. */
    readonly confirmSenderReleases = (
        network: string,
        coins: readonly { txid: string; vout: number }[],
    ): void => {
        const paid = new Set(coins.filter((coin) => coin.vout === 1).map((coin) => coin.txid));
        for (const r of this.read(network)) {
            if (r.releaseTxid) continue;
            const txid = signedReturns(r).find((id) => paid.has(id));
            if (txid) this.record({ ...r, expectedReleaseTxid: txid, releaseTxid: txid });
        }
    };

    readonly recordRelease = (
        network: string,
        url: string,
        held: { owner: TaxiActivity["role"]; transferId: string },
        releaseTxid: string,
    ): void => {
        if (held.owner === "sender" || !isCanonicalTxid(releaseTxid)) return;
        const record = this.read(network).find(
            (r) => r.role === held.owner && r.taxiUrl === url && r.transferId === held.transferId,
        );
        if (
            record &&
            !record.releaseTxid &&
            signedReturns(record).includes(releaseTxid) &&
            record.reportedReleaseTxid !== releaseTxid
        )
            this.record({ ...record, reportedReleaseTxid: releaseTxid });
    };
    readonly isReleased = (network: string, key: string): boolean =>
        this.read(network).some(
            (r) => claimKey(r.taxiUrl, r.transferId) === key && !!releaseTxidOf(r),
        );
    readonly recordStatus = (r: TaxiActivity, status: Status): void => {
        if (status.transferId !== r.transferId) return;
        if (r.role === "sender" && status.outpoint && status.outpoint.txid !== r.lockupTxid) return;
        if (!RANK.has(status.state)) {
            if (!this.unknownStates.has(status.state))
                this.report(status.state, "unknown Taxi transfer state");
            this.unknownStates.add(status.state);
            return;
        }
        this.record({
            ...r,
            state: status.state,
            submissionPhase: status.submissionPhase?.slice(0, MAX_TEXT),
            failureCode: status.failureCode?.slice(0, MAX_TEXT),
            failureDetail: status.failureDetail?.slice(0, MAX_TEXT),
            ...(status.spentTxid ? { spentTxid: status.spentTxid } : {}),
            updatedAt: status.updatedAt,
        });
    };

    readonly forget = (): void => {
        this.reset();
        for (const key of this.revisions()) this.options.storage.removeItem(key);
        this.options.storage.removeItem(STORAGE_KEY);
        this.notify();
    };

    private clientFor(url: string): StatusClient {
        return this.options.client?.(url) ?? new TaxiClient({ baseUrl: url, fetch: boundedFetch });
    }

    readonly refresh = (r: TaxiActivity, client?: StatusClient): Promise<void> => {
        const key = taxiActivityKey(r);
        const generation = this.generation;
        const identity = `${generation}\0${r.network}\0${key}\0${r.createdAt}`;
        const running = this.inFlight.get(identity);
        if (running) return running;
        const live = () =>
            generation === this.generation
                ? this.read(r.network).find(
                      (record) =>
                          taxiActivityKey(record) === key && record.createdAt === r.createdAt,
                  )
                : undefined;
        const run = Promise.resolve()
            .then(() => {
                client ??= this.clientFor(r.taxiUrl);
                return r.mode === "sponsored"
                    ? client.sponsoredStatus(r.transferId)
                    : client.status(r.transferId);
            })
            .then(
                (status) => {
                    const record = live();
                    if (record) this.recordStatus(record, status);
                },
                (error) => {
                    if (!(error instanceof TaxiError && error.code === "not_found")) throw error;
                    const record = live();
                    if (!record) return;
                    this.record({
                        ...record,
                        state: "gone",
                        submissionPhase: undefined,
                        failureCode: undefined,
                        failureDetail: undefined,
                        updatedAt: this.options.now?.() ?? Math.floor(Date.now() / 1000),
                    });
                },
            )
            .finally(() => {
                if (this.inFlight.get(identity) === run) this.inFlight.delete(identity);
            });
        this.inFlight.set(identity, run);
        return run;
    };

    /** Open records a page served over `pageProtocol` may read. */
    private watched(network: string, pageProtocol?: string): TaxiActivity[] {
        return this.read(network).filter(
            (r) =>
                isTaxiActivityOpen(r) &&
                !(pageProtocol === "https:" && new URL(r.taxiUrl).protocol === "http:"),
        );
    }

    /** Refreshes `r`, reporting a failure once until a read succeeds again. */
    private refreshReported(r: TaxiActivity): Promise<void> {
        const key = taxiActivityKey(r);
        return this.refresh(r).then(
            () => {
                this.failing.delete(key);
            },
            (error) => {
                if (!this.failing.has(key))
                    this.report(error, `could not read Taxi transfer ${r.transferId}`);
                this.failing.add(key);
            },
        );
    }

    readonly poll = async (
        network: string,
        pageProtocol = this.options.pageProtocol,
    ): Promise<void> => {
        await Promise.all(this.watched(network, pageProtocol).map((r) => this.refreshReported(r)));
    };

    /**
     * Follows the open records of `network` over one status stream per Taxi URL (64 transfers
     * each), reopening it as its open transfers change. A Taxi whose stream is not live
     * (connecting, closed or stale) is polled every 30 s instead. Returns the stop function.
     */
    readonly watch = (
        network: string,
        { pageProtocol = this.options.pageProtocol }: { pageProtocol?: string } = {},
    ): (() => void) => {
        const followers = new Map<string, () => void>();
        let queued = false;
        let stopped = false;
        const sync = () => {
            queued = false;
            if (stopped) return;
            const byUrl = new Map<string, Set<string>>();
            for (const r of this.watched(network, pageProtocol))
                byUrl.set(r.taxiUrl, (byUrl.get(r.taxiUrl) ?? new Set()).add(r.transferId));
            const wanted = new Map<string, [string, string[]]>();
            for (const [url, ids] of byUrl) {
                const sorted = [...ids].sort();
                for (let i = 0; i < sorted.length; i += MAX_TRANSFER_BATCH) {
                    const batch = sorted.slice(i, i + MAX_TRANSFER_BATCH);
                    wanted.set(`${url} ${batch.join(" ")}`, [url, batch]);
                }
            }
            for (const [key, stop] of followers)
                if (!wanted.has(key)) {
                    stop();
                    followers.delete(key);
                }
            for (const [key, [url, batch]] of wanted)
                if (!followers.has(key)) followers.set(key, this.follow(network, url, batch));
        };
        // Deferred: the store notifies from inside a stream's own event handler.
        const unsubscribe = this.subscribe(() => {
            if (queued) return;
            queued = true;
            queueMicrotask(sync);
        });
        sync();
        const resync = typeof window === "undefined" ? setInterval(sync, 30_000) : undefined;
        return () => {
            stopped = true;
            clearInterval(resync);
            unsubscribe();
            followers.forEach((stop) => stop());
            followers.clear();
        };
    };

    private follow(network: string, url: string, ids: readonly string[]): () => void {
        const client = this.clientFor(url);
        const open = (id?: string) =>
            this.read(network).filter(
                (r) =>
                    r.taxiUrl === url &&
                    (id === undefined ? ids.includes(r.transferId) : r.transferId === id) &&
                    isTaxiActivityOpen(r),
            );
        let unsubscribe = () => {};
        let health: StreamHealth | undefined;
        let connected = false;
        let retry: ReturnType<typeof setTimeout> | undefined;
        let delay = FIRST_RETRY_MS;
        const close = () => {
            unsubscribe();
            unsubscribe = () => {};
            health?.stop();
            connected = false;
        };
        const apply = ({ transfers }: { transfers: Status[] }) => {
            health?.seen();
            for (const status of transfers)
                for (const r of open(status.transferId)) this.recordStatus(r, status);
        };
        const connect = () => {
            close();
            if (!client.subscribeTransfers) return;
            health = streamHealth(connect);
            try {
                unsubscribe = client.subscribeTransfers({
                    transferIds: ids,
                    onSnapshot: (snapshot) => {
                        connected = true;
                        delay = FIRST_RETRY_MS;
                        apply(snapshot);
                        const listed = new Set(snapshot.transfers.map((s) => s.transferId));
                        for (const r of open())
                            if (!listed.has(r.transferId)) void this.refreshReported(r);
                    },
                    onChanged: apply,
                    onHeartbeat: () => health?.seen(),
                    onError: (error) => {
                        connected = false;
                        if (error.code !== ClientErrorCode.Network)
                            this.report(error, `Taxi ${url} transfer stream`);
                        if (!feedClosed(error)) return;
                        close();
                        retry = setTimeout(connect, delay);
                        delay = Math.min(delay * 2, MAX_RETRY_MS);
                    },
                });
            } catch {
                close();
            }
        };
        const poll = setInterval(() => {
            if (!(connected && health?.live())) open().forEach((r) => void this.refreshReported(r));
        }, 30_000);
        connect();
        return () => {
            clearInterval(poll);
            clearTimeout(retry);
            close();
        };
    }
}
