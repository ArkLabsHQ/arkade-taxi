import { beforeEach, describe, expect, it } from "vitest";
import { ArkAddress, SingleKey, Transaction, asset } from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { bytesToHex } from "@arkade-taxi/protocol";
import type { ServiceError } from "../src/errors";
import { getTransfer, submitLockup, type QuoteDeps } from "../src/quotes";
import {
    createSponsoredQuote,
    FakeSponsoredLockupBuilder,
    type SponsoredQuoteDeps,
} from "../src/sponsoredQuotes";
import { listReceiverClaims } from "../src/claims";
import { validatePersistedLockupGraph } from "../src/arkade/submit";
import { buildSponsoredEnvelope } from "../src/arkade/sponsoredBuilder";
import { decodeLockupEnvelope, encodeLockupEnvelope } from "../src/arkade/psbt";
import {
    config,
    DUST,
    fundingCoin,
    MemoryAdvances,
    NOW,
    policy as basePolicy,
    receiverKey,
    registerSenderCoin,
    senderKey,
    serverKey,
    quoteInfrastructure,
    serverUnroll,
} from "./fixtures";
import { senderTree } from "./arkade/lockupFixtures";
import type { Policy } from "@arkade-taxi/core";

const USDT_DISPLAY = "1234".repeat(16);
const USDT_INTERNAL = Buffer.from(USDT_DISPLAY, "hex").reverse().toString("hex");
const USDT = { txid: USDT_INTERNAL, groupIndex: 0 };
const receiverAddress = new ArkAddress(serverKey, receiverKey, "ark").encode();

let advances: MemoryAdvances;
let sponsoredBuilder: FakeSponsoredLockupBuilder;
let ids: number;

const usdtPolicy = (): Policy =>
    basePolicy({
        assetRules: [
            {
                assetId: {
                    txid: Uint8Array.from(Buffer.from(USDT_DISPLAY, "hex")).reverse(),
                    groupIndex: 0,
                },
                enabled: true,
                claim: "either",
                maxTopupSats: null,
                fares: [
                    {
                        id: "usdt-fare",
                        currency: { kind: "sameAsset" },
                        pricing: { kind: "flat", units: 1_000_000n },
                    },
                ],
            },
        ],
    });

const satsFarePolicy = (units: bigint): Policy =>
    basePolicy({
        assetRules: [
            {
                assetId: {
                    txid: Uint8Array.from(Buffer.from(USDT_DISPLAY, "hex")).reverse(),
                    groupIndex: 0,
                },
                enabled: true,
                claim: "either",
                maxTopupSats: null,
                fares: [
                    {
                        id: "sats-fare",
                        currency: { kind: "sats" },
                        pricing: { kind: "flat", units },
                    },
                ],
            },
        ],
    });

const bitcoinSatsFarePolicy = (units: bigint): Policy =>
    basePolicy({
        assetRules: [
            {
                assetId: null,
                enabled: true,
                claim: "either",
                maxTopupSats: null,
                fares: [
                    {
                        id: "sats-fare",
                        currency: { kind: "sats" },
                        pricing: { kind: "flat", units },
                    },
                ],
            },
        ],
    });

const deps = (
    over: { policy?: Policy } = {},
): SponsoredQuoteDeps & Pick<QuoteDeps, "lockupSubmitter"> => ({
    ...quoteInfrastructure(advances, () => over.policy ?? usdtPolicy()),
    advances,
    config: config(),
    now: () => NOW,
    randomId: () => `adv-${++ids}`,
    inventory: {
        getSpendableVtxos: async () => [
            fundingCoin(),
            fundingCoin({ vout: 1, expiresAtHeight: 900001 }),
        ],
        getLockedVtxoOutpoints: async () => [],
    },
    sponsoredBuilder,
    lockupSubmitter: sponsoredBuilder,
});

