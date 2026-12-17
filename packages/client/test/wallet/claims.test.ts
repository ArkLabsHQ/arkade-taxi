import { describe, expect, it } from "vitest";
import { ArkAddress } from "@arkade-os/sdk";
import type { HeldWire } from "@arkade-taxi/protocol";
import {
    watchReceiverClaims,
    type ClaimClient,
    type ClaimWatch,
    type ReceiverClaim,
    type RememberedTaxi,
    type VerifiedClaim,
} from "../../src/wallet/index";

const TAXI = "https://taxi.example";
const OTHER = "https://other.example";
const OPERATOR = "02".repeat(32);
const remembered: RememberedTaxi = { network: "regtest", url: TAXI, operatorKey: OPERATOR };
const SERVER = new Uint8Array(32).fill(0xaa);
const address = (i: number, server = SERVER, hrp = "ark") =>
    new ArkAddress(server, new Uint8Array(32).fill(i), hrp).encode();
const addresses = Array.from({ length: 65 }, (_, i) => address(i));
const claim = (transferId: string, receiverAddress: string, claimable = true) =>
    ({
        transferId,
        receiverAddress,
        state: "locked",
        claimable,
        updatedAt: 1,
        claim: { params: { operatorKey: OPERATOR } },
    }) as unknown as ReceiverClaim;
const offer = (transferId: string, receiverAddress: string) =>
    ({ taxi: remembered, claim: claim(transferId, receiverAddress) }) as VerifiedClaim;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Each stream's snapshot is pushed by hand; each verification waits for `verify(id)`. */
const setup = (over: Partial<ClaimWatch> = {}) => {
    const feeds: {
        url: string;
        addresses: readonly string[];
        senderKeys?: readonly string[];
        snapshot: (...claims: ReceiverClaim[]) => void;
        held: (held: HeldWire[], snapshot?: boolean) => void;
        closed: boolean;
    }[] = [];
    const verifications = new Map<string, () => void>();
    const offers: string[] = [];
    const gone: string[] = [];
    const errors: unknown[] = [];
    const stop = watchReceiverClaims({
        taxis: [remembered],
        receiverAddresses: addresses,
        clientFor: (url) =>
            ({
                subscribeClaims: ({ receiverAddresses, senderKeys, onSnapshot, onChanged }) => {
                    const feed = {
                        url,
                        addresses: receiverAddresses,
                        senderKeys,
                        snapshot: (...claims: ReceiverClaim[]) => onSnapshot({ claims }),
                        held: (held: HeldWire[], snapshot = true) =>
                            (snapshot ? onSnapshot : onChanged)({ claims: [], held }),
                        closed: false,
                    };
                    feeds.push(feed);
                    return () => void (feed.closed = true);
                },
                verifyIncomingClaim: ({ transferId }) =>
                    new Promise((resolve) =>
                        verifications.set(transferId, () => resolve({} as never)),
                    ),
            }) as Partial<ClaimClient> as ClaimClient,
        trust: { serverKey: SERVER, hrp: "ark", vtxoMinAmount: 0n },
        spendConfig: async () => ({}) as never,
        onOffer: ({ claim }) => offers.push(claim.transferId),
        onGone: (key) => gone.push(key),
        onError: (error) => errors.push(error),
        ...over,
    });
    const verify = async (id: string) => {
        await flush();
        verifications.get(id)!();
        await flush();
    };
    return { feeds, verify, offers, gone, errors, stop };
};

