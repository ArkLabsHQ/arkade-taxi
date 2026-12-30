import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";
import { SigHash } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import {
    ArkAddress,
    Extension,
    P2A,
    MultisigTapscript,
    SingleKey,
    Transaction,
    VtxoScript,
    VtxoTaprootTree,
    arkade,
    asset,
    scriptFromTapLeafScript,
    setArkPsbtField,
    type ExtendedVirtualCoin,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { DustCovenantScript } from "@arkade-taxi/covenant";
import { openStore, type ReceiveQuote } from "@arkade-taxi/db";
import { assertFillGraph, type FillGraphArgs } from "../src/fills";
import { assertForeignInput } from "../src/arkade/fillForeignInputs";
import type { ServiceError } from "../src/errors";
import { strangerKey, runtimeSafety, serverUnroll } from "./fixtures";
import { WANTED_ASSET } from "./jointFillFixtures";
import { asIndexed } from "./graphFixtures";
import { receiverPaidFill, solverPrivkey } from "./realFillFixtures";

const state = vi.hoisted(() => ({
    contractVtxos: [] as unknown[],
    prevTxs: new Map<string, string>(),
    serverKey: "",
    checkpoint: "",
}));

vi.mock("@arkade-os/sdk", async (importOriginal) => {
    const mod = await importOriginal<typeof import("@arkade-os/sdk")>();
    const mocked = {
        ...mod,
        RestArkProvider: class {
            async getInfo() {
                return {
                    signerPubkey: `02${state.serverKey}`,
                    checkpointTapscript: state.checkpoint,
                    network: "regtest",
                };
            }
        },
        RestIndexerProvider: class {
            async getVtxos() {
                return { vtxos: state.contractVtxos };
            }
            async getVirtualTxs(txids: string[]) {
                return {
                    txs: txids
                        .map((t) => state.prevTxs.get(t))
                        .filter((p): p is string => p !== undefined),
                };
            }
        },
    };
    return { ...mocked, RestOperatorProvider: mocked.RestArkProvider };
});

const txOf = (psbt: string): Transaction => Transaction.fromPSBT(base64.decode(psbt));
const psbtOf = (tx: Transaction): string => base64.encode(tx.toPSBT());
const point = (o: { txid: string; vout: number }): string => `${o.txid}:${o.vout}`;
const same = (a: Uint8Array, b: Uint8Array): boolean => hex.encode(a) === hex.encode(b);

/** A copy with one input repointed, so a rebuilt checkpoint keeps its arkTx edge. */
const repointArkInput = (arkTx: Transaction, index: number, txid: string): Transaction => {
    const out = new Transaction({ version: 3, lockTime: 0 });
    for (let i = 0; i < arkTx.inputsLength; i++) {
        const input = arkTx.getInput(i);
        out.addInput({
            ...input,
            tapScriptSig: undefined,
            ...(i === index ? { txid: hex.decode(txid) } : {}),
        });
    }
    for (let i = 0; i < arkTx.outputsLength; i++) out.addOutput(arkTx.getOutput(i));
    return out;
};

/** The checkpoint the Taxi accepts for one of its coins, or a chosen deviation. */
const taxiCheckpoint = (coin: ExtendedVirtualCoin, outputScript?: Uint8Array): Transaction => {
    const leaf = scriptFromTapLeafScript(coin.forfeitTapLeafScript);
    const tree = new VtxoScript([serverUnroll.script, leaf]);
    const cp = new Transaction({ version: 3, lockTime: 0 });
    cp.addInput({
        txid: coin.txid,
        index: coin.vout,
        witnessUtxo: {
            script: VtxoScript.decode(coin.tapTree).pkScript,
            amount: BigInt(coin.value),
        },
        tapLeafScript: [coin.forfeitTapLeafScript],
    });
    setArkPsbtField(cp, 0, VtxoTaprootTree, coin.tapTree);
    cp.addOutput({ amount: BigInt(coin.value), script: outputScript ?? tree.pkScript });
    cp.addOutput(P2A);
    return cp;
};

const packetOf = (arkTx: Transaction): asset.Packet => {
    const found = Extension.fromTx(arkTx).getAssetPacket();
    if (!found) throw new Error("fixture graph carries no asset packet");
    return found;
};

/** Swaps the asset packet for `next`, keeping every other packet in place. */
const withPacket = (arkTx: Transaction, next: asset.Packet): Transaction => {
    const packets = Extension.fromTx(arkTx)
        .getPackets()
        .map((packet) => (packet.type() === asset.Packet.PACKET_TYPE ? next : packet));
    const replacement = Extension.create([...packets]).txOut();
    const out = new Transaction({ version: 3, lockTime: 0 });
    for (let i = 0; i < arkTx.inputsLength; i++)
        out.addInput({ ...arkTx.getInput(i), tapScriptSig: undefined });
    for (let i = 0; i < arkTx.outputsLength; i++) {
        const output = arkTx.getOutput(i);
        out.addOutput(output.script && Extension.isExtension(output.script) ? replacement : output);
    }
    return out;
};

/** Appends a value output after the last one, so no existing vout shifts and
 * the extension and the trailing anchor keep their relative places. */
const appendValueOutput = (
    arkTx: Transaction,
    output: { script: Uint8Array; amount: bigint },
): { tx: Transaction; vout: number } => {
    const out = new Transaction({ version: 3, lockTime: 0 });
    for (let i = 0; i < arkTx.inputsLength; i++)
        out.addInput({ ...arkTx.getInput(i), tapScriptSig: undefined });
    const tail: ReturnType<Transaction["getOutput"]>[] = [];
    for (let i = 0; i < arkTx.outputsLength; i++) {
        const existing = arkTx.getOutput(i);
        const reserved =
            (existing.script && Extension.isExtension(existing.script)) ||
            i === arkTx.outputsLength - 1;
        if (reserved) tail.push(existing);
        else out.addOutput(existing);
    }
    const vout = out.outputsLength;
    out.addOutput(output);
    for (const existing of tail) out.addOutput(existing);
    return { tx: out, vout };
};

const regroup = (
    group: asset.AssetGroup,
    over: { inputs?: asset.AssetInput[]; outputs?: asset.AssetOutput[] },
): asset.Packet =>
    asset.Packet.create([
        asset.AssetGroup.create(
            group.assetId,
            group.controlAsset,
            over.inputs ?? group.inputs,
            over.outputs ?? group.outputs,
            [],
        ),
    ]);

const SOMEONE_ELSE = hex.decode(`5120${"7c".repeat(32)}`);

interface Fixture {
    args: FillGraphArgs;
    taxiIndex: number;
    foreignIndex: number;
    changeVout: number;
    solverVout: number;
    operatorCoin: ExtendedVirtualCoin;
    quote: ReceiveQuote;
}

let fixture: Fixture;

beforeAll(async () => {
    const fill = receiverPaidFill(state);
    try {
        const quoted = await fill.buildGraph();
        const owners = quoted.graph.inputs.map((input) => input.owner);
        const operatorScript = new ArkAddress(
            fill.cfg.serverPubkey,
            fill.cfg.operatorKey,
            fill.cfg.addressHrp,
        ).pkScript;
        const change = quoted.graph.outputs.find((o) =>
            same(hex.decode(o.script), operatorScript),
        )!;
        const solver = quoted.graph.outputs.find(
            (o) => o.vout !== 0 && !same(hex.decode(o.script), operatorScript),
        )!;
        const safety = runtimeSafety();
        const quote = fill.quotes.get(fill.quoteId)!;
        fixture = {
            taxiIndex: owners.indexOf("sponsor"),
            foreignIndex: owners.indexOf("solver"),
            changeVout: change.vout,
            solverVout: solver.vout,
            operatorCoin: fill.operatorCoin,
            quote,
            args: {
                graph: { arkTx: quoted.graph.arkTx, checkpoints: quoted.graph.checkpoints },
                taxiInputIndexes: [owners.indexOf("sponsor")],
                covenantOutputIndex: 0,
                assetUnits: 5n,
                quote,
                operatorScript,
                observed: new Map<string, VirtualCoin>(
                    [fill.operatorCoin, fill.deposit, fill.solver].map((coin) => [
                        point(coin),
                        asIndexed(coin),
                    ]),
                ),
                serverUnroll,
                limits: { vtxoMaxAmount: 10_000_000n },
                dust: fill.cfg.dust,
                vtxoMinAmount: fill.cfg.vtxoMinAmount,
                serverKey: fill.cfg.serverPubkey,
                clock: {
                    height: Number(safety.chainHeight),
                    timestamp: new Date(Number(safety.chainTime) * 1000),
                },
            },
        };
    } finally {
        fill.db.close();
    }
});

const refused = (over: Partial<FillGraphArgs>): ServiceError => {
    try {
        assertFillGraph({ ...fixture.args, ...over });
    } catch (thrown) {
        return thrown as ServiceError;
    }
    throw new Error("assertFillGraph accepted a graph it must refuse");
};

/** `over` applied to the arkTx, re-encoded back into the graph. */
const mutated = (mutate: (arkTx: Transaction) => Transaction): Partial<FillGraphArgs> => {
    const tx = txOf(fixture.args.graph.arkTx);
    for (let i = 0; i < tx.inputsLength; i++) tx.updateInput(i, { tapScriptSig: undefined });
    return { graph: { ...fixture.args.graph, arkTx: psbtOf(mutate(tx)) } };
};

const observedWith = (index: number, over: Partial<VirtualCoin>): Partial<FillGraphArgs> => {
    const observed = new Map(fixture.args.observed);
    const input = txOf(fixture.args.graph.checkpoints[index]!).getInput(0);
    const key = `${hex.encode(input.txid!)}:${input.index}`;
    observed.set(key, { ...observed.get(key)!, ...over });
    return { observed };
};

describe("assertFillGraph against the graph today's builder emits", () => {
    it("also funds a plain asset transfer with no offer, Taxi first and the covenant last", async () => {
        const { args, taxiIndex, foreignIndex, changeVout, solverVout } = fixture;
        const source = txOf(args.graph.arkTx);
        const transfer = new Transaction({ version: 3, lockTime: 0 });
        const indexes = [taxiIndex, foreignIndex];
        for (const i of indexes)
            transfer.addInput({ ...source.getInput(i), tapScriptSig: undefined });
        const change = source.getOutput(changeVout);
        const covenant = source.getOutput(args.covenantOutputIndex);
        const total = indexes.reduce((sum, i) => sum + source.getInput(i).witnessUtxo!.amount, 0n);
        transfer.addOutput(change);
        transfer.addOutput({
            script: source.getOutput(solverVout).script!,
            amount: total - change.amount! - covenant.amount! - P2A.amount,
        });
        transfer.addOutput(covenant);
        const assetPacket = regroup(packetOf(source).groups[0]!, {
            inputs: [asset.AssetInput.create(1, 5n)],
            outputs: [asset.AssetOutput.create(2, 5n)],
        });
        transfer.addOutput(Extension.create([assetPacket]).txOut());
        transfer.addOutput(P2A);
        const signed = await SingleKey.fromPrivateKey(solverPrivkey).sign(transfer, [1]);
        const request = {
            ...args,
            graph: {
                arkTx: psbtOf(signed),
                checkpoints: indexes.map((i) => args.graph.checkpoints[i]!),
            },
            taxiInputIndexes: [0],
            covenantOutputIndex: 2,
        };
        expect(() => assertFillGraph(request)).not.toThrow();
        expect(refused({ ...request, covenantOutputIndex: 1 }).code).toBe(
            "fill_covenant_output_mismatch",
        );
    });

    it.each([
        { version: 2, lockTime: 0 },
        { version: 3, lockTime: 1 },
    ])("refuses an unsupported Ark transaction $version/$lockTime", (options) => {
        expect(
            refused(
                mutated((tx) => {
                    const replacement = new Transaction(options);
                    for (let i = 0; i < tx.inputsLength; i++) replacement.addInput(tx.getInput(i));
                    for (let i = 0; i < tx.outputsLength; i++)
                        replacement.addOutput(tx.getOutput(i));
                    return replacement;
                }),
            ).code,
        ).toBe("fill_graph_invalid");
    });

    it("refuses an unsupported Ark sequence", () => {
        expect(
            refused(
                mutated((tx) => {
                    tx.updateInput(fixture.foreignIndex, { sequence: 1 });
                    return tx;
                }),
            ).code,
        ).toBe("fill_graph_invalid");
    });

    it("refuses a Bitcoin imbalance even when the Taxi payout is exact", () => {
        expect(
            refused(
                mutated((tx) => {
                    tx.updateOutput(fixture.solverVout, {
                        amount: tx.getOutput(fixture.solverVout).amount! + 1n,
                    });
                    return tx;
                }),
            ).code,
        ).toBe("fill_sats_not_conserved");
    });
    it.each(["ark", "checkpoint"])("refuses a missing caller signature on %s", (side) => {
        const ark = txOf(fixture.args.graph.arkTx);
        const checkpoints = [...fixture.args.graph.checkpoints];
        const cp = txOf(checkpoints[fixture.foreignIndex]!);
        (side === "ark" ? ark : cp).updateInput(side === "ark" ? fixture.foreignIndex : 0, {
            tapScriptSig: undefined,
        });
        checkpoints[fixture.foreignIndex] = psbtOf(cp);
        expect(refused({ graph: { arkTx: psbtOf(ark), checkpoints } }).code).toBe(
            "fill_foreign_signature_invalid",
        );
    });

    it("refuses a foreign witness amount that differs from observation", () => {
        expect(refused(observedWith(fixture.foreignIndex, { value: 1001 })).code).toBe(
            "fill_sats_not_conserved",
        );
    });

    it("refuses asset input units that exist only in the packet", () => {
        expect(refused(observedWith(fixture.foreignIndex, { assets: [] })).code).toBe(
            "fill_asset_not_conserved",
        );
    });

    it("refuses an intent reference masquerading as a local asset input", () => {
        expect(
            refused(
                mutated((tx) => {
                    const group = packetOf(tx).groups[0]!;
                    return withPacket(
                        tx,
                        regroup(group, {
                            inputs: [
                                asset.AssetInput.createIntent(
                                    "12".repeat(32),
                                    fixture.foreignIndex,
                                    5n,
                                ),
                            ],
                        }),
                    );
                }),
            ).code,
        ).toBe("fill_asset_not_conserved");
    });

    it("refuses a second extension output", () => {
        expect(
            refused(
                mutated((tx) => {
                    const output = Array.from({ length: tx.outputsLength }, (_, i) =>
                        tx.getOutput(i),
                    ).find((o) => o.script && Extension.isExtension(o.script))!;
                    tx.addOutput(output);
                    return tx;
                }),
            ).code,
        ).toBe("fill_graph_invalid");
    });

    it("refuses a funded extension output", () => {
        expect(
            refused(
                mutated((tx) => {
                    for (let i = 0; i < tx.outputsLength; i++)
                        if (Extension.isExtension(tx.getOutput(i).script!))
                            tx.updateOutput(i, { amount: 1n });
                    return tx;
                }),
            ).code,
        ).toBe("fill_graph_invalid");
    });

    it("refuses repeated source outpoints even with different input indexes", () => {
        const checkpoints = [...fixture.args.graph.checkpoints];
        checkpoints[fixture.foreignIndex] = checkpoints[fixture.taxiIndex]!;
        const ark = repointArkInput(
            txOf(fixture.args.graph.arkTx),
            fixture.foreignIndex,
            txOf(checkpoints[fixture.foreignIndex]!).id,
        );
        expect(refused({ graph: { arkTx: psbtOf(ark), checkpoints } }).code).toBe(
            "fill_graph_invalid",
        );
    });

    it.each(["signature", "leaf", "control block", "witness script"])(
        "refuses invalid foreign %s",
        (kind) => {
            const ark = RawPSBTV0.decode(base64.decode(fixture.args.graph.arkTx));
            const input = ark.inputs[fixture.foreignIndex]!;
            const signatures = input.tapScriptSig!;
            delete input.tapScriptSig;
            if (kind === "signature" || kind === "leaf") {
                const [data, signature] = signatures[0]!;
                input.tapScriptSig = [
                    [
                        { ...data, ...(kind === "leaf" ? { leafHash: new Uint8Array(32) } : {}) },
                        kind === "signature" ? new Uint8Array(64) : signature,
                    ],
                ];
            } else if (kind === "control block") {
                input.tapLeafScript![0]![0].internalKey = new Uint8Array(32);
            } else input.witnessUtxo!.script = SOMEONE_ELSE;
            expect(
                refused({
                    graph: { ...fixture.args.graph, arkTx: base64.encode(RawPSBTV0.encode(ark)) },
                }).code,
            ).toBe(
                kind === "signature" || kind === "leaf"
                    ? "fill_foreign_signature_invalid"
                    : "fill_graph_invalid",
            );
        },
    );

    it("refuses an observed asset omitted from the packet", () => {
        const current = fixture.args.observed.get(
            point({
                txid: hex.encode(
                    txOf(fixture.args.graph.checkpoints[fixture.foreignIndex]!).getInput(0).txid!,
                ),
                vout: txOf(fixture.args.graph.checkpoints[fixture.foreignIndex]!).getInput(0)
                    .index!,
            }),
        )!;
        expect(
            refused(
                observedWith(fixture.foreignIndex, {
                    assets: [
                        ...(current.assets ?? []),
                        {
                            assetId: asset.AssetId.create("88".repeat(32), 0).toString(),
                            amount: 1n,
                        },
                    ],
                }),
            ).code,
        ).toBe("fill_asset_not_conserved");
    });

    it.each(["amount", "script", "control block"])(
        "binds the foreign source %s to observation",
        (kind) => {
            const checkpoints = [...fixture.args.graph.checkpoints];
            const cp = RawPSBTV0.decode(base64.decode(checkpoints[fixture.foreignIndex]!));
            const input = cp.inputs[0]!;
            delete input.tapScriptSig;
            if (kind === "control block")
                input.tapLeafScript![0]![0].internalKey = new Uint8Array(32);
            else if (kind === "amount") input.witnessUtxo!.amount += 1n;
            else input.witnessUtxo!.script = SOMEONE_ELSE;
            checkpoints[fixture.foreignIndex] = base64.encode(RawPSBTV0.encode(cp));
            expect(refused({ graph: { ...fixture.args.graph, checkpoints } }).code).toBe(
                kind === "amount" ? "fill_foreign_input_invalid" : "fill_graph_invalid",
            );
        },
    );

    it("requires every caller key in an all-of leaf, without pinning a solver identity", async () => {
        const first = SingleKey.fromPrivateKey(new Uint8Array(32).fill(30));
        const second = SingleKey.fromPrivateKey(new Uint8Array(32).fill(31));
        const leaf = MultisigTapscript.encode({
            pubkeys: [
                fixture.args.serverKey,
                await first.xOnlyPublicKey(),
                await second.xOnlyPublicKey(),
            ],
        }).script;
        const source = new VtxoScript([leaf]);
        const next = new VtxoScript([serverUnroll.script, leaf]);
        const coin = {
            ...fixture.args.observed.values().next().value!,
            value: 1000,
            script: hex.encode(source.pkScript),
        };
        const cp = new Transaction({ version: 3, lockTime: 0 });
        cp.addInput({
            txid: coin.txid,
            index: coin.vout,
            witnessUtxo: { amount: 1000n, script: source.pkScript },
            tapLeafScript: source.leaves,
        });
        setArkPsbtField(cp, 0, VtxoTaprootTree, source.encode());
        cp.addOutput({ amount: 1000n, script: next.pkScript });
        cp.addOutput(P2A);
        const ark = new Transaction({ version: 3, lockTime: 0 });
        ark.addInput({
            txid: cp.id,
            index: 0,
            witnessUtxo: { amount: cp.getOutput(0).amount!, script: cp.getOutput(0).script! },
            tapLeafScript: [next.findLeaf(hex.encode(leaf))],
        });
        ark.addOutput({ amount: 1000n, script: source.pkScript });
        const partial = {
            arkTx: await first.sign(ark, [0]),
            checkpoint: await first.sign(cp, [0]),
            index: 0,
            coin,
            serverKey: fixture.args.serverKey,
            serverUnroll,
        };
        expect(() => assertForeignInput(partial)).toThrow(/lacks valid caller authorization/);
        const complete = {
            ...partial,
            arkTx: await second.sign(partial.arkTx, [0]),
            checkpoint: await second.sign(partial.checkpoint, [0]),
        };
        expect(() => assertForeignInput(complete)).not.toThrow();
    });
    it("refuses a committed conditional leaf whose full witness is unverifiable", () => {
        const leaf = new Uint8Array([0x51, 0x69, ...fixture.args.serverUnroll.script]);
        const source = new VtxoScript([leaf]);
        const next = new VtxoScript([serverUnroll.script, leaf]);
        const coin = {
            ...fixture.args.observed.values().next().value!,
            value: 1000,
            script: hex.encode(source.pkScript),
        };
        const cp = new Transaction({ version: 3, lockTime: 0 });
        cp.addInput({
            txid: coin.txid,
            index: coin.vout,
            witnessUtxo: { amount: 1000n, script: source.pkScript },
            tapLeafScript: source.leaves,
        });
        setArkPsbtField(cp, 0, VtxoTaprootTree, source.encode());
        cp.addOutput({ amount: 1000n, script: next.pkScript });
        cp.addOutput(P2A);
        const ark = new Transaction({ version: 3, lockTime: 0 });
        ark.addInput({
            txid: cp.id,
            index: 0,
            witnessUtxo: { amount: 1000n, script: next.pkScript },
            tapLeafScript: [next.findLeaf(hex.encode(leaf))],
        });
        ark.addOutput({ amount: 1000n, script: source.pkScript });
        let error: ServiceError | undefined;
        try {
            assertForeignInput({
                arkTx: ark,
                checkpoint: cp,
                index: 0,
                coin,
                serverKey: fixture.args.serverKey,
                serverUnroll,
            });
        } catch (cause) {
            error = cause as ServiceError;
        }
        expect(error?.code).toBe("fill_foreign_signature_invalid");
        expect((error?.cause as Error).message).toContain("Failed to decode");
    });

    it("accepts the production builder's own fill unchanged", () => {
        expect(fixture.taxiIndex).toBeGreaterThanOrEqual(0);
        expect(fixture.foreignIndex).toBeGreaterThanOrEqual(0);
        const covenant = new DustCovenantScript({
            serverKey: fixture.args.serverKey,
            vtxoMinAmount: fixture.args.vtxoMinAmount,
            params: fixture.quote.params,
        });
        const arkTx = txOf(fixture.args.graph.arkTx);
        expect(same(arkTx.getOutput(0).script!, covenant.pkScript)).toBe(true);
        expect(() => assertFillGraph(fixture.args)).not.toThrow();
    });

    /**
     * The phase-2 open claim, answered: V7's asset-fare branch was not merely
     * untested, it was unreachable. `encodeFare` in the receive-quote
     * repository refuses any currency but sats, and the bind requires the same,
     * so no quote this rail can load ever prices an asset fare. The branch is
     * gone; this pins the invariant it rested on.
     */
    it("V7 refuses a quote whose fare the rail cannot price, which no quote can be", () => {
        const quote: ReceiveQuote = {
            ...fixture.quote,
            fare: { currency: "asset", assetId: WANTED_ASSET, units: 2n },
        };
        expect(refused({ quote }).code).toBe("fill_fare_unsupported");
        // And the store will not hold one, so the refusal is unreachable in
        // production rather than merely unexercised.
        const store = openStore(":memory:");
        try {
            const quotes = store.receiveQuotes;
            expect(() =>
                quotes.insert({
                    quote,
                    expectedPolicyRevision: 0n,
                    recoveryExecutionBudget: { kind: "time", value: 43_200n },
                }),
            ).toThrow(/invalid fare/);
        } finally {
            store.close();
        }
    });

    it("V1 refuses an arkTx input that does not spend its own checkpoint", () => {
        expect(
            refused(mutated((arkTx) => repointArkInput(arkTx, fixture.taxiIndex, "ab".repeat(32))))
                .code,
        ).toBe("fill_graph_invalid");
    });

    it("V2 refuses a Taxi index naming a coin the quote never reserved", () => {
        expect(refused({ taxiInputIndexes: [fixture.foreignIndex] }).code).toBe(
            "fill_taxi_inputs_differ",
        );
    });

    it("V3 refuses a foreign input that is in fact a Taxi coin", () => {
        expect(
            refused(
                observedWith(fixture.foreignIndex, {
                    script: hex.encode(fixture.args.operatorScript),
                }),
            ).code,
        ).toBe("fill_foreign_taxi_coin");
    });

    it("V4 refuses a checkpoint paying the Taxi's coin elsewhere", () => {
        const checkpoint = taxiCheckpoint(fixture.operatorCoin, SOMEONE_ELSE);
        const checkpoints = [...fixture.args.graph.checkpoints];
        checkpoints[fixture.taxiIndex] = psbtOf(checkpoint);
        const arkTx = repointArkInput(
            txOf(fixture.args.graph.arkTx),
            fixture.taxiIndex,
            checkpoint.id,
        );
        expect(refused({ graph: { arkTx: psbtOf(arkTx), checkpoints } }).code).toBe(
            "fill_checkpoint_mismatch",
        );
    });

    it("V5 refuses a covenant output with the right script and the wrong value", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    arkTx.updateOutput(0, { amount: arkTx.getOutput(0).amount! + 1n });
                    return arkTx;
                }),
            ).code,
        ).toBe("fill_covenant_output_mismatch");
    });

    it("V5 refuses a covenant output carrying the wrong asset amount", () => {
        expect(refused({ assetUnits: 4n }).code).toBe("fill_covenant_asset_mismatch");
    });

    it("V6 refuses an undeclared delivery", () => {
        expect(refused({ assetUnits: 0n }).code).toBe("fill_asset_units_invalid");
    });

    // The fare is a covenant param, so the output has to follow it or V5 fires first.
    it("V6 refuses an asset receiver fare at or above the delivery", () => {
        const quote: ReceiveQuote = {
            ...fixture.quote,
            params: {
                ...fixture.quote.params,
                receiverFare: { currency: "asset", units: 5n },
            },
        };
        const covenant = new DustCovenantScript({
            serverKey: fixture.args.serverKey,
            vtxoMinAmount: fixture.args.vtxoMinAmount,
            params: quote.params,
        });
        expect(
            refused({
                quote,
                ...mutated((arkTx) => {
                    arkTx.updateOutput(0, { script: covenant.pkScript });
                    return arkTx;
                }),
            }).code,
        ).toBe("fill_fare_exceeds_delivery");
    });

    it("V7 refuses a Taxi payout short by one sat", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    const vout = fixture.changeVout;
                    arkTx.updateOutput(vout, { amount: arkTx.getOutput(vout).amount! - 1n });
                    return arkTx;
                }),
            ).code,
        ).toBe("fill_operator_payout_mismatch");
    });

    it("V7 refuses a Taxi output carrying an asset fare the quote never priced", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    const { tx, vout } = appendValueOutput(arkTx, {
                        script: fixture.args.operatorScript,
                        amount: fixture.args.vtxoMinAmount,
                    });
                    const group = packetOf(tx).groups[0]!;
                    return withPacket(
                        tx,
                        regroup(group, {
                            inputs: group.inputs.map((input, i) =>
                                i === 0
                                    ? asset.AssetInput.create(input.vin, input.amount + 1n)
                                    : input,
                            ),
                            outputs: [...group.outputs, asset.AssetOutput.create(vout, 1n)],
                        }),
                    );
                }),
            ).code,
        ).toBe("fill_unpriced_fare");
    });

    it("V8 refuses a zero-sat value output", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    arkTx.updateOutput(fixture.solverVout, { amount: 0n });
                    return arkTx;
                }),
            ).code,
        ).toBe("fill_output_below_floor");
    });

    it("V8 refuses a sub-dust value output", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    arkTx.updateOutput(fixture.solverVout, { amount: 1n });
                    return arkTx;
                }),
            ).code,
        ).toBe("fill_output_below_floor");
    });

    it("V9 refuses a packet declaring input units at a Taxi vin", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    const group = packetOf(arkTx).groups[0]!;
                    return withPacket(
                        arkTx,
                        regroup(group, {
                            inputs: [
                                ...group.inputs,
                                asset.AssetInput.create(fixture.taxiIndex, 1n),
                            ],
                        }),
                    );
                }),
            ).code,
        ).toBe("fill_taxi_input_assets");
    });

    it("V9 refuses a minting group", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    const group = packetOf(arkTx).groups[0]!;
                    return withPacket(
                        arkTx,
                        regroup(group, {
                            outputs: [
                                ...group.outputs,
                                asset.AssetOutput.create(fixture.solverVout, 1n),
                            ],
                        }),
                    );
                }),
            ).code,
        ).toBe("fill_asset_not_conserved");
    });

    it("V10 refuses a foreign input one below the expiry floor", () => {
        expect(
            refused(
                observedWith(fixture.foreignIndex, {
                    expiresAtHeight: Number(fixture.quote.inputExpiryFloor.value) - 1,
                }),
            ).code,
        ).toBe("fill_input_expiry_floor");
    });

    it("V11 refuses a Taxi arkTx input that arrives signed", () => {
        expect(
            refused(
                mutated((arkTx) => {
                    arkTx.updateInput(fixture.taxiIndex, {
                        tapScriptSig: [
                            [
                                {
                                    pubKey: hex.decode("aa".repeat(32)),
                                    leafHash: hex.decode("bb".repeat(32)),
                                },
                                hex.decode("cc".repeat(64)),
                            ],
                        ],
                    });
                    return arkTx;
                }),
            ).code,
        ).toBe("fill_taxi_input_signed");
    });
});

