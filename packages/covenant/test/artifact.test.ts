import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
    CLTVMultisigTapscript,
    CSVMultisigTapscript,
    MultisigTapscript,
    arkade,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { DustCovenantScript, Leaf } from "../src/vtxo";
import { DUST_COVENANT_ARTIFACT, dustCovenantArgs } from "../src/artifact";
import type { DustCovenantParams } from "../src/params";

const key = (fill: number) => schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const SERVER = key(4);

const params = (over: Partial<DustCovenantParams> = {}): DustCovenantParams => ({
    receiverKey: key(1),
    senderKey: key(2),
    operatorKey: key(3),
    operatorSignerKey: key(6),
    exitDelay: { value: 86_016n, type: "seconds" },
    dust: 330n,
    topup: 330n,
    locktime: 1_800_000_000n,
    ...over,
});

const opts = (p: DustCovenantParams = params()) => ({
    serverKey: SERVER,
    params: p,
    vtxoMinAmount: 330n,
});

const asset = { txid: new Uint8Array(32).fill(0x11), groupIndex: 0 };

const SHAPES: Record<string, DustCovenantParams> = {
    btc: params(),
    "btc-payment": params({ paymentSats: 100n }),
    asset: params({ assetId: asset }),
    "sats-fare": params({
        assetId: asset,
        claimMode: "recycle",
        recoveryRecipient: "receiver",
        receiverFare: { currency: "sats", units: 7n },
    }),
    "asset-fare": params({
        assetId: asset,
        claimMode: "recycle",
        recoveryRecipient: "receiver",
        receiverFare: { currency: "asset", units: 9n },
    }),
};

const compile = (p: DustCovenantParams) =>
    new arkade.ArkadeProgramScript(
        arkade.programFromArtifact(DUST_COVENANT_ARTIFACT, { singleOperatorKey: true }),
        { ...dustCovenantArgs(p), operatorKey: SERVER },
        { operatorKey: SERVER },
    );

const tweaked = (script: Uint8Array) => arkade.computeArkadeScriptPublicKey(SERVER, script);

