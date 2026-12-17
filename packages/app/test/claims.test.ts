import { describe, expect, it } from "vitest";
import { ArkAddress, asset, SingleKey, Transaction } from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { DustCovenantScript, type ReceiverFare } from "@arkade-taxi/covenant";
import { TERMINAL_STATES, type Advance } from "@arkade-taxi/core";
import { bytesToHex } from "@arkade-taxi/protocol";
import {
    ACTIVE_CLAIM_STATES,
    listHeld,
    listReceiverClaims,
    parseClaimOwners,
    parseReceiverAddresses,
} from "../src/claims";
import { ServiceError } from "../src/errors";
import { buildLockupEnvelope } from "../src/arkade/lockupBuilder";
import { decodeLockupEnvelope, encodeLockupEnvelope } from "../src/arkade/psbt";
import { buildRequest, receiverPays, unroll } from "./arkade/lockupFixtures";
import {
    config,
    heldRecord,
    MemoryAdvances,
    memoryCustody,
    NOW,
    receiverKey,
    senderKey,
    serverKey,
} from "./fixtures";
import { createBoundJointFill } from "./jointFillFixtures";

const cfg = config();
const bob = new ArkAddress(serverKey, receiverKey, "ark");
const alice = new ArkAddress(serverKey, senderKey, "ark");
const assetUnits = 9_007_199_254_740_993n;

function persisted(
    over: Partial<Advance> = {},
    withAsset = false,
    receiverFare?: ReceiverFare,
): Advance {
    const request = buildRequest();
    request.advanceId = over.id ?? "transfer-1";
    if (over.claimMode !== undefined) request.params.claimMode = over.claimMode;
    if (over.recoveryRecipient !== undefined)
        request.params.recoveryRecipient = over.recoveryRecipient;
    if (withAsset) {
        const id = asset.AssetId.create("12".repeat(32), 7);
        request.params.assetId = { txid: Uint8Array.from(id.txid).reverse(), groupIndex: 7 };
        request.senderInputs[0]!.assetPacket = asset.Packet.create([
            asset.AssetGroup.create(id, null, [], [asset.AssetOutput.create(2, assetUnits)], []),
        ]).serialize();
    }
    if (receiverFare) receiverPays(request, receiverFare);
    if (withAsset || receiverFare)
        request.covenantAddress = new DustCovenantScript({
            params: request.params,
            serverKey,
            vtxoMinAmount: cfg.vtxoMinAmount,
        })
            .address("ark", serverKey)
            .encode();
    const unsignedLockupTx = buildLockupEnvelope(request, cfg, unroll);
    const envelope = decodeLockupEnvelope(unsignedLockupTx);
    return {
        id: request.advanceId,
        state: "locked",
        ...request.params,
        ...(withAsset ? { assetUnits } : {}),
        covenantAddress: request.covenantAddress,
        fare: request.fare,
        recoveryLocktime: { kind: "time", value: request.params.locktime },
        operatorInputs: request.funding.inputs.map(({ txid, vout }) => ({ txid, vout })),
        unsignedLockupTx,
        unsignedLockupId: envelope.unsignedTxId,
        outpoint: { txid: "cd".repeat(32), vout: 0 },
        createdAt: NOW,
        updatedAt: NOW,
        expiresAt: NOW + 60,
        ...over,
    };
}

function deps(...rows: Advance[]) {
    const advances = new MemoryAdvances();
    for (const row of rows) advances.insert(row);
    return { advances, config: cfg };
}

