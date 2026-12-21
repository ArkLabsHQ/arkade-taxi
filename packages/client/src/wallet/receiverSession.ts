import { toXOnlySignerHex, type IWallet } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import type { HeldWire } from "@arkade-taxi/protocol";
import { sdkAssetId } from "../index";
import { releaseTxidOf, type RememberedTaxi, type TaxiActivity } from "./activity";
import { watchReceiverClaims, type ClaimWatch } from "./claims";
import { isFreeHeld } from "./collect";
import { isCanonicalTxid } from "./wire";

export type ReceiverWallet = Pick<IWallet, "getAddress" | "identity" | "getContractManager">;

export const renewalAddresses = async (
    wallet: Pick<IWallet, "getContractManager">,
): Promise<string[]> => {
    const rows = await (await wallet.getContractManager()).getContracts({ type: "executor" });
    return rows
        .filter(
            (row) =>
                row.params.template === "renewal" && row.metadata?.signingDescriptor === undefined,
        )
        .map((row) => row.address);
};

export const heldAsSender = (records: readonly TaxiActivity[]): TaxiActivity[] =>
    records.filter(
        (record) =>
            record.role === "sender" &&
            record.state === "recovered" &&
            record.returnsTo !== "receiver" &&
            !releaseTxidOf(record),
    );

export interface SenderHeldWatch {
    key: string;
    urls: string[];
}

export const senderHeldWatch = (
    records: readonly TaxiActivity[],
    rememberedUrls: Iterable<string>,
): SenderHeldWatch => {
    const remembered = new Set(rememberedUrls);
    const sends = heldAsSender(records)
        .map((record) => [record.taxiUrl, record.transferId])
        .sort();
    const urls = [...new Set(sends.map(([url]) => url!))].filter((url) => !remembered.has(url));
    return { key: JSON.stringify([sends, urls]), urls };
};

const boundedSats = (value: string): boolean => {
    try {
        return /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= 2_100_000_000_000_000n;
    } catch {
        return false;
    }
};

const assetOf = (entry: HeldWire): string | undefined => {
    try {
        return (
            entry.asset &&
            sdkAssetId({
                txid: hex.decode(entry.asset.assetId.txid),
                groupIndex: entry.asset.assetId.groupIndex,
            })
        );
    } catch {
        return undefined;
    }
};

export interface AcceptHeldEntriesArgs {
    network: string;
    url: string;
    entries: readonly HeldWire[];
    readActivity: (network: string) => readonly TaxiActivity[];
    recordRelease: (network: string, url: string, entry: HeldWire, releaseTxid: string) => void;
    update: (url: string, entries: HeldWire[]) => void;
}

export const acceptHeldEntries = ({
    network,
    url,
    entries,
    readActivity,
    recordRelease,
    update,
}: AcceptHeldEntriesArgs): HeldWire[] => {
    const records = readActivity(network);
    // A screen names a fare in units in its record's asset, which a later record would name unchecked.
    const named = (entry: HeldWire) => {
        if ((entry.asset?.fareUnits ?? "0") === "0") return true;
        const record = records.find(
            (candidate) =>
                candidate.role === entry.owner &&
                candidate.taxiUrl === url &&
                candidate.transferId === entry.transferId,
        );
        const id = assetOf(entry);
        return id !== undefined && record?.assetId === id;
    };
    const accepted = entries.filter(
        (entry) =>
            [entry.owedSats, entry.fareSats, entry.neededSats].every(boundedSats) && named(entry),
    );
    for (const entry of accepted)
        if (isCanonicalTxid(entry.releaseTxid))
            recordRelease(network, url, entry, entry.releaseTxid);
    update(url, accepted);
    return accepted;
};

const senderKeyOf = async (wallet: Pick<IWallet, "identity">): Promise<string> =>
    hex.encode(await wallet.identity.xOnlyPublicKey());

export interface WatchReceiverSessionArgs {
    network: string;
    wallet: ReceiverWallet;
    createWatch: (receiverAddresses: readonly string[], senderKey?: string) => ClaimWatch;
    readActivity: (network: string) => readonly TaxiActivity[];
    recordRelease: (network: string, url: string, entry: HeldWire, releaseTxid: string) => void;
    onHeld: (url: string, entries: HeldWire[]) => void;
    onError?: ClaimWatch["onError"];
}

