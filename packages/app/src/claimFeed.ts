import { TERMINAL_STATES, type Advance } from "@arkade-taxi/core";
import type { CustodyRecord, CustodyRepository } from "@arkade-taxi/db";
import {
    bytesToHex,
    type ClaimsChangedEvent,
    type HeldWire,
    type ReceiverClaimWire,
    type TransfersChangedEvent,
    type TransferStatusResponse,
} from "@arkade-taxi/protocol";
import { ACTIVE_CLAIM_STATES, listReceiverClaims, toHeldWire } from "./claims";
import { ServiceError } from "./errors";
import { toTransferStatus, type AdvanceStore } from "./quotes";

export interface ClaimFeedLogger {
    error(
        diagnostic: { stage: "sampling" | "projection"; errorCode: string },
        message: string,
    ): void;
}

export interface FeedListener<Event> {
    onChanged(event: Event): void | Promise<void>;
    onError(error: Error): void;
}

export type ClaimFeedListener = FeedListener<ClaimsChangedEvent>;

interface FeedItem {
    transferId: string;
    updatedAt: number;
}

interface FeedSource<Key, Row, Item, Event> {
    name: string;
    logger?: ClaimFeedLogger;
    entry(key: Key): [string, Key];
    read(keys: Key[]): Row[];
    keyOf(row: Row): string;
    project(key: Key, rows: Row[]): Item[];
    event(items: Item[]): Event;
}

interface Subscription<Key, Item, Event> {
    keys: Map<string, Key>;
    listener: FeedListener<Event>;
    previous: Map<string, string>;
    pending: Map<string, Item>;
    writing: boolean;
}

