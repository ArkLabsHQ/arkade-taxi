import { describe, expect, it } from "vitest";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
    buildOffchainTx,
    CSVMultisigTapscript,
    MultisigTapscript,
    SingleKey,
    VtxoScript,
} from "@arkade-os/sdk";
import { verifyJointGraph } from "../../src/joint/jointGraph";
import { FILL_TEMPLATE } from "../../src/joint/fillSigning";
import {
    CUSTODY_TEMPLATE,
    prepareCustodySubmission,
    sealCustodyGraph,
    signCustodyGraph,
} from "../../src/joint/custodySigning";

const SERVER = new Uint8Array(32).fill(0x61);
const TAXI = new Uint8Array(32).fill(0x62);
const OWNER = new Uint8Array(32).fill(0x63);
const key = (seed: Uint8Array) => schnorr.getPublicKey(seed);
const treeOf = (seed: Uint8Array) =>
    new VtxoScript([MultisigTapscript.encode({ pubkeys: [key(seed), key(SERVER)] }).script]);
const coin = (seed: Uint8Array, byte: number, value: number) => ({
    txid: hex.encode(new Uint8Array(32).fill(byte)),
    vout: 0,
    value,
    tapLeafScript: treeOf(seed).leaves[0]!,
    tapTree: treeOf(seed).encode(),
});

const release = () => {
    const { arkTx, checkpoints } = buildOffchainTx(
        [coin(TAXI, 1, 1_330), coin(OWNER, 2, 600)],
        [
            { script: treeOf(TAXI).pkScript, amount: 330n },
            { script: treeOf(OWNER).pkScript, amount: 1_600n },
        ],
        CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: 10n },
            pubkeys: [key(SERVER)],
        }),
    );
    return sealCustodyGraph({
        arkTx: base64.encode(arkTx.toPSBT()),
        checkpoints: checkpoints.map((checkpoint) => base64.encode(checkpoint.toPSBT())),
    });
};

describe("custody release template", () => {
    it("labels the Taxi's inputs first and the owner's coin last", () => {
        expect(release().inputOwners).toEqual(["taxi", "owner"]);
    });

    it("seals a graph that verifies as a custody release and never as a fill", () => {
        const graph = release();
        expect(verifyJointGraph(graph, CUSTODY_TEMPLATE)).toBe(true);
        expect(verifyJointGraph(graph, FILL_TEMPLATE)).toBe(false);
    });

    it("takes the owner's signature, then the Taxi's, and pins both for submission", async () => {
        const expected = release();
        const owned = await signCustodyGraph({
            owner: "owner",
            expected,
            bindings: [{ inputIndex: 1, identity: SingleKey.fromPrivateKey(OWNER) }],
        });
        const signed = await signCustodyGraph({
            owner: "taxi",
            expected,
            partial: owned,
            bindings: [{ inputIndex: 0, identity: SingleKey.fromPrivateKey(TAXI) }],
        });
        expect(() =>
            prepareCustodySubmission({
                expected,
                partial: signed,
                ownerKeys: { taxi: [hex.encode(key(TAXI))], owner: [hex.encode(key(OWNER))] },
            }),
        ).not.toThrow();
    });

    it("refuses a Taxi that signs for the owner's coin", async () => {
        await expect(
            signCustodyGraph({
                owner: "taxi",
                expected: release(),
                bindings: [{ inputIndex: 1, identity: SingleKey.fromPrivateKey(TAXI) }],
            }),
        ).rejects.toThrow();
    });
});
