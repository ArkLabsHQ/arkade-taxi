import { describe, expect, it, vi } from "vitest";
import { ArkAddress, toXOnlySignerHex } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import type { HeldWire } from "@arkade-taxi/protocol";
import { sdkAssetId } from "../../src/index";
import {
    acceptHeldEntries,
    heldAsSender,
    rememberConfiguredTaxi,
    renewalAddresses,
    senderHeldWatch,
    watchReceiverSession,
    watchSenderHeldSession,
    type ClaimClient,
    type ClaimWatch,
    type ReceiverClaim,
    type ReceiverWallet,
    type RememberedTaxi,
    type TaxiActivity,
} from "../../src/wallet/index";

const TAXI = "https://taxi.example";
const PAYEE = "https://payee.example";
const OTHER = "https://other.example";
const OPERATOR = "02".repeat(32);
const SERVER = new Uint8Array(32).fill(0xaa);
const TRUST = { serverKey: SERVER, hrp: "ark", vtxoMinAmount: 0n };
const SENDER_KEY = "07".repeat(32);
const address = (i: number) =>
    new ArkAddress(SERVER, new Uint8Array(32).fill(i), TRUST.hrp).encode();
const OWN = address(1);
const RENEWAL = address(2);
const ROTATED = address(3);
const remembered: RememberedTaxi = { network: "regtest", url: TAXI, operatorKey: OPERATOR };

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => {
    await flush();
    await flush();
};

const held = (transferId: string, over: Partial<HeldWire> = {}): HeldWire => ({
    transferId,
    owner: "sender",
    ownerKey: SENDER_KEY,
    state: "held",
    owedSats: "100",
    fareSats: "0",
    neededSats: "500",
    collectable: true,
    expiresAt: 2_000_000_000,
    updatedAt: 1,
    ...over,
});

const activity = (over: Partial<TaxiActivity> = {}): TaxiActivity => ({
    role: "sender",
    network: "regtest",
    taxiUrl: PAYEE,
    transferId: "t7",
    units: "100",
    state: "recovered",
    createdAt: 1,
    updatedAt: 1,
    ...over,
});

interface Stream {
    url: string;
    addresses: readonly string[];
    senderKeys?: readonly string[];
    snapshot: (claims: ReceiverClaim[], held?: HeldWire[]) => void;
    changed: (held: HeldWire[], claims?: ReceiverClaim[]) => void;
    closed: boolean;
}

const fakeWatch = (urls: string[] = [TAXI], over: Partial<ClaimWatch> = {}) => {
    const streams: Stream[] = [];
    const watch: ClaimWatch = {
        taxis: urls.map((url) => ({
            network: remembered.network,
            url,
            operatorKey: url === TAXI ? OPERATOR : "",
        })),
        receiverAddresses: [],
        trust: TRUST,
        spendConfig: async () => ({}) as never,
        onOffer: () => {},
        onGone: () => {},
        clientFor: (url) => {
            return {
                subscribeClaims: ({
                    receiverAddresses,
                    senderKeys,
                    onSnapshot,
                    onChanged,
                }: Parameters<ClaimClient["subscribeClaims"]>[0]) => {
                    const stream: Stream = {
                        url,
                        addresses: receiverAddresses,
                        senderKeys,
                        snapshot: (claims, entries) =>
                            onSnapshot({ claims, ...(entries ? { held: entries } : {}) }),
                        changed: (entries, claims = []) => onChanged({ claims, held: entries }),
                        closed: false,
                    };
                    streams.push(stream);
                    return () => void (stream.closed = true);
                },
            } as Partial<ClaimClient> as ClaimClient;
        },
        ...over,
    };
    return { watch, streams };
};

const wallet = (over: Partial<Record<keyof ReceiverWallet, unknown>> = {}) =>
    ({
        getAddress: async () => OWN,
        identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
        getContractManager: async () => ({
            getContracts: async () => [
                { type: "executor", params: { template: "renewal" }, address: RENEWAL },
                {
                    type: "executor",
                    params: { template: "renewal" },
                    address: ROTATED,
                    metadata: { signingDescriptor: "rotated" },
                },
                { type: "executor", params: { template: "boarding" }, address: ROTATED },
            ],
        }),
        ...over,
    }) as unknown as ReceiverWallet;

