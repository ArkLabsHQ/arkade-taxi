import { describe, expect, it } from "vitest";
import {
    ArkAddress,
    OperatorKeyTweak,
    Transaction,
    getArkPsbtFields,
    type ExtendedVirtualCoin,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { PROTOCOL_VERSION, bytesToHex } from "@arkade-taxi/protocol";
import { decodeLockupEnvelope, encodeLockupEnvelope } from "../../app/src/arkade/psbt";
import { sponsoredGraphId } from "../../app/src/arkade/sponsoredBuilder";
import { TaxiClient } from "../src/client";
import { VerificationErrorCode } from "../src/errors";
import {
    assertSignedSponsoredPayment,
    signSponsoredPayment,
    verifySponsoredQuote,
} from "../src/sponsored";
import {
    HRP,
    info,
    jsonResponse,
    otherKey,
    recordingFetch,
    receiverKey,
    satsFareSponsoredArgs,
    senderIdentity,
    senderKey,
    senderTree,
    serverKey,
    sponsoredAddress,
    sponsoredArgs,
    sponsoredAssetArgs,
    sponsoredParams,
    sponsoredQuote,
    withExtraPacket,
} from "./fixtures";

const coin = (): ExtendedVirtualCoin => ({
    txid: "aa".repeat(32),
    vout: 2,
    value: 660,
    status: { confirmed: true },
    createdAt: new Date(0),
    script: bytesToHex(senderTree.pkScript),
    isUnrolled: false,
    isSpent: false,
    isSwept: false,
    isPreconfirmed: false,
    expiresAtHeight: 900_000,
    tapTree: senderTree.encode(),
    forfeitTapLeafScript: senderTree.leaves[0],
    proofTapLeafScript: senderTree.leaves[0],
    intentTapLeafScript: senderTree.leaves[0],
});

const BASE = "https://taxi.example";

const client = (reply: (url: string, init: RequestInit) => Response | Promise<Response>) => {
    const fetch = recordingFetch(reply);
    return { taxi: new TaxiClient({ baseUrl: BASE, fetch }), fetch };
};

const ok = (body: unknown) => () => jsonResponse(200, body);

describe("verifySponsoredQuote", () => {
    it("accepts a payment revealing the sender coin's Arkade Script hashes", () => {
        const tweaks = [new Uint8Array(32).fill(7)];
        const a = sponsoredArgs();
        const senderInputs = a.senderInputs.map((input) => ({
            ...input,
            operatorKeyTweaks: tweaks,
        }));
        const verified = verifySponsoredQuote({
            ...a,
            senderInputs,
            quote: sponsoredQuote(sponsoredParams(), { senderInputs }),
        });
        const arkTx = Transaction.fromPSBT(
            base64.decode(decodeLockupEnvelope(verified.quote.unsignedSponsoredTx).arkTx),
        );
        expect(getArkPsbtFields(arkTx, 0, OperatorKeyTweak)).toEqual([tweaks]);
        expect(getArkPsbtFields(arkTx, 1, OperatorKeyTweak)).toEqual([]);
    });

    it("accepts a 200 USDT payment with a 1 USDT fare", () => {
        const verified = verifySponsoredQuote(sponsoredAssetArgs());
        expect(verified.params.contribution).toBe(330n);
        expect(verified.receiverAddress).toBe(sponsoredAddress());
        expect(verified.senderInputIndexes).toEqual([0]);
    });

    // Funding an offer means the payment must carry the offer's packet beside the
    // asset groups. The sender declares it; the rebuild is what enforces it.
    it("accepts a payment carrying the packet the sender declared", () => {
        // Asset-sender only, and that is a protocol limit rather than a choice:
        // both OP_RETURN slots the SDK allows are already spent, so the offer
        // packet can only ride inside the asset extension that already exists.
        const offerPacket = { type: 0x03, payload: new Uint8Array([1, 2, 3]) };
        const args = withExtraPacket(offerPacket);
        const verified = verifySponsoredQuote({
            ...args,
            expect: { ...args.expect, extraPacket: offerPacket },
        });
        expect(verified.params.extraPacket).toEqual(offerPacket);
    });

    // The dangerous case: operator echoes AND builds the same wrong packet, so
    // the rebuild is self-consistent. Only the sender's own expectation catches
    // it — otherwise it funds someone else's offer.
    it("rejects a consistently-swapped packet the sender never asked for", () => {
        const mine = { type: 0x03, payload: new Uint8Array([1, 2, 3]) };
        const theirs = { type: 0x03, payload: new Uint8Array([9, 9, 9]) };
        const built = withExtraPacket(theirs);
        expect(() =>
            verifySponsoredQuote({ ...built, expect: { ...built.expect, extraPacket: mine } }),
        ).toThrow(expect.objectContaining({ code: VerificationErrorCode.Malformed }));
    });

    it("rejects a payment carrying a packet when the sender declared none", () => {
        const built = withExtraPacket({ type: 0x03, payload: new Uint8Array([1, 2, 3]) });
        expect(() => verifySponsoredQuote(built)).toThrow(
            expect.objectContaining({ code: VerificationErrorCode.Malformed }),
        );
    });

    it("rejects a transaction carrying a packet the sender did not declare", () => {
        const declared = { type: 0x03, payload: new Uint8Array([1, 2, 3]) };
        const substituted = { type: 0x03, payload: new Uint8Array([9, 9, 9]) };
        // Operator builds with `substituted` but echoes the sender's `declared`.
        const built = withExtraPacket(substituted);
        const lying = {
            ...built.quote,
            params: {
                ...built.quote.params,
                extraPacket: { type: declared.type, payload: bytesToHex(declared.payload) },
            },
        };
        expect(() => verifySponsoredQuote({ ...built, quote: lying })).toThrow();
    });

    it("rejects a payment address the caller did not authorize", () => {
        const args = sponsoredArgs();
        const attacker = new ArkAddress(serverKey, otherKey, HRP).encode();
        expect(() =>
            verifySponsoredQuote({
                ...args,
                quote: { ...args.quote, receiverAddress: attacker },
            }),
        ).toThrow(expect.objectContaining({ code: VerificationErrorCode.ReceiverKey }));
    });

    it("rejects a contribution above the authorized maximum", () => {
        const args = sponsoredArgs();
        expect(() =>
            verifySponsoredQuote({
                ...args,
                expect: { ...args.expect, maxContributionSats: 9n },
            }),
        ).toThrow(expect.objectContaining({ code: VerificationErrorCode.Topup }));
    });

    const exactSponsored = (p: { contribution?: bigint; paymentSats?: bigint }) => {
        const base = sponsoredArgs();
        const senderInputs = base.senderInputs.map((input) => ({ ...input, value: 1_000n }));
        return {
            ...base,
            quote: sponsoredQuote(
                { ...sponsoredParams(), ...p },
                { senderInputs, senderSats: 1_000n },
            ),
            senderInputs,
            senderSats: 1_000n,
        };
    };

    it("accepts a whole-dust contribution carrying exactly paymentSats", () => {
        const a = exactSponsored({ paymentSats: 100n });
        const verified = verifySponsoredQuote({
            ...a,
            expect: { ...a.expect, paymentSats: 100n },
        });
        expect(verified.params).toMatchObject({ contribution: 330n, paymentSats: 100n });
    });

    it.each([
        ["a partial contribution", { contribution: 230n }],
        ["a different payment", { paymentSats: 99n }],
    ])("rejects %s", (_name, p) => {
        const a = exactSponsored(p);
        expect(() =>
            verifySponsoredQuote({ ...a, expect: { ...a.expect, paymentSats: 100n } }),
        ).toThrow(expect.objectContaining({ code: VerificationErrorCode.PaymentSats }));
    });

    it("accepts the operator's own payment when none was asked", () => {
        expect(() => verifySponsoredQuote(exactSponsored({ paymentSats: 100n }))).not.toThrow();
    });

    it("rejects a fare above the authorized maximum", () => {
        const args = sponsoredAssetArgs();
        expect(() =>
            verifySponsoredQuote({
                ...args,
                expect: {
                    ...args.expect,
                    maxFare: { currency: "asset", assetId: args.expect.assetId, units: 1n },
                },
            }),
        ).toThrow(expect.objectContaining({ code: VerificationErrorCode.Fee }));
    });

    it("rejects an operator key the client does not trust", () => {
        const args = sponsoredArgs();
        expect(() => verifySponsoredQuote({ ...args, trustedServerKey: otherKey })).toThrow(
            expect.objectContaining({ code: VerificationErrorCode.ServerKey }),
        );
    });

    it("names the protocol version it speaks from the shared constant", () => {
        const other = PROTOCOL_VERSION + 1;
        expect(() =>
            verifySponsoredQuote({
                ...sponsoredArgs(),
                info: { ...info(), protocolVersion: other },
            }),
        ).toThrow(`operator speaks protocol ${other}, this client speaks ${PROTOCOL_VERSION}`);
        expect(() => verifySponsoredQuote(sponsoredArgs())).not.toThrow();
    });

    it("rejects a tampered payment commitment", () => {
        const args = sponsoredArgs();
        expect(() =>
            verifySponsoredQuote({
                ...args,
                quote: {
                    ...args.quote,
                    commitment: { ...args.quote.commitment, paymentOutputIndex: 1 },
                },
            }),
        ).toThrow();
    });
});

describe("signSponsoredPayment", () => {
    it("signs only sender inputs and round-trips assertion", async () => {
        const verified = verifySponsoredQuote(sponsoredAssetArgs());
        const encoded = await signSponsoredPayment({ verified, identity: senderIdentity });
        expect(assertSignedSponsoredPayment(verified, encoded)).toBe("tr_01");
    });

    it("refuses to submit an unsigned envelope", async () => {
        const verified = verifySponsoredQuote(sponsoredArgs());
        const { taxi, fetch } = client(ok({}));
        await expect(
            taxi.submitSponsoredLockup(verified, verified.quote.unsignedSponsoredTx),
        ).rejects.toThrow();
        expect(fetch.calls).toHaveLength(0);
    });
});

describe("TaxiClient sponsored transfers", () => {
    // Funding an offer means sending the offer's own extension as the packet.
    it("sends the declared packet on the sponsored quote request", async () => {
        const offerExtension = { type: 0x03, payload: new Uint8Array([0xab, 0xcd]) };
        const { taxi, fetch } = client(() => jsonResponse(200, sponsoredQuote()));
        await taxi.requestSponsoredQuote({
            receiverAddress: sponsoredAddress(),
            senderKey,
            senderSats: 1_000n,
            senderInputs: sponsoredArgs().senderInputs,
            extraPacket: offerExtension,
        });
        const sent = JSON.parse(String(fetch.calls.at(-1)?.init.body));
        expect(sent.extraPacket).toEqual({ type: 0x03, payload: "abcd" });
    });

    it("sends paymentSats on the sponsored quote request and omits it otherwise", async () => {
        const { taxi, fetch } = client(() => jsonResponse(200, sponsoredQuote()));
        const ask = {
            receiverAddress: sponsoredAddress(),
            senderKey,
            senderSats: 1_000n,
            senderInputs: sponsoredArgs().senderInputs,
        };
        await taxi.requestSponsoredQuote({ ...ask, paymentSats: 100n });
        expect(JSON.parse(String(fetch.calls.at(-1)?.init.body)).paymentSats).toBe("100");
        await taxi.requestSponsoredQuote(ask);
        expect(JSON.parse(String(fetch.calls.at(-1)?.init.body))).not.toHaveProperty("paymentSats");
    });

    const verifiedAsk = () => ({
        receiverAddress: sponsoredAddress(),
        senderKey,
        selectedVtxos: [coin()],
        trustedServerKey: serverKey,
        vtxoMinAmount: 10n,
        hrp: HRP,
        trustedServerUnrollScript: sponsoredArgs().trustedServerUnrollScript,
        now: 1_000_000_000,
        expect: {
            maxContributionSats: 330n,
            maxFare: { currency: "sats" as const, units: 10n },
        },
    });

    it("requests, signs and submits through the sponsored endpoints", async () => {
        const quote = sponsoredQuote();
        const { taxi, fetch } = client((url) => {
            if (url === `${BASE}/v1/info`) return jsonResponse(200, sponsoredArgs().info);
            if (url === `${BASE}/v1/sponsored-transfers`) return jsonResponse(200, quote);
            return jsonResponse(200, {
                txid: "aa".repeat(32),
                outpoint: { txid: "aa".repeat(32), vout: 0 },
            });
        });
        const { verified } = await taxi.requestVerifiedSponsoredQuote(verifiedAsk());
        expect(verified.receiverAddress).toBe(sponsoredAddress());
        expect(fetch.calls.map((call) => call.url)).toEqual([
            `${BASE}/v1/info`,
            `${BASE}/v1/sponsored-transfers`,
        ]);
        const res = await taxi.prepareAndSubmitSponsoredLockup(verified, senderIdentity);
        expect(res.outpoint.vout).toBe(0);
        expect(fetch.calls.at(-1)?.url).toBe(`${BASE}/v1/sponsored-transfers/tr_01/lockup`);
    });

    it("re-reads an earlier /v1/info once and accepts a quote under a rotated operator key", async () => {
        const current = sponsoredArgs().info;
        let advertised = { ...current, operatorKey: bytesToHex(otherKey) };
        const { taxi, fetch } = client((url) =>
            jsonResponse(200, url === `${BASE}/v1/info` ? advertised : sponsoredQuote()),
        );
        await taxi.info();
        advertised = current;
        await expect(taxi.requestVerifiedSponsoredQuote(verifiedAsk())).resolves.toBeDefined();
        expect(fetch.calls.map((call) => call.url)).toEqual([
            `${BASE}/v1/info`,
            `${BASE}/v1/sponsored-transfers`,
            `${BASE}/v1/info`,
        ]);
    });

    it("reports sponsored transfer status", async () => {
        const { taxi, fetch } = client(ok({ transferId: "tr_01", state: "locked", updatedAt: 1 }));
        const status = await taxi.sponsoredStatus("tr_01");
        expect(status.state).toBe("locked");
        expect(fetch.calls[0]?.url).toBe(`${BASE}/v1/sponsored-transfers/tr_01`);
    });

    it("accepts the receiver key the address commits to", () => {
        expect(ArkAddress.decode(sponsoredAddress()).vtxoTaprootKey).toEqual(receiverKey);
    });
});

describe("sponsored sender-paid sats fare", () => {
    const rewrite = (
        encoded: string,
        mutate: (wire: ReturnType<typeof decodeLockupEnvelope>) => void,
        recomputeHash = false,
    ): string => {
        const wire = decodeLockupEnvelope(encoded);
        mutate(wire);
        if (recomputeHash)
            wire.unsignedTxId = sponsoredGraphId(
                Transaction.fromPSBT(base64.decode(wire.arkTx)),
                wire.checkpoints.map((c) => Transaction.fromPSBT(base64.decode(c))),
            );
        return encodeLockupEnvelope(wire);
    };

    const amounts = (encoded: string): bigint[] => {
        const tx = Transaction.fromPSBT(base64.decode(decodeLockupEnvelope(encoded).arkTx));
        return [0, 1, 2, 3].map((index) => tx.getOutput(index).amount!);
    };

    it("accepts the layout that bills the fare to the sender", () => {
        const a = satsFareSponsoredArgs();
        const verified = verifySponsoredQuote(a);
        expect(verified.envelope.satsFarePayer).toBe("sender");
        expect(amounts(a.quote.unsignedSponsoredTx)).toEqual([330n, 10n, 690n, 19_670n]);
    });

    it("rejects a positive sats fare without its sender payer", () => {
        const a = satsFareSponsoredArgs({ missingFarePayer: true });
        expect(() => verifySponsoredQuote(a)).toThrow(/satsFarePayer/);
    });

    it("keeps the discriminator across signing", async () => {
        const verified = verifySponsoredQuote(satsFareSponsoredArgs());
        const encoded = await signSponsoredPayment({ verified, identity: senderIdentity });
        expect(decodeLockupEnvelope(encoded).satsFarePayer).toBe("sender");
    });

    it("refuses output amounts that contradict the sender-paid fare", () => {
        const a = satsFareSponsoredArgs();
        a.quote.unsignedSponsoredTx = rewrite(
            a.quote.unsignedSponsoredTx,
            (wire) => {
                const tx = Transaction.fromPSBT(base64.decode(wire.arkTx));
                tx.updateOutput(2, { amount: tx.getOutput(2).amount! + 1n });
                wire.arkTx = base64.encode(tx.toPSBT());
            },
            true,
        );
        a.quote.commitment.unsignedTxId = decodeLockupEnvelope(
            a.quote.unsignedSponsoredTx,
        ).unsignedTxId;
        expect(() => verifySponsoredQuote(a)).toThrow(/Arkade transaction/);
    });

    it("refuses an unrecognised fare payer", () => {
        const a = satsFareSponsoredArgs();
        a.quote.unsignedSponsoredTx = rewrite(a.quote.unsignedSponsoredTx, (wire) => {
            (wire as { satsFarePayer?: string }).satsFarePayer = "operator";
        });
        expect(() => verifySponsoredQuote(a)).toThrow(/satsFarePayer/);
    });

    it("refuses a fare payer named against an asset fare", () => {
        const a = sponsoredAssetArgs();
        a.quote.unsignedSponsoredTx = rewrite(a.quote.unsignedSponsoredTx, (wire) => {
            wire.satsFarePayer = "sender";
        });
        expect(() => verifySponsoredQuote(a)).toThrow(/positive sats fare/);
    });

    // At the dust floor the fare output takes the same script as operator change,
    // and the fixtures pay out to the funding coin's own key, as one wallet does.
    it("accepts a fare output carrying the operator's change", () => {
        const a = sponsoredArgs();
        const fare = { currency: "sats" as const, units: 330n };
        a.quote = sponsoredQuote(sponsoredParams(), { fare });
        a.expect.maxFare = fare;
        expect(amounts(a.quote.unsignedSponsoredTx)).toEqual([330n, 20_000n, 330n, 0n]);
        expect(() => verifySponsoredQuote(a)).not.toThrow();
    });
});