export const watchReceiverSession = (args: WatchReceiverSessionArgs): (() => void) => {
    const report = args.onError ?? console.error;
    let stopped = false;
    let stopWatch = () => {};
    Promise.all([
        Promise.resolve()
            .then(() => args.wallet.getAddress())
            .then(
                (address) => [address],
                (error) => {
                    report(error, "could not watch Taxi claims");
                    return [];
                },
            ),
        renewalAddresses(args.wallet).catch((error) => {
            report(error, "could not watch Taxi claims at Executor renewal contracts");
            return [];
        }),
        senderKeyOf(args.wallet).catch((error) => {
            report(error, "could not watch what Taxis hold for this wallet as a sender");
            return undefined;
        }),
    ])
        .then(([own, renewal, senderKey]) => {
            if (stopped) return;
            const receiverAddresses = [...new Set([...own, ...renewal])];
            if (receiverAddresses.length === 0) return;
            const watch = args.createWatch(receiverAddresses, senderKey);
            stopWatch = watchReceiverClaims({
                ...watch,
                receiverAddresses,
                ...(senderKey ? { senderKey } : {}),
                onHeld: (url, entries) => {
                    if (stopped) return;
                    acceptHeldEntries({
                        network: args.network,
                        url,
                        entries,
                        readActivity: args.readActivity,
                        recordRelease: args.recordRelease,
                        update: args.onHeld,
                    });
                },
            });
        })
        .catch((error) => {
            if (!stopped) report(error, "could not watch Taxi claims");
        });
    return () => {
        stopped = true;
        stopWatch();
    };
};

export interface WatchSenderHeldSessionArgs {
    network: string;
    urls: readonly string[];
    wallet: Pick<IWallet, "identity">;
    createWatch: (url: string, senderKey: string) => ClaimWatch;
    readActivity: (network: string) => readonly TaxiActivity[];
    recordRelease: (network: string, url: string, entry: HeldWire, releaseTxid: string) => void;
    onHeld: (url: string, entries: HeldWire[]) => void;
    onError?: ClaimWatch["onError"];
}

export const watchSenderHeldSession = (args: WatchSenderHeldSessionArgs): (() => void) => {
    const { network, urls } = args;
    if (urls.length === 0) return () => {};
    const report = args.onError ?? console.error;
    let stopped = false;
    const stops: (() => void)[] = [];
    senderKeyOf(args.wallet)
        .then((senderKey) => {
            if (stopped) return;
            for (const url of urls) {
                if (stopped) return;
                const stop = watchReceiverClaims({
                    ...args.createWatch(url, senderKey),
                    // The payee chose this URL. Subscribe only for sender holds without trusting its operator.
                    taxis: [{ network, url, operatorKey: "" }],
                    receiverAddresses: [],
                    senderKey,
                    onHeld: (_, entries) => {
                        if (stopped) return;
                        const sent = new Set(
                            heldAsSender(args.readActivity(network))
                                .filter((record) => record.taxiUrl === url)
                                .map((record) => record.transferId),
                        );
                        acceptHeldEntries({
                            network,
                            url,
                            entries: entries.filter(
                                (entry) => sent.has(entry.transferId) && isFreeHeld(entry),
                            ),
                            readActivity: args.readActivity,
                            recordRelease: args.recordRelease,
                            update: args.onHeld,
                        });
                        const open = [...sent].some((id) => {
                            const entry = entries.find((listed) => listed.transferId === id);
                            return (
                                !entry ||
                                (isFreeHeld(entry) &&
                                    (entry.state === "held" || entry.state === "releasing"))
                            );
                        });
                        if (!open) queueMicrotask(() => stop());
                    },
                });
                stops.push(stop);
            }
        })
        .catch((error) => {
            if (!stopped)
                report(error, "could not watch what Taxis hold for this wallet as a sender");
        });
    return () => {
        stopped = true;
        for (const stop of stops) stop();
        for (const url of urls) args.onHeld(url, []);
    };
};

export interface RememberConfiguredTaxiArgs {
    network: string;
    url?: string;
    signerPubkey: string;
    remembered: readonly RememberedTaxi[];
    info: () => Promise<{ serverKey: string; operatorKey: string }>;
    remember: (taxi: RememberedTaxi) => void;
    onError?: (error: unknown, message: string) => void;
}

export const rememberConfiguredTaxi = (args: RememberConfiguredTaxiArgs): (() => void) => {
    const { network, url, signerPubkey, remembered, info, remember } = args;
    const report = args.onError ?? console.error;
    if (!url || remembered.some((taxi) => taxi.network === network && taxi.url === url))
        return () => {};
    let stopped = false;
    Promise.resolve()
        .then(info)
        .then((found) => {
            if (stopped) return;
            if (found.serverKey !== toXOnlySignerHex(signerPubkey))
                throw new Error("Configured Taxi uses a different Arkade server");
            remember({ network, url, operatorKey: found.operatorKey });
        })
        .catch((error) => {
            if (!stopped) report(error, "could not watch configured Taxi");
        });
    return () => {
        stopped = true;
    };
};