describe("the covenant is compiled from Arkade source", () => {
    const onDisk = JSON.parse(
        readFileSync(resolve(import.meta.dirname, "../contracts/dust_covenant.json"), "utf8"),
    );

    it("builds the module the covenant uses from the committed artifact", () => {
        expect(DUST_COVENANT_ARTIFACT.contractName).toBe("DustCovenant");
        expect(DUST_COVENANT_ARTIFACT.contractName).toBe(onDisk.contractName);
        expect(DUST_COVENANT_ARTIFACT.constructorInputs).toEqual(onDisk.constructorInputs);
        expect(DUST_COVENANT_ARTIFACT.functions).toEqual(onDisk.functions);
    });

    it("carries the compiler and source that produced it", () => {
        expect(onDisk.compiler).toMatchObject({ name: "arkadec", version: "0.1.1" });
        expect(onDisk.source.entry).toBe("dust_covenant.ark");
        // A wall-clock stamp would break the committed-diff gate on every run.
        expect(onDisk).not.toHaveProperty("updatedAt");
    });

    it("declares the covenant groups in leaf order, then the exit as plain tapscript", () => {
        expect(DUST_COVENANT_ARTIFACT.functions.map((f) => f.name)).toEqual([
            "recycle",
            "purchase",
            "repayRefund",
            "reclaimWhole",
            "renew",
            "exit",
        ]);
        for (const group of DUST_COVENANT_ARTIFACT.functions)
            expect(group.arkade !== undefined, group.name).toBe(group.name !== "exit");
    });

    it("keeps six leaves in the artifact's order, Renew before Exit, for every covenant shape", () => {
        for (const [name, p] of Object.entries(SHAPES)) {
            const s = new DustCovenantScript(opts(p));
            expect(s.scripts, name).toHaveLength(6);
            expect(hex.encode(s.pkScript), name).toBe(hex.encode(compile(p).pkScript));
        }
        expect(Leaf.Renew).toBe(4);
        expect(Leaf.Exit).toBe(5);
    });

    it("takes every leaf from the artifact, the exit byte-identical to the hand-built one", () => {
        for (const [name, p] of Object.entries(SHAPES)) {
            const s = new DustCovenantScript(opts(p));
            const c = compile(p);
            for (const [leaf, fn] of [
                [Leaf.Recycle, "recycle"],
                [Leaf.Purchase, "purchase"],
                [Leaf.RefundSender, "repayRefund"],
                [Leaf.Recovery, "reclaimWhole"],
                [Leaf.Renew, "renew"],
                [Leaf.Exit, "exit"],
            ] as const)
                expect(hex.encode(s.scripts[leaf]), `${name}/${fn}`).toBe(
                    hex.encode(c.functionByName(fn)!.leafScript),
                );
            expect(s.scripts[Leaf.Exit]).toEqual(
                CSVMultisigTapscript.encode({
                    timelock: p.exitDelay,
                    pubkeys: [p.senderKey, p.operatorSignerKey],
                }).script,
            );
        }
    });

    it("names arkd's key, tweaked by the leaf's own script, beside the sender's or the Taxi's", () => {
        for (const [name, p] of Object.entries(SHAPES)) {
            const s = new DustCovenantScript(opts(p));
            const keys = (leaf: Leaf) =>
                MultisigTapscript.decode(s.scripts[leaf]).params.pubkeys.map((k) => hex.encode(k));
            expect(keys(Leaf.Recycle), name).toEqual([hex.encode(tweaked(s.covenant.recycle))]);
            expect(keys(Leaf.Purchase), name).toEqual([hex.encode(tweaked(s.covenant.purchase))]);
            expect(keys(Leaf.RefundSender), name).toEqual([
                hex.encode(p.senderKey),
                hex.encode(tweaked(s.covenant.refund)),
            ]);
            expect(keys(Leaf.Renew), name).toEqual([hex.encode(tweaked(s.covenant.renew))]);
            const reclaim = CLTVMultisigTapscript.decode(s.scripts[Leaf.Recovery]).params;
            expect(reclaim.absoluteTimelock, name).toBe(p.locktime);
            expect(
                reclaim.pubkeys.map((k) => hex.encode(k)),
                name,
            ).toEqual([hex.encode(p.operatorSignerKey), hex.encode(tweaked(s.covenant.reclaim))]);
            for (const leaf of s.scripts)
                expect(hex.encode(leaf), name).not.toContain(hex.encode(SERVER));
        }
    });

    it("names the Taxi's key taxiSignerKey on both leaves it signs", () => {
        const asm = (fn: string) =>
            DUST_COVENANT_ARTIFACT.functions.find((f) => f.name === fn)!.leaves[0]!.asm;
        expect(asm("reclaimWhole")).toEqual([
            "<locktime>",
            "OP_CHECKLOCKTIMEVERIFY",
            "OP_DROP",
            "<taxiSignerKey>",
            "OP_CHECKSIGVERIFY",
            "<OPERATOR_KEY:reclaimWhole>",
            "OP_CHECKSIG",
        ]);
        expect(asm("exit")).toContain("<taxiSignerKey>");
        expect(DUST_COVENANT_ARTIFACT.constructorInputs.map((i) => i.name)).not.toContain(
            "taxiExitKey",
        );
    });

    it("moves only the reclaim leaf from the two-step artifact", () => {
        const all = Object.values(SHAPES).map((p) => new DustCovenantScript(opts(p)));
        const digest = (parts: Uint8Array[]) =>
            parts.reduce((h, part) => h.update(part), createHash("sha256")).digest("hex");
        const leaves = [Leaf.Recycle, Leaf.Purchase, Leaf.RefundSender, Leaf.Renew, Leaf.Exit];
        expect(leaves.map((leaf) => digest(all.map((s) => s.scripts[leaf]!)))).toEqual([
            "b8cbaa83f99c47afc0026a12059872a08d3c9f7a2e6291ad751c04782d5599b9",
            "408afa5a6950d642e662178e1eccb4060770bdabed02eab41fee6f1a04b970ff",
            "bf13bf2e8740af474661abfd08f7d53ca68c6687d3bcf6d2c35ce86145de199b",
            "7654c7d02a5d2a9240f1b307fc274abb74b82e843d19df251418cdda89825ec7",
            "7d5038bbdab30e6c34b15cce463f387d0b24ce8f20ea0b5f3797c825e13360fc",
        ]);
        const bodies = ["recycle", "purchase", "refund", "reclaim", "renew"] as const;
        expect(bodies.map((body) => digest(all.map((s) => s.covenant[body])))).toEqual([
            "76972e43f7a2434a8f98872fcc11f31d79c59091b197a12025e5cdf251959373",
            "14c77ac5ee203793fadeda72b62f7a9e99da5a752da38b92fa2aff070f24f639",
            "c2a6adfe3154396719ad9cd6a572ed0ff878ee486cb341afb35245b435e9789b",
            "2cd520c255cd34b97f361f92c5b91a40e7aac41bc271fefbb115a7a0744e2c72",
            "0ee01e60ee09f09f222bd6ea4fec7f22be2b788580a7d7968db3c1ef9cc16972",
        ]);
    });

    it("reveals the four other covenant scripts on every covenant spend", () => {
        const s = new DustCovenantScript(opts());
        const hashes = {
            [Leaf.Recycle]: s.covenant.recycle,
            [Leaf.Purchase]: s.covenant.purchase,
            [Leaf.RefundSender]: s.covenant.refund,
            [Leaf.Recovery]: s.covenant.reclaim,
            [Leaf.Renew]: s.covenant.renew,
        };
        for (const [leaf, script] of Object.entries(hashes)) {
            const others = Object.entries(hashes)
                .filter(([other]) => other !== leaf)
                .map(([, other]) => hex.encode(arkade.arkadeScriptHash(other)))
                .sort();
            const revealed = s.operatorKeyTweaks(Number(leaf) as Leaf).map((h) => hex.encode(h));
            expect(revealed.sort(), String(leaf)).toEqual(others);
            expect(revealed).not.toContain(hex.encode(arkade.arkadeScriptHash(script)));
        }
    });

    it("exposes all five covenant scripts, resolved from the artifact", () => {
        for (const [name, p] of Object.entries(SHAPES)) {
            const s = new DustCovenantScript(opts(p));
            const c = compile(p);
            expect(Object.keys(s.covenant).sort(), name).toEqual([
                "purchase",
                "reclaim",
                "recycle",
                "refund",
                "renew",
            ]);
            expect(hex.encode(s.covenant.refund)).toBe(
                hex.encode(c.functionByName("repayRefund")!.arkadeScript!),
            );
            expect(hex.encode(s.covenant.reclaim!)).toBe(
                hex.encode(c.functionByName("reclaimWhole")!.arkadeScript!),
            );
            expect(hex.encode(s.covenant.renew!)).toBe(
                hex.encode(c.functionByName("renew")!.arkadeScript!),
            );
        }
    });

    it("commits the asset branch to the address", () => {
        expect(new DustCovenantScript(opts(SHAPES.asset!)).pkScript).not.toEqual(
            new DustCovenantScript(opts(SHAPES.btc!)).pkScript,
        );
        expect(new DustCovenantScript(opts(SHAPES["asset-fare"]!)).pkScript).not.toEqual(
            new DustCovenantScript(opts(SHAPES["sats-fare"]!)).pkScript,
        );
    });

    it("commits the claim mode to both claim scripts, and nothing else", () => {
        const open = new DustCovenantScript(opts(params({ assetId: asset })));
        const moded = (["recycle", "purchase"] as const).map(
            (mode) => new DustCovenantScript(opts(params({ assetId: asset, claimMode: mode }))),
        );
        for (const s of moded) {
            expect(s.scripts).toHaveLength(6);
            expect(s.covenant.recycle).not.toEqual(open.covenant.recycle);
            expect(s.covenant.purchase).not.toEqual(open.covenant.purchase);
            for (const leaf of [Leaf.RefundSender, Leaf.Recovery, Leaf.Exit])
                expect(s.scripts[leaf]).toEqual(open.scripts[leaf]);
        }
        expect(moded[0]!.covenant.recycle).not.toEqual(moded[1]!.covenant.recycle);
    });

    it("is deterministic and moves the address with every bound param", () => {
        expect(new DustCovenantScript(opts()).pkScript).toEqual(
            new DustCovenantScript(opts()).pkScript,
        );
        for (const over of [
            { dust: 400n, topup: 400n },
            { locktime: 1_900_000_000n },
            { receiverKey: key(9) },
        ] as Partial<DustCovenantParams>[]) {
            expect(new DustCovenantScript(opts(params(over))).pkScript).not.toEqual(
                new DustCovenantScript(opts()).pkScript,
            );
        }
        expect(new DustCovenantScript({ ...opts(), serverKey: key(8) }).pkScript).not.toEqual(
            new DustCovenantScript(opts()).pkScript,
        );
    });

    it("does not bind paymentSats, which no covenant leaf reads", () => {
        expect(new DustCovenantScript(opts(params({ paymentSats: 100n }))).pkScript).toEqual(
            new DustCovenantScript(opts()).pkScript,
        );
    });
});
