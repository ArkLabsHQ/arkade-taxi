import { describe, expect, it } from "vitest";
import { CSVMultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import { p2tr, TAPROOT_UNSPENDABLE_KEY, taprootListToTree } from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { DustCovenantScript, Leaf } from "../src/vtxo";
import { compileDustCovenant } from "../src/artifact";
import type { DustCovenantParams } from "../src/params";

// Real curve points. computeArkadeScriptPublicKey lifts the operator key to do
// point addition, so 32 arbitrary bytes fail with "cannot find square root".
const key = (fill: number) => schnorr.getPublicKey(new Uint8Array(32).fill(fill));

const params = (): DustCovenantParams => ({
    receiverKey: key(1),
    senderKey: key(2),
    operatorKey: key(3),
    operatorSignerKey: key(6),
    exitDelay: { value: 86_016n, type: "seconds" },
    dust: 330n,
    topup: 330n,
    locktime: 1_800_000_000n,
});

const opts = (p: DustCovenantParams = params()) => ({
    serverKey: key(4),
    params: p,
    vtxoMinAmount: 10n,
});

describe("DustCovenantScript", () => {
    it("builds six leaves from params with no version field, renew at leaf 4", () => {
        const s = new DustCovenantScript(opts());
        expect(s.scripts).toHaveLength(6);
        expect(s.scripts[Leaf.Renew]).toEqual(
            compileDustCovenant(params(), key(4)).functionByName("renew")!.leafScript,
        );
    });

    it("has its leaves in the order that fixes the merkle root", () => {
        expect(Leaf.Recycle).toBe(0);
        expect(Leaf.Recovery).toBe(3);
        expect(Leaf.Renew).toBe(4);
        expect(Leaf.Exit).toBe(5);
    });

    it("is deterministic for the same parameters", () => {
        expect(new DustCovenantScript(opts()).pkScript).toEqual(
            new DustCovenantScript(opts()).pkScript,
        );
    });

    it("changes the address when any parameter changes", () => {
        const a = new DustCovenantScript(opts()).pkScript;
        const b = new DustCovenantScript({
            ...opts(),
            params: { ...params(), dust: 300n, topup: 300n },
        }).pkScript;
        expect(a).not.toEqual(b);
    });

    it("derives a bech32m Arkade address", () => {
        const s = new DustCovenantScript(opts());
        expect(s.address("ark", key(4)).encode()).toMatch(/^ark1/);
    });
});

// The mode is committed to by the claim scripts, not merely by policy.
describe("claim mode is committed to by the tree", () => {
    const legacy = new DustCovenantScript(opts());
    const recycleOnly = new DustCovenantScript(opts({ ...params(), claimMode: "recycle" }));
    const purchaseOnly = new DustCovenantScript(opts({ ...params(), claimMode: "purchase" }));

    it("rebuilds the absent-mode tree byte-identically from the same params", () => {
        expect(legacy.pkScript).toEqual(new DustCovenantScript(opts()).pkScript);
        expect(legacy.scripts).toEqual(new DustCovenantScript(opts()).scripts);
    });

    it("keeps all six leaf indexes in place for every mode", () => {
        for (const script of [legacy, recycleOnly, purchaseOnly]) {
            expect(script.scripts).toHaveLength(6);
            expect(Leaf.Recycle).toBe(0);
            expect(Leaf.Purchase).toBe(1);
            expect(Leaf.RefundSender).toBe(2);
            expect(Leaf.Recovery).toBe(3);
            expect(Leaf.Renew).toBe(4);
            expect(Leaf.Exit).toBe(5);
        }
    });

    it("derives a different address once a mode is committed", () => {
        expect(recycleOnly.pkScript).not.toEqual(legacy.pkScript);
        expect(purchaseOnly.pkScript).not.toEqual(legacy.pkScript);
        expect(purchaseOnly.pkScript).not.toEqual(recycleOnly.pkScript);
    });

    it("leaves the unconstrained leaves untouched", () => {
        for (const moded of [recycleOnly, purchaseOnly])
            for (const leaf of [Leaf.RefundSender, Leaf.Recovery, Leaf.Renew, Leaf.Exit])
                expect(moded.scripts[leaf]).toEqual(legacy.scripts[leaf]);
    });

    it("changes both claim leaves, since both scripts read the mode", () => {
        for (const moded of [recycleOnly, purchaseOnly])
            for (const leaf of [Leaf.Recycle, Leaf.Purchase])
                expect(moded.scripts[leaf]).not.toEqual(legacy.scripts[leaf]);
    });
});

describe("unilateral exit leaf", () => {
    const script = () => new DustCovenantScript(opts());

    it("locks the exit to sender and operator signer at the configured delay", () => {
        const closure = CSVMultisigTapscript.decode(script().scripts[Leaf.Exit]);
        expect(closure.params.pubkeys).toEqual([key(2), key(6)]);
        expect(closure.params.timelock).toEqual({ value: 86_016n, type: "seconds" });
    });

    it("exposes exactly one exit path to the SDK", () => {
        expect(script().exitPaths()).toHaveLength(1);
    });

    it("moves the address when either exit param changes", () => {
        const base = script().pkScript;
        expect(
            new DustCovenantScript(opts({ ...params(), operatorSignerKey: key(7) })).pkScript,
        ).not.toEqual(base);
        expect(
            new DustCovenantScript(
                opts({ ...params(), exitDelay: { value: 1024n, type: "seconds" } }),
            ).pkScript,
        ).not.toEqual(base);
    });
});

// VtxoScript uses btcd's AssembleTaprootScriptTree. @scure/btc-signer's default
// taprootListToTree is a Huffman builder, and the two agree only at some leaf
// counts: at 4 and at the covenant's 6, but not at 5. Measured, not derived —
// so a leaf added or removed has to be re-measured here, not reasoned about.
describe("taptree assembly", () => {
    // Tapscript leaves, not scriptPubKeys: <32-byte key> OP_CHECKSIG.
    const leaves = (n: number) =>
        Array.from({ length: n }, (_, i) => new Uint8Array([0x20, ...key(i + 1), 0xac]));

    const huffman = (scripts: Uint8Array[]) =>
        p2tr(
            TAPROOT_UNSPENDABLE_KEY,
            taprootListToTree(scripts.map((script) => ({ script, leafVersion: 0xc0 }))),
            undefined,
            true,
        ).script;

    it.each([
        [4, true],
        [5, false],
        [6, true],
    ])("at %i leaves, agreement with the Huffman builder is %s", (n, agrees) => {
        const same = new VtxoScript(leaves(n)).pkScript;
        if (agrees) expect(same).toEqual(huffman(leaves(n)));
        else expect(same).not.toEqual(huffman(leaves(n)));
    });
});