const sponsoredBody = (over: Record<string, unknown> = {}) => {
    const senderSats = (over.senderSats as string | undefined) ?? "1000";
    const expiry = (over.senderExpiry as
        { kind: "height" | "time"; value: string } | undefined) ?? {
        kind: "height" as const,
        value: "910000",
    };
    const txid = "ab".repeat(32);
    const vout = expiry.kind === "time" ? 3 : 2;
    registerSenderCoin(
        txid,
        vout,
        fundingCoin({
            txid,
            vout,
            value: Number(senderSats),
            script: bytesToHex(senderTree.pkScript),
            expiresAtHeight: expiry.kind === "height" ? Number(expiry.value) : undefined,
            ...(expiry.kind === "time" ? { expiresAt: new Date(Number(expiry.value) * 1000) } : {}),
            assets: [
                {
                    assetId: asset.AssetId.create(USDT_DISPLAY, 0).toString(),
                    amount: 201_000_000n,
                },
            ],
        }),
    );
    return {
        receiverAddress,
        senderKey: bytesToHex(senderKey),
        senderSats,
        senderInputs: [
            {
                txid,
                vout,
                value: senderSats,
                tapTree: bytesToHex(senderTree.encode()),
                spendLeaf: bytesToHex(senderTree.scripts[0]),
                expiry,
                assetPacket: asset.Packet.create([
                    asset.AssetGroup.create(
                        asset.AssetId.create(USDT_DISPLAY, 0),
                        null,
                        [],
                        [asset.AssetOutput.create(vout, 201_000_000n)],
                        [],
                    ),
                ]).toString(),
            },
        ],
        assetId: USDT,
        assetUnits: "200000000",
        fareId: "usdt-fare",
        ...over,
    };
};

/** No asset anywhere: the bitcoin rule, where `topup` is derived from the sender's
 * own sats rather than fronting the whole carrier. */
const bitcoinBody = (senderSats: string) => {
    const txid = "cd".repeat(32);
    const vout = 3;
    registerSenderCoin(
        txid,
        vout,
        fundingCoin({
            txid,
            vout,
            value: Number(senderSats),
            script: bytesToHex(senderTree.pkScript),
            expiresAtHeight: 910000,
        }),
    );
    return {
        receiverAddress,
        senderKey: bytesToHex(senderKey),
        senderSats,
        senderInputs: [
            {
                txid,
                vout,
                value: senderSats,
                tapTree: bytesToHex(senderTree.encode()),
                spendLeaf: bytesToHex(senderTree.scripts[0]),
                expiry: { kind: "height", value: "910000" },
            },
        ],
        fareId: "sats-fare",
    };
};

const caught = async (fn: () => Promise<unknown>): Promise<ServiceError> => {
    try {
        await fn();
    } catch (e) {
        return e as ServiceError;
    }
    throw new Error("expected a rejection");
};

beforeEach(() => {
    advances = new MemoryAdvances();
    sponsoredBuilder = new FakeSponsoredLockupBuilder(config(), serverUnroll);
    ids = 0;
});

