import { describe, expect, it, vi } from "vitest";
import {
    Transaction,
    VtxoTaprootTree,
    OperatorKeyTweak,
    getArkPsbtFields,
    setArkPsbtField,
    type BatchSignableIdentity,
    type Identity,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { createHash } from "node:crypto";
import {
    decodeLockupEnvelope,
    encodeLockupEnvelope,
    unsignedGraphId,
} from "../../app/src/arkade/psbt";
import { assertSignedLockup, signLockup } from "../src/lockup";
import { verifyQuote, type VerifiedQuote } from "../src/verify";
import {
    args,
    assetArgs,
    fundingInputs,
    operatorIdentity,
    params,
    quote,
    senderIdentity,
    senderPaidAssetArgs,
    otherKey,
} from "./fixtures";

const signer = (sign: Identity["sign"]): Identity =>
    Object.assign(Object.create(senderIdentity), { sign }) as Identity;

describe("operator payout ownership", () => {
    it("verifies a taproot payout independently from the raw funding signer", async () => {
        const authorization = args();
        expect(authorization.info.operatorKey).not.toBe(
            hex.encode(await operatorIdentity.xOnlyPublicKey()),
        );
        expect(() => verifyQuote(authorization)).not.toThrow();
    });
    it("rejects a self-consistent payout not owned by the advertised funding tree", () => {
        const authorization = args();
        authorization.info.operatorKey = hex.encode(otherKey);
        authorization.quote = quote({ ...params(), operatorKey: otherKey });
        expect(() => verifyQuote(authorization)).toThrow(/operator funding payout/);
    });
});

const rewrite = (
    encoded: string,
    mutate: (wire: ReturnType<typeof decodeLockupEnvelope>) => void,
    recomputeHash = false,
): string => {
    const wire = decodeLockupEnvelope(encoded);
    mutate(wire);
    if (recomputeHash) {
        wire.unsignedTxId = unsignedGraphId(
            Transaction.fromPSBT(base64.decode(wire.arkTx)),
            wire.checkpoints.map((checkpoint) => Transaction.fromPSBT(base64.decode(checkpoint))),
        );
    }
    return encodeLockupEnvelope(wire);
};

const mutateArk = (
    encoded: string,
    mutate: (tx: Transaction) => void,
    recomputeHash = false,
): string =>
    rewrite(
        encoded,
        (wire) => {
            const tx = Transaction.fromPSBT(base64.decode(wire.arkTx));
            mutate(tx);
            wire.arkTx = base64.encode(tx.toPSBT());
        },
        recomputeHash,
    );

const mutateCheckpoint = (encoded: string, mutate: (tx: Transaction) => void): string =>
    rewrite(encoded, (wire) => {
        const tx = Transaction.fromPSBT(base64.decode(wire.checkpoints[0]));
        mutate(tx);
        wire.checkpoints[0] = base64.encode(tx.toPSBT());
    });

const mutateFundingTree = (encoded: string, offset: number, value: number): string =>
    rewrite(encoded, (wire) => {
        const tapTree = hex.decode(wire.senderInputs[0].tapTree);
        tapTree[offset] = value;
        wire.senderInputs[0].tapTree = hex.encode(tapTree);
        const checkpoint = RawPSBTV0.decode(base64.decode(wire.checkpoints[0]));
        for (const entry of checkpoint.inputs[0]!.unknown ?? [])
            if (VtxoTaprootTree.decode(entry) !== null) entry[1] = Uint8Array.from(tapTree);
        wire.checkpoints[0] = base64.encode(RawPSBTV0.encode(checkpoint));
    });

const signSpy = () => {
    const sign = vi.fn(senderIdentity.sign.bind(senderIdentity));
    return { identity: signer(sign), sign };
};

describe("verified lockup capability", () => {
    it.each([
        [
            "sender evidence",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.senderInputs[0].value = "11";
            },
        ],
        [
            "operator evidence",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.operatorInputs[0].vout += 1;
            },
        ],
        [
            "sender ownership",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.senderInputIndexes = [1];
            },
        ],
        [
            "operator ownership",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.operatorInputIndexes = [0];
            },
        ],
        [
            "covenant index",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.covenantOutputIndex = 1;
            },
        ],
        [
            "unroll script",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.serverUnrollScript = "00";
            },
        ],
        [
            "asset quantity",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.assetUnits = "1";
            },
        ],
        [
            "hash",
            (wire: ReturnType<typeof decodeLockupEnvelope>): void => {
                wire.unsignedTxId = "00".repeat(32);
            },
        ],
    ] as const)("rejects changed %s before issuing a capability", (_, mutate) => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, mutate);
        expect(() => verifyQuote(a)).toThrow();
    });

    it.each([
        ["checkpoint outpoint", (tx: Transaction) => tx.updateInput(0, { index: 3 })],
        [
            "checkpoint value",
            (tx: Transaction) =>
                tx.updateInput(0, {
                    witnessUtxo: { ...tx.getInput(0).witnessUtxo!, amount: 701n },
                }),
        ],
        ["checkpoint leaf", (tx: Transaction) => tx.updateInput(0, { tapLeafScript: undefined })],
        [
            "checkpoint tree metadata",
            (tx: Transaction) => tx.updateInput(0, { unknown: undefined }),
        ],
        ["checkpoint output", (tx: Transaction) => tx.updateOutput(0, { amount: 699n })],
    ] as const)("rejects changed %s", (_, mutate) => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = mutateCheckpoint(a.quote.unsignedLockupTx, mutate);
        expect(() => verifyQuote(a)).toThrow();
    });

    it.each(["script", "control proof"] as const)("rejects changed checkpoint %s", (mutation) => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            const checkpoint = RawPSBTV0.decode(base64.decode(wire.checkpoints[0]));
            const input = checkpoint.inputs[0]!;
            if (mutation === "script") input.witnessUtxo!.script = new Uint8Array([0x51]);
            else input.tapLeafScript![0]![0].internalKey[0] ^= 1;
            wire.checkpoints[0] = base64.encode(RawPSBTV0.encode(checkpoint));
        });
        expect(() => verifyQuote(a)).toThrow();
    });

    it.each([
        ["joint input checkpoint", (tx: Transaction) => tx.updateInput(0, { index: 1 })],
        [
            "joint input value",
            (tx: Transaction) =>
                tx.updateInput(0, {
                    witnessUtxo: { ...tx.getInput(0).witnessUtxo!, amount: 699n },
                }),
        ],
        [
            "operator joint input value",
            (tx: Transaction) =>
                tx.updateInput(1, {
                    witnessUtxo: {
                        ...tx.getInput(1).witnessUtxo!,
                        amount: tx.getInput(1).witnessUtxo!.amount + 1n,
                    },
                }),
        ],
        ["joint input leaf", (tx: Transaction) => tx.updateInput(0, { tapLeafScript: undefined })],
        [
            "joint input tree metadata",
            (tx: Transaction) => tx.updateInput(0, { unknown: undefined }),
        ],
        ["sighash", (tx: Transaction) => tx.updateInput(0, { sighashType: 1 })],
        ["covenant amount", (tx: Transaction) => tx.updateOutput(0, { amount: 331n })],
        ["fare", (tx: Transaction) => tx.updateOutput(1, { amount: 11n })],
        [
            "change destination",
            (tx: Transaction) => tx.updateOutput(2, { script: tx.getOutput(0).script }),
        ],
        [
            "asset allocation",
            (tx: Transaction) => {
                const index = tx.outputsLength - 2;
                const script = Uint8Array.from(tx.getOutput(index).script!);
                script[script.length - 1] ^= 1;
                tx.updateOutput(index, { script });
            },
        ],
    ] as const)("rejects changed %s even with a recomputed hash", (_, mutate) => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = mutateArk(a.quote.unsignedLockupTx, mutate, true);
        const envelope = decodeLockupEnvelope(a.quote.unsignedLockupTx);
        a.quote.lockup.unsignedTxId = envelope.unsignedTxId;
        expect(() => verifyQuote(a)).toThrow();
    });

    it("rejects changed joint input script even with a recomputed hash", () => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            const tx = RawPSBTV0.decode(base64.decode(wire.arkTx));
            tx.inputs[0]!.witnessUtxo!.script = new Uint8Array([0x51]);
            const bytes = RawPSBTV0.encode(tx);
            wire.arkTx = base64.encode(bytes);
            const hash = createHash("sha256").update("arkade-taxi-lockup-v1\0").update(bytes);
            for (const checkpoint of wire.checkpoints)
                hash.update(hex.decode(Transaction.fromPSBT(base64.decode(checkpoint)).id));
            wire.unsignedTxId = hash.digest("hex");
        });
        a.quote.lockup.unsignedTxId = decodeLockupEnvelope(a.quote.unsignedLockupTx).unsignedTxId;
        expect(() => verifyQuote(a)).toThrow();
    });

    it("rejects extra envelope and input metadata", () => {
        const a = args();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            Object.assign(wire, { extra: true });
            Object.assign(wire.senderInputs[0], { extra: true });
        });
        expect(() => verifyQuote(a)).toThrow();
    });

    it("rejects commitment fields that disagree with the independently checked envelope", () => {
        const a = args();
        a.quote.lockup.senderInputIndexes = [1];
        expect(() => verifyQuote(a)).toThrow();
    });

    it.each([
        ["leaf version", 1, 0xc2],
        ["leaf depth/control proof", 0, 2],
    ])(
        "rejects noncanonical funding tree %s even when checkpoint metadata matches",
        (_, offset, value) => {
            const a = args();
            a.quote.unsignedLockupTx = mutateFundingTree(a.quote.unsignedLockupTx, offset, value);
            a.senderInputs[0].tapTree = hex.decode(
                decodeLockupEnvelope(a.quote.unsignedLockupTx).senderInputs[0].tapTree,
            );
            expect(() => verifyQuote(a)).toThrow();
        },
    );

    it("rejects an unsignedTxId accessor without evaluating its changing value", () => {
        const a = args();
        const original = a.quote.lockup.unsignedTxId;
        let reads = 0;
        Object.defineProperty(a.quote.lockup, "unsignedTxId", {
            configurable: true,
            enumerable: true,
            get: () => {
                reads += 1;
                return reads === 1 ? original : "00".repeat(32);
            },
        });
        expect(() => verifyQuote(a)).toThrow();
        expect(reads).toBe(0);
    });

    it("rejects a forged capability before calling identity", async () => {
        const { identity, sign } = signSpy();
        await expect(
            signLockup({ verified: { ...verifyQuote(args()) } as VerifiedQuote, identity }),
        ).rejects.toThrow();
        expect(sign).not.toHaveBeenCalled();
    });

    it("retains a private snapshot when the caller mutates its original authorization", async () => {
        const a = args();
        const verified = verifyQuote(a);
        a.quote.unsignedLockupTx = mutateArk(a.quote.unsignedLockupTx, (tx) =>
            tx.updateOutput(0, { amount: 331n }),
        );
        const { identity, sign } = signSpy();
        await expect(signLockup({ verified, identity })).resolves.toEqual(expect.any(String));
        expect(sign).toHaveBeenCalledTimes(2);
    });

    it("returns a frozen envelope view separated from private signing state", async () => {
        const verified = verifyQuote(args());
        expect(() => verified.envelope.senderInputIndexes.push(1)).toThrow();
        expect(() => {
            verified.envelope.senderInputs[0].expiry.value = "1";
        }).toThrow();
        verified.params.senderKey[0] ^= 1;
        await expect(signLockup({ verified, identity: senderIdentity })).resolves.toEqual(
            expect.any(String),
        );
    });
});