describe("receiver session helpers", () => {
    it("keeps only own-key renewal contracts", async () => {
        const getContracts = vi.fn(async () => [
            { type: "executor", params: { template: "renewal" }, address: OWN },
            {
                type: "executor",
                params: { template: "renewal" },
                address: ROTATED,
                metadata: { signingDescriptor: "rotated" },
            },
            { type: "executor", params: { template: "boarding" }, address: RENEWAL },
        ]);
        const rows = await renewalAddresses({
            getContractManager: async () => ({ getContracts }),
        } as never);
        expect(rows).toEqual([OWN]);
        expect(getContracts).toHaveBeenCalledWith({ type: "executor" });
    });

    it("returns only an unreleased recovered sender Taxi", () => {
        const records = [
            activity(),
            activity({ expectedReleaseTxid: "dd".repeat(32), releaseTxid: "dd".repeat(32) }),
            activity({ transferId: "unsigned", releaseTxid: "dd".repeat(32) }),
            activity({ returnsTo: "receiver" }),
            activity({ state: "recycled" }),
            activity({ transferId: "t8", taxiUrl: OTHER }),
        ];
        expect(heldAsSender(records)).toEqual([records[0], records[2], records[5]]);
    });

    it("keys sender watches by send and excludes remembered Taxis", () => {
        const first = senderHeldWatch(
            [activity(), activity({ transferId: "t8", taxiUrl: TAXI })],
            [TAXI],
        );
        expect(first.urls).toEqual([PAYEE]);
        const replayed = senderHeldWatch([activity()], [TAXI]);
        expect(first.key).not.toEqual(replayed.key);
        expect(senderHeldWatch([activity()], [PAYEE]).urls).toEqual([]);
    });

    it("sanitizes held entries, records canonical releases, and updates the collector", () => {
        const named = "aa".repeat(32);
        const other = "bb".repeat(32);
        const assetId = sdkAssetId({ txid: hex.decode(named), groupIndex: 0 });
        const wire = (txid: string) => ({ txid, groupIndex: 0 });
        const records: TaxiActivity[] = [
            activity({ transferId: "t1", assetId, role: "receiver" }),
            activity({ transferId: "t2", assetId }),
            activity({ transferId: "t3", assetId, role: "receiver" }),
        ];
        const releaseTxid = "ee".repeat(32);
        const entries = [
            held("t1", {
                owner: "receiver",
                asset: { assetId: wire(named), owedUnits: "0", fareUnits: "5" },
                releaseTxid,
            }),
            held("t2", {
                asset: { assetId: wire(other), owedUnits: "0", fareUnits: "5" },
            }),
            held("t3", {
                asset: { assetId: wire(named), owedUnits: "0", fareUnits: "5" },
            }),
            held("t4", { fareSats: "007" }),
            held("t5"),
        ];
        const recordRelease = vi.fn();
        const update = vi.fn();
        const accepted = acceptHeldEntries({
            network: "regtest",
            url: PAYEE,
            entries,
            readActivity: () => records,
            recordRelease,
            update,
        });
        expect(accepted).toEqual([{ ...entries[0], releaseTxid: undefined }, entries[4]]);
        expect(accepted[0]).not.toHaveProperty("releaseTxid");
        expect(update).toHaveBeenCalledWith(PAYEE, accepted);
        expect(recordRelease).toHaveBeenCalledWith("regtest", PAYEE, entries[0], releaseTxid);
    });
});