describe("parseReceiverAddresses", () => {
    it.each([
        ["empty", []],
        ["malformed bech32m", ["ark1broken"]],
        ["noncanonical uppercase", [bob.encode().toUpperCase()]],
        ["wrong network", [new ArkAddress(serverKey, receiverKey, "tark").encode()]],
        ["wrong server key", [new ArkAddress(senderKey, receiverKey, "ark").encode()]],
    ])("rejects %s with a stable bad-request code", (_name, addresses) => {
        expect(() => parseReceiverAddresses(addresses, cfg)).toThrow(ServiceError);
        expect(() => parseReceiverAddresses(addresses, cfg)).toThrow(
            expect.objectContaining({ code: "invalid_receiver_batch", status: 400 }),
        );
    });

    it("deduplicates canonical addresses and preserves receiver-key correspondence", () => {
        expect(parseReceiverAddresses([bob.encode(), alice.encode(), bob.encode()], cfg)).toEqual({
            addresses: [bob.encode(), alice.encode()],
            receiverKeys: [receiverKey, senderKey],
        });
    });

    it("counts unique addresses for the 64-address limit", async () => {
        const addresses = await Promise.all(
            Array.from({ length: 65 }, async (_, index) => {
                const key = await SingleKey.fromPrivateKey(
                    new Uint8Array(32).fill(index + 1),
                ).xOnlyPublicKey();
                return new ArkAddress(serverKey, key, "ark").encode();
            }),
        );
        expect(
            parseReceiverAddresses([...addresses.slice(0, 64), addresses[0]!], cfg).addresses,
        ).toHaveLength(64);
        expect(() => parseReceiverAddresses(addresses, cfg)).toThrow(
            expect.objectContaining({ code: "invalid_receiver_batch", status: 400 }),
        );
    });
});

describe("parseClaimOwners", () => {
    const query = (...pairs: [string, string][]) => new URLSearchParams(pairs);
    const sender = bytesToHex(senderKey);

    it("reads receivers alone as before, with no held opt-in", () => {
        expect(parseClaimOwners(query(["receiver", bob.encode()]), cfg)).toEqual({
            addresses: [bob.encode()],
            receiverKeys: [receiverKey],
        });
    });

    it("accepts unique senders alone and counts them with receivers toward 64", () => {
        expect(parseClaimOwners(query(["sender", sender], ["sender", sender]), cfg)).toEqual({
            addresses: [],
            receiverKeys: [],
            senderKeys: [senderKey],
        });
        const senders = Array.from({ length: 63 }, (_, i): [string, string] => [
            "sender",
            i.toString(16).padStart(64, "0"),
        ]);
        expect(
            parseClaimOwners(query(...senders, ["receiver", bob.encode()]), cfg).senderKeys,
        ).toHaveLength(63);
        expect(() =>
            parseClaimOwners(
                query(...senders, ["sender", sender], ["receiver", bob.encode()]),
                cfg,
            ),
        ).toThrow(expect.objectContaining({ code: "invalid_receiver_batch", status: 400 }));
    });

    it.each([
        ["uppercase", sender.toUpperCase()],
        ["short", sender.slice(2)],
        ["compressed", `02${sender}`],
    ])("rejects a %s sender key", (_name, value) => {
        expect(() => parseClaimOwners(query(["sender", value]), cfg)).toThrow(
            expect.objectContaining({ code: "invalid_receiver_batch", status: 400 }),
        );
    });
});

