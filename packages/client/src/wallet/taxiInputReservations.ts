import { COLLECT_JOURNAL, type HeldCollectReservations } from "./heldCollect";
import type { Outpoint, ServiceWorkerWallet } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import type { RecyclePlan, VerifiedClaim } from "./claims";
import { isFinalizedTaxiClaimConflict, type TaxiConflictReporter } from "./taxiClaimConflict";

type Reservation = { release: () => void | Promise<void> };

type TaxiInputReservation = {
    id: string;
    outpoints: Outpoint[];
    phase: "reserving" | "submitting" | "submitted";
    claimTxid?: string;
    claimOutpoint?: Outpoint;
};

type ReservationWallet = Pick<
    ServiceWorkerWallet,
    "identity" | "getArkadeReader" | "getContractManager"
> & {
    reserveVtxos?: (
        outpoints: Outpoint[],
        reservationId: string,
    ) => Reservation | Promise<Reservation>;
};

export interface TaxiInputReservationDeps {
    storage: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key"> & {
        readonly length: number;
    };
    onError?: TaxiConflictReporter;
}

export const createTaxiInputReservations = (deps: TaxiInputReservationDeps) => {
    const { storage } = deps;
    const txid = (value: unknown): value is string =>
        typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    const operatorScope = (serverUrl: string) => {
        const url = new URL(serverUrl);
        return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
    };
    const JOURNAL_ID = /^taxi-(claim|send|collect):/;

    const readJournal = (key: string): TaxiInputReservation[] => {
        const raw = storage.getItem(key);
        if (raw === null) return [];
        let entries: unknown;
        try {
            entries = JSON.parse(raw);
        } catch (cause) {
            throw new Error("Taxi payment recovery records are invalid", { cause });
        }
        if (
            !Array.isArray(entries) ||
            entries.some(
                (entry) =>
                    !entry ||
                    typeof entry.id !== "string" ||
                    !JOURNAL_ID.test(entry.id) ||
                    !Array.isArray(entry.outpoints) ||
                    !entry.outpoints.length ||
                    entry.outpoints.some(
                        (outpoint: Outpoint) =>
                            !txid(outpoint?.txid) ||
                            !Number.isSafeInteger(outpoint?.vout) ||
                            outpoint.vout < 0,
                    ) ||
                    !["reserving", "submitting", "submitted"].includes(entry.phase) ||
                    (entry.claimTxid !== undefined && !txid(entry.claimTxid)) ||
                    (entry.claimOutpoint !== undefined &&
                        (!txid(entry.claimOutpoint?.txid) ||
                            !Number.isSafeInteger(entry.claimOutpoint?.vout) ||
                            entry.claimOutpoint.vout < 0)),
            )
        )
            throw new Error("Taxi payment recovery records are invalid");
        return entries;
    };

    const writeJournal = (key: string, entry: TaxiInputReservation) => {
        const entries = readJournal(key).filter((other) => other.id !== entry.id);
        storage.setItem(key, JSON.stringify([...entries, entry]));
    };

    const removeJournal = (key: string, id: string) => {
        const entries = readJournal(key).filter((entry) => entry.id !== id);
        if (entries.length) storage.setItem(key, JSON.stringify(entries));
        else storage.removeItem(key);
    };

    const storageKey = async (
        wallet: ReservationWallet,
        network: string,
        serverUrl: string,
        journal = "taxi-input-reservations",
    ) => {
        const prefix = `${journal}:${network}:`;
        const suffix = `:${hex.encode(await wallet.identity.xOnlyPublicKey())}`;
        const scope = operatorScope(serverUrl);
        const key = `${prefix}${scope}${suffix}`;
        const aliases = Array.from({ length: storage.length }, (_, index) =>
            storage.key(index),
        ).filter((candidate): candidate is string => {
            if (
                !candidate ||
                candidate === key ||
                !candidate.startsWith(prefix) ||
                !candidate.endsWith(suffix)
            )
                return false;
            try {
                return operatorScope(candidate.slice(prefix.length, -suffix.length)) === scope;
            } catch {
                return false;
            }
        });
        if (aliases.length) {
            const merged = new Map<string, TaxiInputReservation>();
            const rank = { reserving: 0, submitting: 1, submitted: 2 };
            for (const entry of [key, ...aliases].flatMap(readJournal)) {
                const known = merged.get(entry.id);
                if (!known) merged.set(entry.id, entry);
                else {
                    if (
                        JSON.stringify(known.outpoints) !== JSON.stringify(entry.outpoints) ||
                        (known.claimTxid &&
                            entry.claimTxid &&
                            known.claimTxid !== entry.claimTxid) ||
                        (known.claimOutpoint &&
                            entry.claimOutpoint &&
                            JSON.stringify(known.claimOutpoint) !==
                                JSON.stringify(entry.claimOutpoint))
                    )
                        throw new Error("Taxi payment recovery records conflict");
                    merged.set(entry.id, {
                        ...(rank[known.phase] >= rank[entry.phase] ? known : entry),
                        ...(known.claimTxid || entry.claimTxid
                            ? { claimTxid: known.claimTxid ?? entry.claimTxid }
                            : {}),
                        ...(known.claimOutpoint || entry.claimOutpoint
                            ? { claimOutpoint: known.claimOutpoint ?? entry.claimOutpoint }
                            : {}),
                    });
                }
            }
            storage.setItem(key, JSON.stringify([...merged.values()]));
            for (const alias of aliases) storage.removeItem(alias);
        }
        return key;
    };

    const releaseObserved = async (
        wallet: ReservationWallet,
        key: string,
        entry: TaxiInputReservation,
        hold: Reservation,
    ) => {
        if (entry.phase !== "reserving") {
            const spent = (coins: { txid: string; vout: number; isSpent?: boolean }[]) =>
                entry.outpoints.every((outpoint) =>
                    coins.some(
                        (coin) =>
                            coin.txid === outpoint.txid &&
                            coin.vout === outpoint.vout &&
                            coin.isSpent,
                    ),
                );
            const reader = await wallet.getArkadeReader();
            const { vtxos } = await reader.getVtxos({ outpoints: entry.outpoints });
            const ownSpent = spent(vtxos);
            const unspent = (
                coins: {
                    txid: string;
                    vout: number;
                    isSpent?: boolean;
                    spentBy?: string;
                    settledBy?: string;
                    isSwept?: boolean;
                }[],
            ) =>
                entry.outpoints.every((outpoint) => {
                    const matches = coins.filter(
                        (coin) => coin.txid === outpoint.txid && coin.vout === outpoint.vout,
                    );
                    return (
                        matches.length === 1 &&
                        matches[0].isSpent === false &&
                        !matches[0].spentBy &&
                        !matches[0].settledBy &&
                        !matches[0].isSwept
                    );
                });
            if (
                !ownSpent &&
                (!entry.id.startsWith("taxi-claim:") ||
                    !entry.claimOutpoint ||
                    !unspent(vtxos) ||
                    !(await isFinalizedTaxiClaimConflict(
                        reader,
                        entry.claimOutpoint,
                        entry.outpoints,
                        deps.onError,
                    )))
            )
                return;
            const manager = await wallet.getContractManager();
            await manager.refreshOutpoints(entry.outpoints);
            const stored = await manager.getStoredContractsWithVtxos();
            const local = stored.flatMap(({ vtxos }) => vtxos);
            if (
                ownSpent
                    ? !spent(local)
                    : !unspent(local) ||
                      !unspent((await reader.getVtxos({ outpoints: entry.outpoints })).vtxos)
            )
                return;
        }
        await hold.release();
        removeJournal(key, entry.id);
    };

    const read = async (
        wallet: ReservationWallet,
        network: string,
        serverUrl: string,
        journal?: string,
    ) => readJournal(await storageKey(wallet, network, serverUrl, journal));

    const reconcile = async (
        wallet: ReservationWallet,
        network: string,
        serverUrl: string,
        journal?: string,
    ) => {
        const key = await storageKey(wallet, network, serverUrl, journal);
        const entries = readJournal(key);
        if (!entries.length) return;
        if (!wallet.reserveVtxos)
            throw new Error("This wallet cannot safely reserve Taxi payment inputs");
        for (const entry of entries) {
            const hold = await wallet.reserveVtxos(entry.outpoints, entry.id);
            await releaseObserved(wallet, key, entry, hold);
        }
    };

    const reserve = async (
        wallet: ReservationWallet,
        network: string,
        serverUrl: string,
        id: string,
        outpoints: Outpoint[],
        resume = false,
        claimOutpoint?: Outpoint,
        journal?: string,
    ) => {
        if (!JOURNAL_ID.test(id))
            throw new Error(
                `Taxi payment inputs need a taxi-claim:, taxi-send: or taxi-collect: id, not ${id}`,
            );
        if (!wallet.reserveVtxos)
            throw new Error("This wallet cannot safely reserve Taxi payment inputs");
        const selected = outpoints.map(({ txid, vout }) => ({ txid, vout }));
        const originalClaim = claimOutpoint && {
            txid: claimOutpoint.txid,
            vout: claimOutpoint.vout,
        };
        const key = await storageKey(wallet, network, serverUrl, journal);
        const known = readJournal(key).find((entry) => entry.id === id);
        if (known && !resume) throw new Error("Check the previous Taxi payment before retrying");
        if (known && JSON.stringify(known.outpoints) !== JSON.stringify(selected))
            throw new Error("Taxi payment inputs differ from its recovery record");
        const entry: TaxiInputReservation = known ?? {
            id,
            outpoints: selected,
            phase: resume ? "submitting" : "reserving",
            ...(originalClaim ? { claimOutpoint: originalClaim } : {}),
        };
        writeJournal(key, entry);
        const hold = await wallet.reserveVtxos(entry.outpoints, id);
        if (entry.phase === "reserving") entry.phase = "submitting";
        writeJournal(key, entry);
        return {
            release: async (claimTxid?: string) => {
                if (claimTxid !== undefined && !txid(claimTxid))
                    throw new Error("Taxi returned an invalid claim transaction");
                // No txid drops the hold unproven: callers do so only once nothing they signed can land, or for a collect
                // freed at its bound, where a late release costs a failed spend, never funds.
                entry.phase = claimTxid ? "submitted" : "reserving";
                entry.claimTxid = claimTxid;
                writeJournal(key, entry);
                await releaseObserved(wallet, key, entry, hold);
            },
        };
    };

    const reserveClaim = (
        wallet: ReservationWallet,
        network: string,
        serverUrl: string,
        offer: VerifiedClaim,
        plan: RecyclePlan,
    ) => {
        const original = offer.claim.claim?.outpoint;
        if (!original) throw new Error("Taxi claim recovery outpoint is unavailable");
        return reserve(
            wallet,
            network,
            serverUrl,
            `taxi-claim:${offer.taxi.url}:${offer.claim.transferId}`,
            [{ txid: plan.coin.txid, vout: plan.coin.vout }],
            false,
            original,
        );
    };

    const collectReservations = (
        wallet: ReservationWallet,
        network: string,
        serverUrl: string,
    ): HeldCollectReservations => {
        const list = () => read(wallet, network, serverUrl, COLLECT_JOURNAL);
        const hold = (id: string, outpoints: Outpoint[], resume: boolean) =>
            reserve(wallet, network, serverUrl, id, outpoints, resume, undefined, COLLECT_JOURNAL);
        return {
            list,
            reserve: (id, { txid, vout }, resume) => hold(id, [{ txid, vout }], resume),
            free: async (id) => {
                const entry = (await list()).find((row) => row.id === id);
                if (entry) await (await hold(id, entry.outpoints, true)).release();
            },
        };
    };
    return { read, reconcile, reserve, reserveClaim, collectReservations };
};