describe("createSponsoredQuote", () => {
    it.each(["acquired", "released"])(
        "rebuilds when an unrelated intent lock is %s",
        async (change) => {
            const d = deps();
            let reads = 0;
            d.inventory.getLockedVtxoOutpoints = async () =>
                (++reads === 1) === (change === "released")
                    ? [{ txid: "cc".repeat(32), vout: 7 }]
                    : [];
            const quote = await createSponsoredQuote(d, sponsoredBody());
            expect(reads).toBe(4);
            expect(advances.rows.size).toBe(1);
            expect(advances.get(quote.transferId)?.state).toBe("quoted");
            expect(sponsoredBuilder.built).toHaveLength(2);
        },
    );

    it("admits a sender coin two hours from expiry, and refuses one under the floor", async () => {
        const far = (seconds: number) => ({
            expiresAtHeight: undefined,
            expiresAt: new Date((NOW + seconds) * 1000),
        });
        const timed = (): ReturnType<typeof deps> => ({
            ...deps(),
            config: config({ renewalCriticalSeconds: 300n }),
            inventory: {
                getSpendableVtxos: async () => [
                    fundingCoin(far(10_000_000)),
                    fundingCoin({ vout: 1, ...far(10_000_001) }),
                ],
                getLockedVtxoOutpoints: async () => [],
            },
        });
        const at = (seconds: number) =>
            sponsoredBody({ senderExpiry: { kind: "time", value: String(NOW + seconds) } });

        expect((await createSponsoredQuote(timed(), at(7200))).transferId).toBe("adv-1");
        await expect(createSponsoredQuote(timed(), at(899))).rejects.toMatchObject({
            code: "invalid_request",
            message: expect.stringMatching(/input 0 expires within the 1200-second headroom/),
        });
    });

    it("quotes a 200 USDT direct payment with a 1 USDT fare", async () => {
        const quote = await createSponsoredQuote(deps(), sponsoredBody());
        expect(quote.transferId).toBe("adv-1");
        expect(quote.receiverAddress).toBe(receiverAddress);
        expect(quote.params).toMatchObject({
            dust: DUST.toString(),
            // Asset transfers front the whole dust unit: the sender's 1000 sats
            // are change, not a contribution toward it.
            contribution: DUST.toString(),
        });
        expect(quote.fare).toMatchObject({ currency: "asset", units: "1000000" });
        expect(quote.commitment).toMatchObject({
            paymentOutputIndex: 0,
            senderInputIndexes: [0],
            operatorInputIndexes: [1],
        });
        const envelope = decodeLockupEnvelope(quote.unsignedSponsoredTx);
        expect(envelope.unsignedTxId).toBe(quote.commitment.unsignedTxId);
        const stored = advances.get("adv-1");
        expect(stored).toMatchObject({ kind: "sponsored", state: "quoted", locktime: 0n });
        expect(stored?.covenantAddress).toBe(receiverAddress);
    });

    it("quotes an asset that only the any-asset rule serves", async () => {
        const any = basePolicy({ assetRules: [{ ...usdtPolicy().assetRules[0]!, assetId: "*" }] });
        const quote = await createSponsoredQuote(deps({ policy: any }), sponsoredBody());
        expect(quote.fare).toMatchObject({ currency: "asset", units: "1000000" });
    });

    it("bills a sats fare to the sender and sponsors only the carrier", async () => {
        const quote = await createSponsoredQuote(
            deps({ policy: satsFarePolicy(10n) }),
            sponsoredBody({ fareId: "sats-fare" }),
        );
        expect(quote.fare).toEqual({ currency: "sats", units: "10" });
        const envelope = decodeLockupEnvelope(quote.unsignedSponsoredTx);
        expect(envelope.satsFarePayer).toBe("sender");
        const tx = Transaction.fromPSBT(base64.decode(envelope.arkTx));
        expect([0, 1, 2, 3].map((i) => tx.getOutput(i).amount)).toEqual([DUST, 10n, 990n, 19_670n]);
        expect(advances.get("adv-1")?.fare).toEqual({ currency: "sats", units: 10n });
    });

    // A sponsored bitcoin fill has no covenant, so the sender's change can pay a fare.
    it("charges a sats fare on a bitcoin fill that has change to pay it from", async () => {
        const quote = await createSponsoredQuote(deps({ policy: bitcoinSatsFarePolicy(10n) }), {
            ...bitcoinBody("1000"),
            paymentSats: "100",
        });
        expect(quote.fare).toEqual({ currency: "sats", units: "10" });
        expect(quote.params.contribution).toBe("330");
        const envelope = decodeLockupEnvelope(quote.unsignedSponsoredTx);
        expect(envelope.satsFarePayer).toBe("sender");
        const tx = Transaction.fromPSBT(base64.decode(envelope.arkTx));
        expect([0, 1, 2, 3].map((i) => tx.getOutput(i).amount)).toEqual([430n, 10n, 890n, 19_670n]);
        expect(advances.get(quote.transferId)?.fare).toEqual({ currency: "sats", units: 10n });
    });

    it("refuses a sats fare on a sub-dust bitcoin fill, which has no change", async () => {
        const d = deps({ policy: bitcoinSatsFarePolicy(10n) });
        const bad = await caught(() => createSponsoredQuote(d, bitcoinBody("100")));
        expect(bad.code).toBe("fare_unavailable");
        expect(bad.status).toBe(409);
        expect(advances.rows.size).toBe(0);
    });

    it("sponsors a whole-dust carrier beside an exact paymentSats", async () => {
        const d = deps({ policy: bitcoinSatsFarePolicy(0n) });
        const quote = await createSponsoredQuote(d, {
            ...bitcoinBody("1000"),
            paymentSats: "100",
        });
        expect(quote.params).toMatchObject({ contribution: "330", paymentSats: "100" });
        expect(advances.get(quote.transferId)?.paymentSats).toBe(100n);
        const envelope = decodeLockupEnvelope(quote.unsignedSponsoredTx);
        const tx = Transaction.fromPSBT(base64.decode(envelope.arkTx));
        expect([0, 1, 2].map((i) => tx.getOutput(i).amount)).toEqual([430n, 900n, 19_670n]);
    });

    it("refuses a bitcoin fill whose coin already holds a whole dust unit", async () => {
        const d = deps({ policy: bitcoinSatsFarePolicy(0n) });
        const bad = await caught(() => createSponsoredQuote(d, bitcoinBody("1000")));
        expect(bad.code).toBe("invalid_request");
    });

    it.each(["330", "9"])("refuses the unsendable paymentSats %s", async (paymentSats) => {
        const d = deps({ policy: bitcoinSatsFarePolicy(0n) });
        const bad = await caught(() =>
            createSponsoredQuote(d, { ...bitcoinBody("1000"), paymentSats }),
        );
        expect(bad.code).toBe("invalid_request");
        expect(bad.status).toBe(400);
        expect(advances.rows.size).toBe(0);
    });

    it("refuses paymentSats on an asset fill", async () => {
        const bad = await caught(() =>
            createSponsoredQuote(deps(), sponsoredBody({ paymentSats: "100" })),
        );
        expect(bad.code).toBe("invalid_request");
        expect(bad.status).toBe(400);
    });

    it("refuses a sats fare the sender's change cannot cover, before reserving", async () => {
        const d = deps({ policy: satsFarePolicy(10n) });
        const bad = await caught(() =>
            createSponsoredQuote(d, sponsoredBody({ fareId: "sats-fare", senderSats: "5" })),
        );
        expect(bad.code).toBe("fare_unavailable");
        expect(bad.status).toBe(409);
        expect(advances.rows.size).toBe(0);
    });

    it("reserves the sponsorship alone when the sender pays the sats fare", async () => {
        const d = deps({ policy: satsFarePolicy(10n) });
        d.inventory.getSpendableVtxos = async () => [
            fundingCoin({ value: Number(DUST) }),
            fundingCoin({ vout: 1, value: 10, expiresAtHeight: 900001 }),
            fundingCoin({ vout: 2, value: 10000, expiresAtHeight: 900002 }),
        ];
        const quote = await createSponsoredQuote(d, sponsoredBody({ fareId: "sats-fare" }));
        expect(advances.get(quote.transferId)?.operatorInputs).toEqual([
            { txid: "bb".repeat(32), vout: 0 },
        ]);
    });

    it.each(["kept", "stripped"])(
        "rebuilds a sender-paid sponsored graph from the %s envelope",
        async (discriminator) => {
            const d = deps({ policy: satsFarePolicy(10n) });
            const quote = await createSponsoredQuote(d, sponsoredBody({ fareId: "sats-fare" }));
            const stored = advances.get(quote.transferId)!;
            if (discriminator === "stripped") {
                const wire = decodeLockupEnvelope(stored.unsignedLockupTx);
                delete wire.satsFarePayer;
                stored.unsignedLockupTx = encodeLockupEnvelope(wire);
            }
            const rebuild = () => validatePersistedLockupGraph(stored, config());
            if (discriminator === "stripped")
                expect(rebuild).toThrow("a positive sats fare requires a sender sats fare payer");
            else expect(rebuild).not.toThrow();
        },
    );

    it("rebuilds a sponsored graph carrying the sender's extra packet, and only that packet", async () => {
        const quote = await createSponsoredQuote(
            deps(),
            sponsoredBody({ extraPacket: { type: 5, payload: "abcd" } }),
        );
        const stored = advances.get(quote.transferId)!;
        expect(stored.extraPacket).toEqual({ type: 5, payload: Uint8Array.from([0xab, 0xcd]) });
        expect(() => validatePersistedLockupGraph(stored, config())).not.toThrow();
        const swapped = { ...stored, extraPacket: { type: 5, payload: Uint8Array.from([0xab]) } };
        expect(() => validatePersistedLockupGraph(swapped, config())).toThrow(/persisted/);
    });

    it("rejects a positive sats fare graph whose sender payer is missing", async () => {
        const d = deps({ policy: satsFarePolicy(10n) });
        const quote = await createSponsoredQuote(d, sponsoredBody({ fareId: "sats-fare" }));
        const built = sponsoredBuilder.built.find((r) => r.advanceId === quote.transferId)!;
        delete built.satsFarePayer;
        expect(() => buildSponsoredEnvelope(built, config(), serverUnroll)).toThrow(
            "a positive sats fare requires a sender sats fare payer",
        );
        const stored = advances.get(quote.transferId)!;
        expect(() => validatePersistedLockupGraph(stored, config())).not.toThrow();
        const wire = decodeLockupEnvelope(stored.unsignedLockupTx);
        delete wire.satsFarePayer;
        const invalid = { ...stored, unsignedLockupTx: encodeLockupEnvelope(wire) };
        expect(() => validatePersistedLockupGraph(invalid, config())).toThrow(
            "a positive sats fare requires a sender sats fare payer",
        );
    });

    it("rebuilds and locks a sender-paid sponsored payment", async () => {
        const d = deps({ policy: satsFarePolicy(10n) });
        const quote = await createSponsoredQuote(d, sponsoredBody({ fareId: "sats-fare" }));
        const envelope = decodeLockupEnvelope(quote.unsignedSponsoredTx);
        const sender = SingleKey.fromPrivateKey(new Uint8Array(32).fill(2));
        const signed = await sender.sign(
            Transaction.fromPSBT(base64.decode(envelope.arkTx)),
            envelope.senderInputIndexes,
        );
        const checkpoints: string[] = [];
        for (const [index, checkpoint] of envelope.checkpoints.entries()) {
            const tx = Transaction.fromPSBT(base64.decode(checkpoint));
            checkpoints.push(
                base64.encode(
                    (envelope.senderInputIndexes.includes(index)
                        ? await sender.sign(tx, [0])
                        : tx
                    ).toPSBT(),
                ),
            );
        }
        const out = await submitLockup(
            d as unknown as QuoteDeps,
            quote.transferId,
            encodeLockupEnvelope({
                ...envelope,
                arkTx: base64.encode(signed.toPSBT()),
                checkpoints,
            }),
        );
        expect(out.outpoint).toMatchObject({ vout: 0 });
        expect(getTransfer({ advances }, quote.transferId).state).toBe("locking");
    });

    it("rejects a receiver address outside this service", async () => {
        const bad = await caught(() =>
            createSponsoredQuote(deps(), sponsoredBody({ receiverAddress: "ark1qwrong" })),
        );
        expect(bad.status).toBe(400);
        const wrongNetwork = await caught(() =>
            createSponsoredQuote(
                deps(),
                sponsoredBody({
                    receiverAddress: new ArkAddress(serverKey, receiverKey, "tark").encode(),
                }),
            ),
        );
        expect(wrongNetwork.status).toBe(400);
    });

    it("rejects an asset the operator does not serve", async () => {
        const bad = await caught(() =>
            createSponsoredQuote(
                deps({ policy: basePolicy() }),
                sponsoredBody({
                    assetId: { txid: "99".repeat(32), groupIndex: 0 },
                }),
            ),
        );
        expect(bad.message).toMatch(/asset/i);
    });

    it("locks a signed sponsored payment and reports its status", async () => {
        const d = deps();
        const quote = await createSponsoredQuote(d, sponsoredBody());
        const envelope = decodeLockupEnvelope(quote.unsignedSponsoredTx);
        const sender = SingleKey.fromPrivateKey(new Uint8Array(32).fill(2));
        const signed = await sender.sign(
            Transaction.fromPSBT(base64.decode(envelope.arkTx)),
            envelope.senderInputIndexes,
        );
        const checkpoints: string[] = [];
        for (const [index, checkpoint] of envelope.checkpoints.entries()) {
            const tx = Transaction.fromPSBT(base64.decode(checkpoint));
            checkpoints.push(
                base64.encode(
                    (envelope.senderInputIndexes.includes(index)
                        ? await sender.sign(tx, [0])
                        : tx
                    ).toPSBT(),
                ),
            );
        }
        const out = await submitLockup(
            d as unknown as QuoteDeps,
            quote.transferId,
            encodeLockupEnvelope({
                ...envelope,
                arkTx: base64.encode(signed.toPSBT()),
                checkpoints,
            }),
        );
        expect(out.outpoint).toMatchObject({ vout: 0 });
        expect(getTransfer({ advances }, quote.transferId).state).toBe("locking");
        expect(advances.get(quote.transferId)).toMatchObject({ kind: "sponsored" });
    });

    it("keeps sponsored transfers out of receiver claims", async () => {
        await createSponsoredQuote(deps(), sponsoredBody());
        const stored = advances.get("adv-1")!;
        advances.unsafeOverwrite({ ...stored, state: "locked" });
        const claims = listReceiverClaims(
            { config: config(), advances },
            { addresses: [receiverAddress], receiverKeys: [receiverKey] },
            ["locking", "locked", "recovering"],
        );
        expect(claims).toEqual([]);
    });

    it("persists a CHECK-satisfying locktime sentinel for time expiries", async () => {
        const EXPIRY_TIME = NOW + 200_000;
        const timeCoin = (over: Record<string, unknown> = {}) =>
            fundingCoin({
                expiresAtHeight: undefined,
                expiresAt: new Date(EXPIRY_TIME * 1000),
                ...over,
            });
        const d = {
            ...deps(),
            inventory: {
                getSpendableVtxos: async () => [timeCoin(), timeCoin({ vout: 1 })],
                getLockedVtxoOutpoints: async () => [],
            },
        };
        const txid = "ab".repeat(32);
        const vout = 2;
        const body = sponsoredBody();
        // sponsoredBody registers the height coin as a side effect; replace
        // it with the time-expiry coin this request claims.
        registerSenderCoin(
            txid,
            vout,
            timeCoin({
                txid,
                vout,
                value: 1000,
                script: bytesToHex(senderTree.pkScript),
                assets: [
                    {
                        assetId: asset.AssetId.create(USDT_DISPLAY, 0).toString(),
                        amount: 201_000_000n,
                    },
                ],
            }),
        );
        const quote = await createSponsoredQuote(d, {
            ...body,
            senderInputs: [
                {
                    txid,
                    vout,
                    value: "1000",
                    tapTree: bytesToHex(senderTree.encode()),
                    spendLeaf: bytesToHex(senderTree.scripts[0]),
                    expiry: { kind: "time", value: String(EXPIRY_TIME) },
                    assetPacket: asset.Packet.create([
                        asset.AssetGroup.create(
                            asset.AssetId.create(USDT_DISPLAY, 0),
                            null,
                            [],
                            [asset.AssetOutput.create(vout, 201_000_000n)],
                            [],
                        ),
                    ]).toString(),
                },
            ],
        });
        expect(advances.get(quote.transferId)).toMatchObject({
            kind: "sponsored",
            locktime: 500_000_000n,
        });
    });
});