describe("sender-only lockup signing", () => {
    it("batches the Ark transaction and sender checkpoints in one wallet interaction", async () => {
        const verified = verifyQuote(args());
        const implementation: BatchSignableIdentity["signMultiple"] = async (requests) =>
            Promise.all(
                requests.map(({ tx, inputIndexes }) => senderIdentity.sign(tx, inputIndexes)),
            );
        const signMultiple = vi.fn(implementation);
        const identity = Object.assign(Object.create(senderIdentity), {
            sign: vi.fn(() => Promise.reject(new Error("sequential signing used"))),
            signMultiple,
        }) as BatchSignableIdentity;

        await expect(signLockup({ verified, identity })).resolves.toEqual(expect.any(String));
        expect(identity.sign).not.toHaveBeenCalled();
        expect(signMultiple).toHaveBeenCalledTimes(1);
        expect(signMultiple.mock.calls[0]?.[0].map((request) => request.inputIndexes)).toEqual([
            [0],
            [0],
        ]);
    });

    it("passes exactly the independently derived sender input indexes", async () => {
        const a = args();
        const senderInputs = fundingInputs();
        senderInputs.push({ ...senderInputs[0], txid: "bb".repeat(32) });
        a.senderInputs = senderInputs;
        a.senderSats = 1_320n;
        a.quote = quote(params(), { senderInputs, senderSats: 1_320n });
        const verified = verifyQuote(a);
        const { identity, sign } = signSpy();
        const signed = decodeLockupEnvelope(await signLockup({ verified, identity }));
        expect(sign).toHaveBeenCalledTimes(3);
        expect(sign.mock.calls[0]?.[1]).toEqual(verified.senderInputIndexes);
        expect(sign.mock.calls[0]?.[1]).toEqual([0, 1]);
        expect(sign.mock.calls[1]?.[1]).toEqual([0]);
        expect(sign.mock.calls[2]?.[1]).toEqual([0]);
        const tx = Transaction.fromPSBT(base64.decode(signed.arkTx));
        expect(tx.getInput(0).tapScriptSig).toHaveLength(1);
        expect(tx.getInput(1).tapScriptSig).toHaveLength(1);
        expect(tx.getInput(2).tapScriptSig).toBeUndefined();
    });

    it("signs and verifies asset quantities above Number.MAX_SAFE_INTEGER", async () => {
        const verified = verifyQuote(assetArgs());
        const signed = await signLockup({ verified, identity: senderIdentity });
        expect(() => assertSignedLockup(verified, signed)).not.toThrow();
    });

    it("signs only sender-owned checkpoints while preserving their unsigned bytes", async () => {
        const a = args();
        const before = decodeLockupEnvelope(a.quote.unsignedLockupTx);
        const operatorSigned = await operatorIdentity.sign(
            Transaction.fromPSBT(base64.decode(before.arkTx)),
            [1],
        );
        before.arkTx = base64.encode(operatorSigned.toPSBT());
        a.quote.unsignedLockupTx = encodeLockupEnvelope(before);
        const verified = verifyQuote(a);
        const signed = decodeLockupEnvelope(
            await signLockup({ verified, identity: senderIdentity }),
        );
        expect(signed.unsignedTxId).toBe(before.unsignedTxId);
        const actual = Transaction.fromPSBT(base64.decode(signed.arkTx));
        expect(actual.getInput(1).tapScriptSig).toEqual(operatorSigned.getInput(1).tapScriptSig);
        expect(actual.getInput(0).tapScriptSig).toHaveLength(1);
        const senderCheckpoint = Transaction.fromPSBT(base64.decode(signed.checkpoints[0]));
        const operatorCheckpoint = Transaction.fromPSBT(base64.decode(signed.checkpoints[1]));
        const unsignedSenderCheckpoint = Transaction.fromPSBT(base64.decode(before.checkpoints[0]));
        expect(senderCheckpoint.getInput(0).tapScriptSig).toHaveLength(1);
        senderCheckpoint.updateInput(0, { tapScriptSig: undefined });
        expect(senderCheckpoint.toPSBT()).toEqual(unsignedSenderCheckpoint.toPSBT());
        expect(operatorCheckpoint.toPSBT()).toEqual(base64.decode(before.checkpoints[1]));
    });

    it.each([
        "no signature",
        "output",
        "operator signature",
        "invalid signature",
        "signature sighash",
        "explicit default signature suffix",
        "metadata",
    ])("rejects a signer returning %s", async (attack) => {
        const verified = verifyQuote(args());
        const sign: Identity["sign"] = async (tx, indexes) => {
            if (attack === "no signature") return tx;
            if (attack === "output") tx.updateOutput(0, { amount: 331n });
            if (attack === "metadata") tx.updateInput(1, { sighashType: 0 });
            const signed = await senderIdentity.sign(tx, indexes);
            if (attack === "operator signature") return operatorIdentity.sign(signed, [1]);
            if (attack === "invalid signature") {
                const signatures = signed.getInput(0).tapScriptSig!;
                signatures[0][1].fill(0);
                signed.updateInput(0, { tapScriptSig: signatures });
            }
            if (attack === "signature sighash") {
                const signatures = signed.getInput(0).tapScriptSig!;
                signatures[0][1] = Uint8Array.from([...signatures[0][1], 1]);
                signed.updateInput(0, { tapScriptSig: signatures });
            }
            if (attack === "explicit default signature suffix") {
                const raw = signed as unknown as {
                    inputs: { tapScriptSig?: [unknown, Uint8Array][] }[];
                };
                const signature = raw.inputs[0].tapScriptSig![0][1];
                raw.inputs[0].tapScriptSig![0][1] = Uint8Array.from([...signature, 0]);
            }
            return signed;
        };
        const result = signLockup({ verified, identity: signer(sign) });
        if (attack === "explicit default signature suffix")
            await expect(result).rejects.toThrow("signature is not canonical DEFAULT");
        else await expect(result).rejects.toThrow();
    });

    it("rejects a signed envelope whose unsigned content changed before submission", async () => {
        const verified = verifyQuote(args());
        const signed = await signLockup({ verified, identity: senderIdentity });
        const changed = mutateArk(signed, (tx) => tx.updateOutput(0, { amount: 331n }, true));
        expect(() => assertSignedLockup(verified, changed)).toThrow();
    });
});