describe("watchReceiverSession", () => {
    it("watches own and renewal addresses plus the sender key, and sanitizes held updates", async () => {
        const streams = fakeWatch();
        const createWatch = vi.fn((addresses: readonly string[], senderKey?: string) => {
            expect(addresses).toEqual([OWN, RENEWAL]);
            expect(senderKey).toBe(SENDER_KEY);
            return streams.watch;
        });
        const onHeld = vi.fn();
        const recordRelease = vi.fn();
        const releaseTxid = "ee".repeat(32);
        const stop = watchReceiverSession({
            network: "regtest",
            wallet: wallet(),
            createWatch,
            readActivity: () => [],
            recordRelease,
            onHeld,
        });
        await settle();
        expect(createWatch).toHaveBeenCalledOnce();
        expect(streams.streams).toHaveLength(1);
        expect(streams.streams[0]).toMatchObject({
            url: TAXI,
            addresses: [OWN, RENEWAL],
            senderKeys: [SENDER_KEY],
        });

        const valid = held("t1", { releaseTxid });
        const invalid = held("t2", { owedSats: "007" });
        streams.streams[0]!.snapshot([], [valid, invalid]);
        expect(onHeld).toHaveBeenCalledWith(TAXI, [held("t1")]);
        expect(recordRelease).not.toHaveBeenCalled();
        stop();
        expect(streams.streams[0]!.closed).toBe(true);
    });

    it("does not open a stream after disposal while addresses are resolving", async () => {
        let resolveAddress!: (value: string) => void;
        const createWatch = vi.fn(() => fakeWatch().watch);
        const stop = watchReceiverSession({
            network: "regtest",
            wallet: wallet({
                getAddress: () => new Promise<string>((resolve) => (resolveAddress = resolve)),
            }),
            createWatch,
            readActivity: () => [],
            recordRelease: () => {},
            onHeld: () => {},
        });
        await flush();
        stop();
        resolveAddress(OWN);
        await settle();
        expect(createWatch).not.toHaveBeenCalled();
    });

    it("keeps the own address when renewal and sender-key reads fail synchronously", async () => {
        const streams = fakeWatch();
        const onError = vi.fn();
        const createWatch = vi.fn((addresses: readonly string[]) => {
            expect(addresses).toEqual([OWN]);
            return streams.watch;
        });
        const stop = watchReceiverSession({
            network: "regtest",
            wallet: wallet({
                identity: {
                    xOnlyPublicKey: () => {
                        throw new Error("no key");
                    },
                },
                getContractManager: () => {
                    throw new Error("unavailable");
                },
            }),
            createWatch,
            readActivity: () => [],
            recordRelease: () => {},
            onHeld: () => {},
            onError,
        });
        await settle();
        expect(createWatch).toHaveBeenCalledOnce();
        expect(streams.streams).toHaveLength(1);
        expect(onError).toHaveBeenCalledWith(
            expect.any(Error),
            "could not watch Taxi claims at Executor renewal contracts",
        );
        expect(onError).toHaveBeenCalledWith(
            expect.any(Error),
            "could not watch what Taxis hold for this wallet as a sender",
        );
        stop();
    });

    it("keeps the renewal address when getAddress throws synchronously", async () => {
        const streams = fakeWatch();
        const onError = vi.fn();
        const createWatch = vi.fn((addresses: readonly string[]) => {
            expect(addresses).toEqual([RENEWAL]);
            return streams.watch;
        });
        const stop = watchReceiverSession({
            network: "regtest",
            wallet: wallet({
                getAddress: () => {
                    throw new Error("no address");
                },
            }),
            createWatch,
            readActivity: () => [],
            recordRelease: () => {},
            onHeld: () => {},
            onError,
        });
        await settle();
        expect(createWatch).toHaveBeenCalledOnce();
        expect(streams.streams).toHaveLength(1);
        expect(onError).toHaveBeenCalledWith(expect.any(Error), "could not watch Taxi claims");
        stop();
    });
});