const keyOf = (fill: number) => SingleKey.fromPrivateKey(new Uint8Array(32).fill(fill));
const TAKER = keyOf(40);
const GATE = keyOf(41);
const SERVER = keyOf(4);
const [takerKey, gateKey, userKey, serverXOnly] = await Promise.all(
    [TAKER, GATE, keyOf(42), SERVER].map((key) => key.xOnlyPublicKey()),
);
const FULFILL = MultisigTapscript.encode({ pubkeys: [takerKey, gateKey] }).script;
const CANCEL = MultisigTapscript.encode({ pubkeys: [userKey, serverXOnly] }).script;

/** A deposit spent through `leaf`, posted with its checkpoint and Ark edge. */
const depositSpend = (leaf: Uint8Array, source: VtxoScript = new VtxoScript([leaf, CANCEL])) => {
    const next = new VtxoScript([serverUnroll.script, leaf]);
    const coin = {
        ...fixture.args.observed.values().next().value!,
        value: 1000,
        script: hex.encode(source.pkScript),
    };
    const checkpoint = new Transaction({ version: 3, lockTime: 0 });
    checkpoint.addInput({
        txid: coin.txid,
        index: coin.vout,
        witnessUtxo: { amount: 1000n, script: source.pkScript },
        tapLeafScript: [source.findLeaf(hex.encode(leaf))],
    });
    setArkPsbtField(checkpoint, 0, VtxoTaprootTree, source.encode());
    checkpoint.addOutput({ amount: 1000n, script: next.pkScript });
    checkpoint.addOutput(P2A);
    const arkTx = new Transaction({ version: 3, lockTime: 0 });
    arkTx.addInput({
        txid: checkpoint.id,
        index: 0,
        witnessUtxo: { amount: 1000n, script: next.pkScript },
        tapLeafScript: [next.findLeaf(hex.encode(leaf))],
    });
    arkTx.addOutput({ amount: 1000n, script: source.pkScript });
    const gate = hex.encode(gateKey);
    return {
        arkTx,
        checkpoint,
        index: 0,
        coin,
        serverKey: serverXOnly,
        serverUnroll,
        gateKey: gate,
    };
};