describe("sender-paid sats fare", () => {
    const amounts = (encoded: string): bigint[] => {
        const tx = Transaction.fromPSBT(base64.decode(decodeLockupEnvelope(encoded).arkTx));
        return [0, 1, 2, 3].map((index) => tx.getOutput(index).amount!);
    };

    it("rejects a positive sats fare without its sender payer", () => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            delete wire.satsFarePayer;
        });
        expect(() => verifyQuote(a)).toThrow(/satsFarePayer/);
    });

    it("accepts the layout that bills the fare to the sender", () => {
        const a = senderPaidAssetArgs();
        const verified = verifyQuote(a);
        expect(verified.envelope.satsFarePayer).toBe("sender");
        expect(amounts(a.quote.unsignedLockupTx)).toEqual([330n, 330n, 660n, 0n]);
    });

    it("keeps the discriminator across signing", async () => {
        const verified = verifyQuote(senderPaidAssetArgs());
        const signed = await signLockup({ verified, identity: senderIdentity });
        expect(decodeLockupEnvelope(signed).satsFarePayer).toBe("sender");
    });

    it("refuses output amounts that contradict the sender-paid fare", () => {
        const a = assetArgs();
        a.quote.unsignedLockupTx = rewrite(
            a.quote.unsignedLockupTx,
            (wire) => {
                const tx = Transaction.fromPSBT(base64.decode(wire.arkTx));
                tx.updateOutput(2, { amount: tx.getOutput(2).amount! + 1n });
                wire.arkTx = base64.encode(tx.toPSBT());
            },
            true,
        );
        a.quote.lockup.unsignedTxId = decodeLockupEnvelope(a.quote.unsignedLockupTx).unsignedTxId;
        expect(() => verifyQuote(a)).toThrow(/Arkade transaction|share a script/);
    });

    it("refuses an unrecognised fare payer", () => {
        const a = senderPaidAssetArgs();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            (wire as { satsFarePayer?: string }).satsFarePayer = "operator";
        });
        expect(() => verifyQuote(a)).toThrow(/satsFarePayer/);
    });

    it("hosts an asset fare at the covenant dust floor, not the operator minimum", () => {
        const a = assetArgs();
        const fare = { currency: "asset" as const, assetId: a.expect.assetId!, units: 22n };
        a.quote = quote(
            { ...params(), assetId: a.expect.assetId },
            {
                senderInputs: a.senderInputs,
                senderSats: a.senderSats,
                assetUnits: a.assetUnits,
                fare,
            },
        );
        a.expect.maxFare = fare;
        expect(amounts(a.quote.unsignedLockupTx)).toEqual([330n, 330n, 990n, 0n]);
        expect(verifyQuote(a).quote.fare.units).toBe("22");
    });

    it("refuses a fare payer named against no positive sats fare", () => {
        const a = args();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            wire.satsFarePayer = "sender";
        });
        a.expect.maxFare = { currency: "sats", units: 0n };
        a.quote.fare = { currency: "sats", units: "0" };
        expect(() => verifyQuote(a)).toThrow(/positive sats fare/);
    });
});