describe("watchSenderHeldSession", () => {
    it("watches only free entries for recorded sends and stops when they close", async () => {
        const streams = fakeWatch([PAYEE]);
        const onHeld = vi.fn();
        const recordRelease = vi.fn();
        const records = [activity()];
        const stop = watchSenderHeldSession({
            network: "regtest",
            urls: [PAYEE],
            wallet: wallet(),
            createWatch: (url, senderKey) => {
                expect(url).toBe(PAYEE);
                expect(senderKey).toBe(SENDER_KEY);
                return streams.watch;
            },
            readActivity: () => records,
            recordRelease,
            onHeld,
        });
        await settle();
        expect(streams.streams).toHaveLength(1);
        expect(streams.streams[0]).toMatchObject({
            url: PAYEE,
            addresses: [],
            senderKeys: [SENDER_KEY],
        });

        const free = held("t7");
        const invented = held("t9");
        const foreign = held("t7", { ownerKey: "08".repeat(32), updatedAt: 2 });
        const receiver = held("t7", {
            owner: "receiver",
            ownerKey: undefined,
            receiverAddress: OWN,
            updatedAt: 3,
        });
        const inspected = vi.fn(() => "t7");
        const unsolicited = Object.defineProperty({}, "transferId", {
            get: inspected,
        }) as ReceiverClaim;
        streams.streams[0]!.snapshot([unsolicited], [free, invented, foreign, receiver]);
        expect(onHeld).toHaveBeenLastCalledWith(PAYEE, [free]);
        streams.streams[0]!.changed([free], [unsolicited]);
        expect(inspected).not.toHaveBeenCalled();

        streams.streams[0]!.changed([
            held("t7", { state: "released", releaseTxid: "ab".repeat(32) }),
        ]);
        await settle();
        expect(streams.streams[0]!.closed).toBe(false);
        expect(onHeld).toHaveBeenLastCalledWith(PAYEE, [held("t7", { state: "released" })]);
        const charging = held("t7", { fareSats: "5" });
        expect(recordRelease).not.toHaveBeenCalled();

        streams.streams[0]!.changed([charging]);
        expect(onHeld).toHaveBeenLastCalledWith(PAYEE, []);
        await settle();
        expect(streams.streams[0]!.closed).toBe(true);

        stop();
        expect(onHeld).toHaveBeenLastCalledWith(PAYEE, []);
    });

    it("keeps watching a missing entry until the local sender release is confirmed", async () => {
        const streams = fakeWatch([PAYEE]);
        const onHeld = vi.fn();
        const records = [activity()];
        const stop = watchSenderHeldSession({
            network: "regtest",
            urls: [PAYEE],
            wallet: wallet(),
            createWatch: () => streams.watch,
            readActivity: () => records,
            recordRelease: () => {},
            onHeld,
        });
        await settle();
        const stream = streams.streams[0]!;

        stream.snapshot([], [held("t7")]);
        expect(stream.closed).toBe(false);
        stream.snapshot([], []);
        await settle();
        expect(stream.closed).toBe(false);
        expect(onHeld).toHaveBeenLastCalledWith(PAYEE, []);

        const releaseTxid = "ab".repeat(32);
        records[0] = activity({ expectedReleaseTxid: releaseTxid, releaseTxid });
        stream.snapshot([], []);
        await settle();
        expect(stream.closed).toBe(true);
        stop();
    });

    it("opens one watch per Taxi and clears every URL on disposal", async () => {
        const streams = new Map([PAYEE, OTHER].map((url) => [url, fakeWatch([url])]));
        const onHeld = vi.fn();
        const stop = watchSenderHeldSession({
            network: "regtest",
            urls: [PAYEE, OTHER],
            wallet: wallet(),
            createWatch: (url) => streams.get(url)!.watch,
            readActivity: () => [activity(), activity({ taxiUrl: OTHER })],
            recordRelease: () => {},
            onHeld,
        });
        await settle();
        expect(
            [...streams.values()].flatMap(({ streams: found }) => found.map(({ url }) => url)),
        ).toEqual([PAYEE, OTHER]);
        stop();
        expect(
            [...streams.values()].every(({ streams: found }) =>
                found.every(({ closed }) => closed),
            ),
        ).toBe(true);
        expect(onHeld).toHaveBeenCalledWith(PAYEE, []);
        expect(onHeld).toHaveBeenCalledWith(OTHER, []);
    });

    it("reports a sender-key failure without opening streams", async () => {
        const onError = vi.fn();
        const createWatch = vi.fn(() => fakeWatch().watch);
        watchSenderHeldSession({
            network: "regtest",
            urls: [PAYEE],
            wallet: wallet({
                identity: {
                    xOnlyPublicKey: () => {
                        throw new Error("locked");
                    },
                },
            }),
            createWatch,
            readActivity: () => [activity()],
            recordRelease: () => {},
            onHeld: () => {},
            onError,
        });
        await settle();
        expect(createWatch).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledWith(
            expect.any(Error),
            "could not watch what Taxis hold for this wallet as a sender",
        );
    });
});

describe("rememberConfiguredTaxi", () => {
    const signerPubkey = `02${"11".repeat(32)}`;
    const serverKey = toXOnlySignerHex(signerPubkey);

    it("remembers a configured Taxi whose server key matches", async () => {
        const remember = vi.fn();
        rememberConfiguredTaxi({
            network: "regtest",
            url: TAXI,
            signerPubkey,
            remembered: [],
            info: async () => ({ serverKey, operatorKey: OPERATOR }),
            remember,
        });
        await settle();
        expect(remember).toHaveBeenCalledWith({
            network: "regtest",
            url: TAXI,
            operatorKey: OPERATOR,
        });
    });

    it("refuses a configured Taxi for a different Arkade server", async () => {
        const remember = vi.fn();
        const onError = vi.fn();
        rememberConfiguredTaxi({
            network: "regtest",
            url: TAXI,
            signerPubkey,
            remembered: [],
            info: async () => ({ serverKey: "ff".repeat(32), operatorKey: OPERATOR }),
            remember,
            onError,
        });
        await settle();
        expect(remember).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledWith(
            expect.objectContaining({
                message: "Configured Taxi uses a different Arkade server",
            }),
            "could not watch configured Taxi",
        );
    });

    it("skips an already remembered Taxi and honors disposal", async () => {
        const info = vi.fn(async () => ({ serverKey, operatorKey: OPERATOR }));
        rememberConfiguredTaxi({
            network: "regtest",
            url: TAXI,
            signerPubkey,
            remembered: [remembered],
            info,
            remember: () => {},
        });
        expect(info).not.toHaveBeenCalled();

        let resolveInfo!: (info: { serverKey: string; operatorKey: string }) => void;
        const remember = vi.fn();
        const stop = rememberConfiguredTaxi({
            network: "regtest",
            url: TAXI,
            signerPubkey,
            remembered: [],
            info: () => new Promise((resolve) => (resolveInfo = resolve)),
            remember,
        });
        await flush();
        stop();
        resolveInfo({ serverKey, operatorKey: OPERATOR });
        await settle();
        expect(remember).not.toHaveBeenCalled();
    });
});