describe("listHeld", () => {
    it("lists each owner's rows across both domains, oldest change first", () => {
        const custody = memoryCustody([
            heldRecord({ advanceId: "s", updatedAt: NOW + 2 }),
            heldRecord({ advanceId: "r", owner: "receiver", ownerKey: receiverKey }),
            heldRecord({ advanceId: "other", ownerKey: receiverKey }),
        ]);
        const terms = { state: "held", owedSats: "200", fareSats: "0", neededSats: "130" };
        expect(
            listHeld(
                { config: cfg, custody },
                { receiverKeys: [receiverKey], senderKeys: [senderKey] },
            ),
        ).toEqual([
            {
                transferId: "r",
                owner: "receiver",
                receiverAddress: bob.encode(),
                ...terms,
                collectable: true,
                expiresAt: NOW + 8_640_000,
                updatedAt: NOW,
            },
            {
                transferId: "s",
                owner: "sender",
                ownerKey: bytesToHex(senderKey),
                ...terms,
                collectable: true,
                expiresAt: NOW + 8_640_000,
                updatedAt: NOW + 2,
            },
        ]);
    });

    it.each([
        ["a fare that takes everything", { fare: { currency: "sats", units: 200n } as const }],
        ["an in-flight release", { state: "releasing" } as const],
        ["a payout", { state: "released", releaseTxid: "ab".repeat(32) } as const],
    ])("offers no collect for %s", (_name, over) => {
        const [entry] = listHeld(
            { config: cfg, custody: memoryCustody([heldRecord(over)]) },
            { receiverKeys: [], senderKeys: [senderKey] },
        );
        expect(entry).toMatchObject({ collectable: false });
        expect(entry?.releaseTxid).toBe(heldRecord(over).releaseTxid);
    });

    it("projects the asset owed and its fare in units", () => {
        const [entry] = listHeld(
            {
                config: cfg,
                custody: memoryCustody([
                    heldRecord({
                        owedSats: 0n,
                        assetId: { txid: new Uint8Array(32).fill(7), groupIndex: 1 },
                        assetUnits: 50n,
                        fare: { currency: "asset", units: 5n },
                    }),
                ]),
            },
            { receiverKeys: [], senderKeys: [senderKey] },
        );
        expect(entry).toMatchObject({
            fareSats: "0",
            neededSats: "330",
            collectable: true,
            asset: {
                assetId: { txid: "07".repeat(32), groupIndex: 1 },
                owedUnits: "50",
                fareUnits: "5",
            },
        });
    });
});