// The fixtures pay out to the funding coin's own key, as one Taxi wallet does,
// so operator change and the fare output cannot both stand on their own.
describe("merged operator payout", () => {
    const changeArgs = (operatorChange: bigint) => {
        const a = assetArgs();
        const fare = { currency: "asset" as const, assetId: a.expect.assetId!, units: 22n };
        a.quote = quote(
            { ...params(), assetId: a.expect.assetId },
            {
                senderInputs: a.senderInputs,
                senderSats: a.senderSats,
                assetUnits: a.assetUnits,
                fare,
                operatorChange,
            },
        );
        a.expect.maxFare = fare;
        return a;
    };

    it("accepts the fare output carrying the operator's change", () => {
        const a = changeArgs(500n);
        const tx = Transaction.fromPSBT(
            base64.decode(decodeLockupEnvelope(a.quote.unsignedLockupTx).arkTx),
        );
        expect([0, 1, 2].map((i) => tx.getOutput(i).amount!)).toEqual([330n, 830n, 990n]);
        expect(verifyQuote(a).quote.fare.units).toBe("22");
    });

    it("keeps the fare and change apart when the operator funds exactly", () => {
        const a = changeArgs(0n);
        const tx = Transaction.fromPSBT(
            base64.decode(decodeLockupEnvelope(a.quote.unsignedLockupTx).arkTx),
        );
        expect([0, 1, 2].map((i) => tx.getOutput(i).amount!)).toEqual([330n, 330n, 990n]);
        expect(() => verifyQuote(a)).not.toThrow();
    });
});