function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(",")}}`;
}

const READ_CHUNK = 64;

const ordered = <Item extends FeedItem>(items: Item[]) =>
    items.sort((a, b) => a.updatedAt - b.updatedAt || a.transferId.localeCompare(b.transferId));

class SampledFeed<Key, Row, Item extends FeedItem, Event> {
    private readonly subscriptions = new Set<Subscription<Key, Item, Event>>();
    private timer?: ReturnType<typeof setInterval>;
    private closed = false;

    constructor(private readonly source: FeedSource<Key, Row, Item, Event>) {}

    private diagnose(stage: "sampling" | "projection", error: unknown): void {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        const errorCode =
            typeof code === "string" && /^SQLITE_[A-Z_]{1,40}$/.test(code)
                ? code
                : error instanceof ServiceError && error.code === "internal_error"
                  ? "internal_error"
                  : "unexpected_error";
        try {
            this.source.logger?.error({ stage, errorCode }, `${this.source.name} failed`);
        } catch {}
    }

    subscribe(
        keys: readonly Key[],
        listener: FeedListener<Event>,
        snapshot: readonly Item[] = [],
    ): () => void {
        if (this.closed) throw new Error(`${this.source.name} is closed`);
        const subscription: Subscription<Key, Item, Event> = {
            keys: new Map(keys.map((key) => this.source.entry(key))),
            listener,
            previous: new Map(snapshot.map((item) => [item.transferId, canonicalJson(item)])),
            pending: new Map(),
            writing: false,
        };
        this.subscriptions.add(subscription);
        this.timer ??= setInterval(() => this.sample(), 250);
        return () => this.remove(subscription);
    }

    close(): void {
        this.closed = true;
        for (const subscription of this.subscriptions) this.fail(subscription);
    }

    private remove(subscription: Subscription<Key, Item, Event>): void {
        this.subscriptions.delete(subscription);
        subscription.pending.clear();
        if (this.subscriptions.size === 0 && this.timer !== undefined) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    private fail(subscription: Subscription<Key, Item, Event>): void {
        if (!this.subscriptions.has(subscription)) return;
        this.remove(subscription);
        try {
            void Promise.resolve(subscription.listener.onError(new Error("internal error"))).catch(
                () => {},
            );
        } catch {}
    }

    private sample(): void {
        const subscriptions = [...this.subscriptions];
        const keys = new Map(subscriptions.flatMap((subscription) => [...subscription.keys]));
        const values = [...keys.values()];
        let rows: Row[];
        try {
            // Every open stream shares this read: unchunked, about 512 full streams pass
            // SQLite's 32766-variable limit and each distinct size caches a statement.
            rows = Array.from({ length: Math.ceil(values.length / READ_CHUNK) }, (_, i) =>
                this.source.read(values.slice(i * READ_CHUNK, (i + 1) * READ_CHUNK)),
            ).flat();
        } catch (error) {
            this.diagnose("sampling", error);
            subscriptions.forEach((subscription) => this.fail(subscription));
            return;
        }
        const grouped = new Map<string, Row[]>();
        for (const row of rows) {
            const key = this.source.keyOf(row);
            const group = grouped.get(key) ?? [];
            group.push(row);
            grouped.set(key, group);
        }
        const projected = new Map<string, Item[] | null>();
        for (const [key, raw] of keys) {
            try {
                projected.set(key, this.source.project(raw, grouped.get(key) ?? []));
            } catch (error) {
                this.diagnose("projection", error);
                projected.set(key, null);
            }
        }
        for (const subscription of subscriptions) {
            if (!this.subscriptions.has(subscription)) continue;
            const groups = [...subscription.keys.keys()].map((key) => projected.get(key)!);
            if (groups.some((group) => group === null)) {
                this.fail(subscription);
                continue;
            }
            const previous = new Map<string, string>();
            for (const item of ordered((groups as Item[][]).flat())) {
                const fingerprint = canonicalJson(item);
                previous.set(item.transferId, fingerprint);
                if (subscription.previous.get(item.transferId) !== fingerprint)
                    subscription.pending.set(item.transferId, item);
            }
            subscription.previous = previous;
            void this.flush(subscription);
        }
    }

    private async flush(subscription: Subscription<Key, Item, Event>): Promise<void> {
        if (subscription.writing) return;
        subscription.writing = true;
        try {
            while (this.subscriptions.has(subscription) && subscription.pending.size > 0) {
                const items = ordered([...subscription.pending.values()]);
                subscription.pending.clear();
                await subscription.listener.onChanged(this.source.event(items));
            }
        } catch {
            this.fail(subscription);
        } finally {
            subscription.writing = false;
        }
    }
}

export class ReceiverClaimFeed extends SampledFeed<
    Uint8Array,
    Advance,
    ReceiverClaimWire,
    ClaimsChangedEvent
> {
    constructor(
        deps: Parameters<typeof listReceiverClaims>[0] & { claimFeedLogger?: ClaimFeedLogger },
    ) {
        super({
            name: "receiver claim feed",
            logger: deps.claimFeedLogger,
            entry: (key) => [bytesToHex(key), key.slice()],
            read: (keys) => deps.advances.byReceiverKeys(keys),
            keyOf: (row) => bytesToHex(row.receiverKey),
            project: (receiverKey, rows) =>
                listReceiverClaims(
                    { config: deps.config, advances: { byReceiverKeys: () => rows } },
                    { addresses: [], receiverKeys: [receiverKey] },
                    [...ACTIVE_CLAIM_STATES, ...TERMINAL_STATES],
                ),
            event: (claims) => ({ claims }),
        });
    }
}

export class TransferFeed extends SampledFeed<
    string,
    Advance,
    TransferStatusResponse,
    TransfersChangedEvent
> {
    constructor(deps: {
        advances: Pick<AdvanceStore, "byIds">;
        claimFeedLogger?: ClaimFeedLogger;
    }) {
        super({
            name: "transfer feed",
            logger: deps.claimFeedLogger,
            entry: (id) => [id, id],
            read: (ids) => deps.advances.byIds(ids),
            keyOf: (row) => row.id,
            project: (_id, rows) => rows.map(toTransferStatus),
            event: (transfers) => ({ transfers }),
        });
    }
}

export interface HeldKey {
    owner: CustodyRecord["owner"];
    key: Uint8Array;
}

/** Custody rows by owner key, so a payout emits an event though its advance never changes. */
export class HeldFeed extends SampledFeed<HeldKey, CustodyRecord, HeldWire, ClaimsChangedEvent> {
    constructor(deps: {
        config: Parameters<typeof toHeldWire>[1];
        custody: Pick<CustodyRepository, "byOwners">;
        claimFeedLogger?: ClaimFeedLogger;
    }) {
        const id = (owner: HeldKey["owner"], key: Uint8Array) =>
            `${owner === "receiver" ? "r" : "s"}:${bytesToHex(key)}`;
        super({
            name: "held feed",
            logger: deps.claimFeedLogger,
            entry: ({ owner, key }) => [id(owner, key), { owner, key: key.slice() }],
            read: (keys) =>
                (["receiver", "sender"] as const).flatMap((owner) =>
                    deps.custody.byOwners(
                        owner,
                        keys.filter((k) => k.owner === owner).map((k) => k.key),
                    ),
                ),
            keyOf: (row) => id(row.owner, row.ownerKey),
            project: (_key, rows) => rows.map((row) => toHeldWire(row, deps.config)),
            event: (held) => ({ claims: [], held }),
        });
    }
}