describe("watchReceiverClaims", () => {
    it("watches every address on each Taxi URL in streams of at most 64", () => {
        const { feeds, errors, stop } = setup({
            taxis: [
                remembered,
                { ...remembered, operatorKey: "03".repeat(32) },
                { ...remembered, url: OTHER },
            ],
            receiverAddresses: [...addresses, addresses[0]],
        });
        expect(feeds.map(({ url, addresses }) => [url, addresses.length])).toEqual([
            [TAXI, 64],
            [TAXI, 1],
            [OTHER, 64],
            [OTHER, 1],
        ]);
        expect(feeds.slice(0, 2).flatMap((feed) => feed.addresses)).toEqual(addresses);
        stop();
        expect(feeds.every((feed) => feed.closed)).toBe(true);
        expect(setup({ receiverAddresses: [] }).feeds).toEqual([]);
        expect(errors).toEqual([]);
    });

    it("adds the sender to every stream and reports what each Taxi holds, in full", () => {
        const sender = "0c".repeat(32);
        const reports: string[][] = [];
        const { feeds } = setup({
            senderKey: sender,
            onHeld: (url, held) =>
                reports.push(held.map((entry) => `${url} ${entry.transferId} ${entry.state}`)),
        });
        expect(feeds.map((feed) => [feed.addresses.length, feed.senderKeys])).toEqual([
            [63, [sender]],
            [2, [sender]],
        ]);
        const entry = (over: Partial<HeldWire>): HeldWire => ({
            transferId: "mine",
            owner: "sender",
            ownerKey: sender,
            state: "held",
            owedSats: "200",
            fareSats: "0",
            neededSats: "130",
            collectable: true,
            expiresAt: 2,
            updatedAt: 1,
            ...over,
        });
        feeds[0].held([
            entry({}),
            entry({ transferId: "theirs", ownerKey: "0d".repeat(32) }),
            entry({
                transferId: "bob",
                owner: "receiver",
                ownerKey: undefined,
                receiverAddress: addresses[0],
            }),
        ]);
        feeds[1].held([entry({})]);
        feeds[1].held([entry({ state: "released", updatedAt: 2 })], false);
        feeds[0].held([entry({})]);
        expect(reports.at(-1)).toEqual([`${TAXI} mine released`]);
        expect(reports[0]).toEqual([`${TAXI} mine held`, `${TAXI} bob held`]);
    });

    it("opens one stream for a sender with no addresses", () => {
        const sender = "0c".repeat(32);
        const { feeds } = setup({ senderKey: sender, receiverAddresses: [] });
        expect(feeds.map((feed) => [feed.addresses, feed.senderKeys])).toEqual([[[], [sender]]]);
    });

    it("reports and skips each address the Taxi would refuse, so the rest still stream", () => {
        const refused = [
            "ark1notanaddress",
            addresses[1].toUpperCase(),
            address(2, SERVER, "tark"),
            address(3, new Uint8Array(32).fill(0xbb)),
        ];
        const { feeds, errors } = setup({ receiverAddresses: [...refused, addresses[0]] });
        expect(feeds.map((feed) => feed.addresses)).toEqual([[addresses[0]]]);
        expect(errors).toEqual(refused);
    });

    it("offers a claim to any watched address and sweeps only the snapshot's own stream", async () => {
        const { feeds, verify, offers, gone, errors } = setup({
            initialOffers: [
                offer("tr_first", addresses[0]),
                offer("tr_last", addresses[64]),
                offer("tr_stranger", "ark1stranger"),
            ],
        });
        feeds[0].snapshot(
            claim("tr_new", addresses[63]),
            claim("tr_foreign", "ark1stranger"),
            claim("tr_stranger", "ark1stranger", false),
        );
        await verify("tr_new");
        expect(gone).toEqual([`${TAXI} tr_first`]);
        expect(offers).toEqual(["tr_new"]);
        feeds[1].snapshot(claim("tr_last", addresses[64]));
        await flush();
        expect(offers).toEqual(["tr_new", "tr_last"]);
        expect(errors).toEqual([]);
    });

    it("withdraws a claim under verification only when its own stream's snapshot omits it", async () => {
        const { feeds, verify, offers, errors } = setup();
        feeds[0].snapshot(claim("tr_first", addresses[0]));
        feeds[1].snapshot(claim("tr_last", addresses[64]));
        await flush();
        feeds[0].snapshot();
        await verify("tr_first");
        await verify("tr_last");
        expect(offers).toEqual(["tr_last"]);
        expect(errors).toEqual([]);
    });
});