describe("sender contract key tweaks", () => {
    const tweaks = [new Uint8Array(32).fill(7)];
    const tweaked = () => {
        const senderInputs = fundingInputs().map((input) => ({
            ...input,
            operatorKeyTweaks: tweaks,
        }));
        return { ...args(), senderInputs, quote: quote(params(), { senderInputs }) };
    };

    it("accepts a lockup revealing exactly the hashes the sender's coin carries", () => {
        const verified = verifyQuote(tweaked());
        expect(
            getArkPsbtFields(
                Transaction.fromPSBT(
                    base64.decode(decodeLockupEnvelope(verified.quote.unsignedLockupTx).arkTx),
                ),
                0,
                OperatorKeyTweak,
            ),
        ).toEqual([tweaks]);
    });

    it("pins a second sender input's hashes to its own ark tx input only", () => {
        const [plain] = fundingInputs();
        const senderInputs = [
            plain!,
            { ...plain!, txid: "bb".repeat(32), operatorKeyTweaks: tweaks },
        ];
        const verified = verifyQuote({
            ...args(),
            senderInputs,
            senderSats: 1_320n,
            quote: quote(params(), { senderInputs, senderSats: 1_320n }),
        });
        const tx = Transaction.fromPSBT(
            base64.decode(decodeLockupEnvelope(verified.quote.unsignedLockupTx).arkTx),
        );
        expect([0, 1, 2].map((i) => getArkPsbtFields(tx, i, OperatorKeyTweak))).toEqual([
            [],
            [tweaks],
            [],
        ]);
    });

    it("refuses a lockup that drops the hashes the sender declared", () => {
        const a = tweaked();
        a.quote = quote(params(), { senderInputs: fundingInputs() });
        expect(() => verifyQuote(a)).toThrow(/sender funding evidence/);
    });

    it("refuses hashes the sender never declared", () => {
        expect(() => verifyQuote({ ...tweaked(), senderInputs: fundingInputs() })).toThrow(
            /sender funding evidence/,
        );
    });

    it.each([
        ["reveals hashes the declared evidence omits", args, tweaks[0]!],
        ["reveals hashes other than the declared ones", tweaked, new Uint8Array(32).fill(9)],
    ])("refuses a graph that %s", (_name, authorize, hash) => {
        const a = authorize();
        a.quote.unsignedLockupTx = mutateArk(
            a.quote.unsignedLockupTx,
            (tx) => {
                const tree = getArkPsbtFields(tx, 0, VtxoTaprootTree)[0]!;
                tx.updateInput(0, { unknown: undefined });
                setArkPsbtField(tx, 0, VtxoTaprootTree, tree);
                setArkPsbtField(tx, 0, OperatorKeyTweak, [hash]);
            },
            true,
        );
        a.quote.lockup = {
            ...a.quote.lockup,
            unsignedTxId: decodeLockupEnvelope(a.quote.unsignedLockupTx).unsignedTxId,
        };
        expect(() => verifyQuote(a)).toThrow(/Arkade transaction/);
    });

    it("refuses tweaks on an operator funding input", () => {
        const a = args();
        a.quote.unsignedLockupTx = rewrite(a.quote.unsignedLockupTx, (wire) => {
            wire.operatorInputs[0]!.operatorKeyTweaks = [hex.encode(tweaks[0]!)];
        });
        expect(() => verifyQuote(a)).toThrow(/operator funding/);
    });

    // signLockup re-validates through frozen copies and byte-compares what it
    // signed, so the field has to survive both.
    it("signs a tweaked lockup and keeps the hashes on the signed transaction", async () => {
        const verified = verifyQuote(tweaked());
        const encoded = await signLockup({ verified, identity: senderIdentity });
        const signed = Transaction.fromPSBT(base64.decode(decodeLockupEnvelope(encoded).arkTx));
        expect(signed.getInput(0).tapScriptSig).toHaveLength(1);
        expect(getArkPsbtFields(signed, 0, OperatorKeyTweak)).toEqual([tweaks]);
        expect(assertSignedLockup(verified, encoded)).toBe(verified.quote.transferId);
    });
});