describe("listReceiverClaims", () => {
    const receivers = { addresses: [bob.encode()], receiverKeys: [receiverKey] };

    it("returns an empty snapshot when none of the receivers match", () => {
        expect(listReceiverClaims(deps(), receivers, ACTIVE_CLAIM_STATES)).toEqual([]);
        expect(
            listReceiverClaims(
                deps(persisted({ receiverKey: senderKey })),
                receivers,
                ACTIVE_CLAIM_STATES,
            ),
        ).toEqual([]);
    });

    it("filters active states and orders by updatedAt, then transferId", () => {
        const rows = [
            persisted({ id: "c", state: "recovering", updatedAt: NOW + 1 }),
            persisted({ id: "b", state: "locked" }),
            persisted({ id: "a", state: "locking" }),
            persisted({ id: "quoted", state: "quoted" }),
            ...TERMINAL_STATES.map((state) => persisted({ id: state, state })),
        ];
        const claims = listReceiverClaims(deps(...rows), receivers, ACTIVE_CLAIM_STATES);
        expect(
            claims.map(({ transferId, state, claimable }) => ({ transferId, state, claimable })),
        ).toEqual([
            { transferId: "a", state: "locking", claimable: false },
            { transferId: "b", state: "locked", claimable: true },
            { transferId: "c", state: "recovering", claimable: false },
        ]);
        expect(claims[0]).not.toHaveProperty("claim");
        expect(claims[2]).not.toHaveProperty("claim");
    });

    it("projects the exact locked descriptor and canonical receiver address", () => {
        const row = persisted();
        expect(listReceiverClaims(deps(row), receivers, ACTIVE_CLAIM_STATES)).toEqual([
            {
                transferId: "transfer-1",
                receiverAddress: bob.encode(),
                state: "locked",
                claimable: true,
                updatedAt: NOW,
                claim: {
                    params: {
                        receiverKey: bytesToHex(receiverKey),
                        senderKey: bytesToHex(senderKey),
                        operatorKey: bytesToHex(cfg.operatorKey),
                        operatorSignerKey: bytesToHex(cfg.operatorSignerKey),
                        dust: "330",
                        topup: "330",
                        locktime: row.locktime.toString(),
                        exitDelay: { value: "5", type: "blocks" },
                        claimMode: "recycle",
                    },
                    covenantAddress: row.covenantAddress,
                    outpoint: { txid: "cd".repeat(32), vout: 0 },
                    fare: { currency: "sats", units: "330" },
                    batchExpiry: { kind: "time", value: row.locktime.toString() },
                    recoveryLocktime: { kind: "time", value: row.locktime.toString() },
                },
            },
        ]);
    });

    it("projects first-class asset units without losing integer precision", () => {
        const [claim] = listReceiverClaims(
            deps(persisted({}, true)),
            receivers,
            ACTIVE_CLAIM_STATES,
        );
        expect(claim?.claim?.assetUnits).toBe("9007199254740993");
        expect(claim?.claim?.params.assetId).toEqual({ txid: "12".repeat(32), groupIndex: 7 });
    });

    it("projects receiver-owned recovery and claim mode as verified descriptor terms", () => {
        const [claim] = listReceiverClaims(
            deps(persisted({ recoveryRecipient: "receiver", claimMode: "recycle" }, true)),
            receivers,
            ACTIVE_CLAIM_STATES,
        );
        expect(claim?.claim?.params).toMatchObject({
            recoveryRecipient: "receiver",
            claimMode: "recycle",
        });
    });

    it.each(TERMINAL_STATES)("projects %s only when requested, without a descriptor", (state) => {
        const row = persisted({
            state,
            spentTxid: "ef".repeat(32),
            failureCode: "recovery_failed",
            failureDetail: "private operational detail",
            unsignedLockupTx: "unreadable terminal graph",
        });
        expect(listReceiverClaims(deps(row), receivers, ACTIVE_CLAIM_STATES)).toEqual([]);
        expect(listReceiverClaims(deps(row), receivers, [state])).toEqual([
            {
                transferId: row.id,
                receiverAddress: bob.encode(),
                state,
                claimable: false,
                updatedAt: NOW,
                spentTxid: "ef".repeat(32),
                failureCode: "recovery_failed",
            },
        ]);
    });

    it.each(["locking", "recovering"] as const)(
        "omits terminal details and does not require a graph for %s summaries",
        (state) => {
            const [claim] = listReceiverClaims(
                deps(persisted({ state, unsignedLockupTx: "pending", failureCode: "retrying" })),
                receivers,
                ACTIVE_CLAIM_STATES,
            );
            expect(claim).toEqual({
                transferId: "transfer-1",
                receiverAddress: bob.encode(),
                state,
                claimable: false,
                updatedAt: NOW,
            });
        },
    );

    it.each([
        ["missing outpoint", { outpoint: undefined }],
        ["wrong covenant output", { outpoint: { txid: "cd".repeat(32), vout: 1 } }],
        ["missing recovery locktime", { recoveryLocktime: undefined }],
        ["wrong recovery value", { recoveryLocktime: { kind: "height", value: 899855n } }],
        ["wrong recovery kind", { recoveryLocktime: { kind: "time", value: 899856n } }],
        ["wrong covenant params", { topup: 231n }],
        ["malformed graph", { unsignedLockupTx: "broken" }],
        ["asset units on bitcoin", { assetUnits: 1n }],
    ] satisfies [string, Partial<Advance>][])("fails the entire snapshot for %s", (_name, over) => {
        const source = deps(persisted({ id: "a" }), persisted({ id: "b", ...over }));
        expect(() => listReceiverClaims(source, receivers, ACTIVE_CLAIM_STATES)).toThrow();
    });

    it("serves a renewed covenant at its successor, away from the lockup output", () => {
        const successor = { txid: "ef".repeat(32), vout: 1 };
        const [claim] = listReceiverClaims(
            deps(persisted({ outpoint: successor, renewals: 1 })),
            receivers,
            ACTIVE_CLAIM_STATES,
        );
        expect(claim?.claim?.outpoint).toEqual(successor);
    });

    it.each([undefined, 1n, 9_007_199_254_740_992n])(
        "rejects asset quantity %s when it disagrees with the validated graph",
        (units) => {
            expect(() =>
                listReceiverClaims(
                    deps(persisted({ assetUnits: units }, true)),
                    receivers,
                    ACTIVE_CLAIM_STATES,
                ),
            ).toThrow();
        },
    );

    it("validates the complete persisted graph before returning its descriptor", () => {
        const row = persisted({}, true);
        const envelope = decodeLockupEnvelope(row.unsignedLockupTx);
        envelope.assetUnits = "1";
        row.assetUnits = 1n;
        row.unsignedLockupTx = encodeLockupEnvelope(envelope);
        expect(() => listReceiverClaims(deps(row), receivers, ACTIVE_CLAIM_STATES)).toThrow();
    });

    describe("receiver-paid claim descriptor", () => {
        const receiverPaidAdvance = persisted({ recoveryRecipient: "receiver" }, true, {
            currency: "asset",
            units: 9n,
        });
        const senderPaidAdvance = persisted({}, true);

        it("publishes unclaimedMode on a receiver-paid claim descriptor and omits it otherwise", () => {
            const [receiverPaid] = listReceiverClaims(
                deps(receiverPaidAdvance),
                receivers,
                ACTIVE_CLAIM_STATES,
            );
            const [senderPaid] = listReceiverClaims(
                deps(senderPaidAdvance),
                receivers,
                ACTIVE_CLAIM_STATES,
            );
            expect(receiverPaid?.claim?.unclaimedMode).toBe("reclaim");
            expect(senderPaid?.claim && "unclaimedMode" in senderPaid.claim).toBe(false);
        });

        it("publishes the receiver fare in the claim descriptor params", () => {
            const [claim] = listReceiverClaims(
                deps(receiverPaidAdvance),
                receivers,
                ACTIVE_CLAIM_STATES,
            );
            expect(claim?.claim?.params.receiverFare).toEqual({ currency: "asset", units: "9" });
        });

        const settle = (bound: Awaited<ReturnType<typeof createBoundJointFill>>) => {
            bound.db
                .prepare("UPDATE fills SET state = 'submitting', submit_invoked = 1 WHERE id = ?")
                .run(bound.fill.id);
            const txid = Transaction.fromPSBT(
                base64.decode(bound.fill.graph.arkTx),
            ).id.toLowerCase();
            expect(
                bound.fills.reconcileSettled(
                    bound.fills.get(bound.fill.id)!,
                    txid,
                    { txid, vout: 0 },
                    NOW + 1,
                ),
            ).toBe(true);
        };

        it("binds a non-zero receiver fare through the real quote path, and publishes it on the claim", async () => {
            const bound = await createBoundJointFill({
                receiverFare: { currency: "sats", units: 4n },
            });
            try {
                settle(bound);

                const locked = bound.advances.get(bound.advance.id)!;
                expect(locked.state).toBe("locked");
                expect(locked.receiverFare).toEqual({ currency: "sats", units: 4n });

                const [claim] = listReceiverClaims(
                    { config: bound.config, advances: bound.advances },
                    { addresses: [bob.encode()], receiverKeys: [receiverKey] },
                    ACTIVE_CLAIM_STATES,
                );
                expect(claim?.claim?.params.receiverFare).toEqual({ currency: "sats", units: "4" });
                expect(claim?.claim?.unclaimedMode).toBe("reclaim");
            } finally {
                bound.close();
            }
        });

        it("reports a v2 claim's batch expiry as the deadline it counts down to, not zero", async () => {
            const bound = await createBoundJointFill();
            try {
                settle(bound);
                const [claim] = listReceiverClaims(
                    { config: bound.config, advances: bound.advances },
                    { addresses: [bob.encode()], receiverKeys: [receiverKey] },
                    ACTIVE_CLAIM_STATES,
                );
                expect(claim?.claim?.batchExpiry).toEqual(claim?.claim?.recoveryLocktime);
            } finally {
                bound.close();
            }
        });

        it("serves a renewed joint covenant at its successor", async () => {
            const bound = await createBoundJointFill();
            try {
                settle(bound);
                const successor = { txid: "ef".repeat(32), vout: 1 };
                expect(
                    bound.advances.recordCovenantRenewed(bound.advance.id, successor, NOW + 2),
                ).toBe(true);
                const [claim] = listReceiverClaims(
                    { config: bound.config, advances: bound.advances },
                    { addresses: [bob.encode()], receiverKeys: [receiverKey] },
                    ACTIVE_CLAIM_STATES,
                );
                expect(claim?.claim?.outpoint).toEqual(successor);
            } finally {
                bound.close();
            }
        });
    });
});