const takerSigned = async (leaf = FULFILL) => {
    const spend = depositSpend(leaf);
    const arkTx = await TAKER.sign(spend.arkTx, [0]);
    return { ...spend, arkTx, checkpoint: await TAKER.sign(spend.checkpoint, [0]) };
};

type TapScriptSigs = NonNullable<ReturnType<Transaction["getInput"]>["tapScriptSig"]>;
const withSigs = (tx: Transaction, sigs: TapScriptSigs) => {
    tx.updateInput(0, { tapScriptSig: undefined });
    tx.updateInput(0, { tapScriptSig: sigs });
};

const refusal = (spend: Parameters<typeof assertForeignInput>[0]): string => {
    try {
        assertForeignInput(spend);
    } catch (thrown) {
        expect((thrown as ServiceError).code).toBe("fill_foreign_signature_invalid");
        return ((thrown as ServiceError).cause as Error).message;
    }
    throw new Error("assertForeignInput accepted a spend it must refuse");
};

describe("a gated input whose spend leaf also names the caller", () => {
    it("accepts the taker's signature on both transactions, and requires it", async () => {
        expect(refusal(depositSpend(FULFILL))).toMatch(/missing tapScriptSig/);
        const spend = await takerSigned();
        expect(() => assertForeignInput(spend)).not.toThrow();
    });

    it("refuses a forged taker signature", async () => {
        const spend = await takerSigned();
        const [[data]] = spend.arkTx.getInput(0).tapScriptSig!;
        withSigs(spend.arkTx, [[data, new Uint8Array(64).fill(1)]]);
        expect(refusal(spend)).toMatch(/Invalid signature/);
    });

    it("refuses a valid taker signature under the cancel leaf", async () => {
        const spend = await takerSigned();
        const prevout = spend.arkTx.getInput(0).witnessUtxo!;
        const message = spend.arkTx.preimageWitnessV1(
            0,
            [prevout.script],
            SigHash.DEFAULT,
            [prevout.amount],
            undefined,
            CANCEL,
        );
        const signature = await TAKER.signMessage(message, "schnorr");
        withSigs(spend.arkTx, [[{ pubKey: takerKey, leafHash: tapLeafHash(CANCEL) }, signature]]);
        expect(refusal(spend)).toMatch(/unexpected leaf/);
    });

    it("refuses a taker signature over an arkTx with one output changed", async () => {
        const spend = await takerSigned();
        const changed = depositSpend(FULFILL).arkTx;
        changed.updateOutput(0, { amount: 999n });
        withSigs(spend.arkTx, (await TAKER.sign(changed, [0])).getInput(0).tapScriptSig!);
        expect(refusal(spend)).toMatch(/Invalid signature/);
    });

    it("refuses a signed arkTx whose checkpoint is unsigned", async () => {
        const spend = depositSpend(FULFILL);
        const posted = { ...spend, arkTx: await TAKER.sign(spend.arkTx, [0]) };
        expect(refusal(posted)).toMatch(/missing tapScriptSig/);
    });

    it.each(["arkTx", "checkpoint"] as const)(
        "refuses a gate or server signature pre-attached to the %s",
        async (side) => {
            const withServer = MultisigTapscript.encode({
                pubkeys: [takerKey, serverXOnly, gateKey],
            }).script;
            for (const cosigner of [GATE, SERVER]) {
                const spend = await takerSigned(withServer);
                spend[side] = await cosigner.sign(spend[side], [0]);
                expect(refusal(spend)).toMatch(/unexpected key/);
            }
        },
    );

    it("accepts the plain server key beside the gate, and never as the caller", async () => {
        const leaf = MultisigTapscript.encode({ pubkeys: [takerKey, serverXOnly, gateKey] }).script;
        const spend = await takerSigned(leaf);
        expect(() => assertForeignInput(spend)).not.toThrow();
    });

    it.each([
        ["lacks the gate key", [takerKey, serverXOnly]],
        ["names the gate twice", [takerKey, gateKey, gateKey]],
        ["repeats a key", [takerKey, takerKey, serverXOnly, gateKey]],
    ])("refuses a gated leaf that %s, even taker-signed", async (_, pubkeys) => {
        const spend = await takerSigned(MultisigTapscript.encode({ pubkeys }).script);
        expect(refusal(spend)).toMatch(/gated leaf/);
    });

    it("still refuses a provider-only leaf that arrives signed", async () => {
        const spend = depositSpend(
            MultisigTapscript.encode({ pubkeys: [serverXOnly, gateKey] }).script,
        );
        expect(() => assertForeignInput(spend)).not.toThrow();
        const posted = { ...spend, arkTx: await GATE.sign(spend.arkTx, [0]) };
        expect(refusal(posted)).toMatch(/provider-only input arrives signed/);
    });

    it("refuses ts-sdk c8dd9368's three-key asset-swap-directed: its gate is not arkd's key tweaked", async () => {
        const artifact = JSON.parse(
            readFileSync(resolve(import.meta.dirname, "fixtures/asset-swap-directed.json"), "utf8"),
        );
        const deposit = new arkade.ArkadeProgramScript(
            arkade.programFromArtifact(artifact),
            {
                receiver: userKey,
                amount: 5n,
                assetTxid: new Uint8Array(32).fill(0x11),
                assetGroupIndex: 0n,
                user: userKey,
                taker: takerKey,
                server: serverXOnly,
            },
            { serverKey: serverXOnly, emulatorKey: strangerKey },
        );
        const fulfill = deposit.functionByName("fulfill")!;
        const tweaked = arkade.computeArkadeScriptPublicKey(strangerKey, fulfill.arkadeScript!);
        expect(MultisigTapscript.decode(fulfill.leafScript).params.pubkeys.map(hex.encode)).toEqual(
            [takerKey, serverXOnly, tweaked].map(hex.encode),
        );
        const spend = depositSpend(fulfill.leafScript, deposit);
        const arkTx = await TAKER.sign(spend.arkTx, [0]);
        const checkpoint = await TAKER.sign(spend.checkpoint, [0]);
        const gate = arkade.computeArkadeScriptPublicKey(serverXOnly, fulfill.arkadeScript!);
        expect(() =>
            assertForeignInput({ ...spend, arkTx, checkpoint, gateKey: hex.encode(tweaked) }),
        ).not.toThrow();
        expect(refusal({ ...spend, arkTx, checkpoint, gateKey: hex.encode(gate) })).toMatch(
            /gated leaf/,
        );
    });
});
