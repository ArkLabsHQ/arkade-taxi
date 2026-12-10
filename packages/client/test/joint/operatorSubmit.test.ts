import { describe, expect, it, vi } from "vitest";
import {
    buildOffchainTx,
    CLTVMultisigTapscript,
    CSVMultisigTapscript,
    MultisigTapscript,
    SingleKey,
    Transaction,
    VtxoScript,
    type ArkProvider,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import type { GetVtxosOptions, VirtualCoin } from "@arkade-os/sdk";
import { createOperatorSubmitter, observeSubmission } from "../../src/joint/operatorSubmit";

const seeds = [1, 2, 3].map((n) => new Uint8Array(32).fill(n));
const identities = seeds.map((seed) => SingleKey.fromPrivateKey(seed));
const parse = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));
const encode = (tx: Transaction) => base64.encode(tx.toPSBT());

type Leaf = (pubkeys: Uint8Array[]) => Uint8Array;
const multisig: Leaf = (pubkeys) => MultisigTapscript.encode({ pubkeys }).script;

const fixture = async (leaf: Leaf = multisig) => {
    const keys = await Promise.all(identities.map((identity) => identity.xOnlyPublicKey()));
    const trees = keys.slice(0, 2).map((owner) => new VtxoScript([leaf([owner, keys[2]!])]));
    const unroll = CSVMultisigTapscript.encode({
        timelock: { type: "blocks", value: 10n },
        pubkeys: [keys[2]!],
    });
    const graph = buildOffchainTx(
        trees.map((tree, i) => ({
            txid: hex.encode(new Uint8Array(32).fill(i + 10)),
            vout: 0,
            value: 1_000,
            tapLeafScript: tree.leaves[0]!,
            tapTree: tree.encode(),
        })),
        [{ script: trees[0]!.pkScript, amount: 2_000n }],
        unroll,
    );
    let ark = graph.arkTx;
    const owners = [] as Transaction[];
    for (let i = 0; i < 2; i++) {
        ark = await identities[i]!.sign(ark, [i]);
        owners.push(await identities[i]!.sign(graph.checkpoints[i]!, [0]));
    }
    const finalArk = await identities[2]!.sign(ark.clone());
    const serverCheckpoints = await Promise.all(
        graph.checkpoints.map(async (checkpoint) => {
            const rebuilt = checkpoint.clone();
            rebuilt.updateInput(0, { unknown: undefined });
            return identities[2]!.sign(rebuilt);
        }),
    );
    const response = {
        arkTxid: ark.id,
        finalArkTx: encode(finalArk),
        signedCheckpointTxs: serverCheckpoints.map(encode),
    };
    const submitTx = vi.fn(async () => response);
    const finalizeTx = vi.fn(async () => {});
    const provider = { submitTx, finalizeTx } as Pick<ArkProvider, "submitTx" | "finalizeTx">;
    return { ark, owners, response, serverCheckpoints, submitTx, finalizeTx, provider };
};

describe("direct Ark fill submission", () => {
    it("restores caller and Taxi signatures onto server-only rebuilt checkpoints", async () => {
        const f = await fixture();
        expect(f.serverCheckpoints.every((cp) => cp.getInput(0).tapScriptSig!.length === 1)).toBe(
            true,
        );
        expect(f.serverCheckpoints.every((cp) => cp.getInput(0).unknown === undefined)).toBe(true);
        expect(f.owners.every((cp) => cp.getInput(0).unknown!.length > 0)).toBe(true);
        const result = await createOperatorSubmitter(f.provider).submitTx(
            encode(f.ark),
            f.owners.map(encode),
        );
        expect(f.submitTx).toHaveBeenCalledOnce();
        expect(f.finalizeTx).toHaveBeenCalledOnce();
        expect(f.finalizeTx).toHaveBeenCalledWith(f.ark.id, result.signedCheckpointTxs);
        result.signedCheckpointTxs.forEach((psbt, index) => {
            const merged = parse(psbt);
            expect(merged.id).toBe(f.owners[index]!.id);
            expect(merged.getInput(0).tapScriptSig).toHaveLength(2);
            expect(merged.getInput(0).tapScriptSig).toEqual(
                expect.arrayContaining(f.owners[index]!.getInput(0).tapScriptSig!),
            );
            expect(merged.getInput(0).unknown).toEqual(f.owners[index]!.getInput(0).unknown);
        });
    });

    it("merges a CLTV multisig spend leaf", async () => {
        const f = await fixture(
            (pubkeys) => CLTVMultisigTapscript.encode({ absoluteTimelock: 500n, pubkeys }).script,
        );
        const result = await createOperatorSubmitter(f.provider).submitTx(
            encode(f.ark),
            f.owners.map(encode),
        );
        expect(f.finalizeTx).toHaveBeenCalledWith(f.ark.id, result.signedCheckpointTxs);
        result.signedCheckpointTxs.forEach((psbt) =>
            expect(parse(psbt).getInput(0).tapScriptSig).toHaveLength(2),
        );
    });

    it("refuses a spend leaf that is not plain or CLTV multisig", async () => {
        const f = await fixture(
            (pubkeys) =>
                CSVMultisigTapscript.encode({ timelock: { type: "blocks", value: 5n }, pubkeys })
                    .script,
        );
        await expect(
            createOperatorSubmitter(f.provider).submitTx(encode(f.ark), f.owners.map(encode)),
        ).rejects.toThrow("has no canonical multisig spend leaf");
        expect(f.finalizeTx).not.toHaveBeenCalled();
    });

    it("matches reordered checkpoints by txid", async () => {
        const f = await fixture();
        f.response.signedCheckpointTxs.reverse();
        const result = await createOperatorSubmitter(f.provider).submitTx(
            encode(f.ark),
            f.owners.map(encode),
        );
        expect(result.signedCheckpointTxs.map((psbt) => parse(psbt).id)).toEqual(
            f.owners.map((cp) => cp.id),
        );
        expect(f.finalizeTx).toHaveBeenCalledOnce();
    });

    it.each([
        "reported txid",
        "Ark output",
        "checkpoint missing",
        "checkpoint duplicate",
        "checkpoint extra",
        "checkpoint output",
        "server signature invalid",
        "server signature missing",
        "server signature wrong leaf",
        "server signature non-default",
        "owner signature conflict",
        "owner signature missing",
        "owner signature invalid",
        "Ark server signature invalid",
        "Ark server signature missing",
        "server signature wrong amount",
    ])("refuses %s before finalization", async (change) => {
        const f = await fixture();
        const checkpoint = f.serverCheckpoints[0]!.clone();
        const ark = parse(f.response.finalArkTx);
        if (change === "reported txid") f.response.arkTxid = "ff".repeat(32);
        if (change === "Ark output") {
            ark.updateOutput(0, { amount: 1_999n }, true);
            f.response.finalArkTx = encode(ark);
        }
        if (change === "checkpoint missing") f.response.signedCheckpointTxs.pop();
        if (change === "checkpoint duplicate")
            f.response.signedCheckpointTxs[1] = f.response.signedCheckpointTxs[0]!;
        if (change === "checkpoint extra")
            f.response.signedCheckpointTxs.push(f.response.signedCheckpointTxs[0]!);
        if (change === "checkpoint output") checkpoint.updateOutput(0, { amount: 999n }, true);
        const entries = checkpoint.getInput(0).tapScriptSig!;
        if (change === "server signature invalid") entries[0]![1][0] ^= 1;
        if (change === "server signature missing")
            checkpoint.updateInput(0, { tapScriptSig: undefined });
        if (change === "server signature wrong leaf") entries[0]![0].leafHash[0] ^= 1;
        if (change === "server signature non-default") entries[0]![1] = new Uint8Array(65);
        if (change === "owner signature conflict") {
            const owner = structuredClone(f.owners[0]!.getInput(0).tapScriptSig![0]!);
            owner[1][0] ^= 1;
            entries.push(owner);
        }
        if (change === "owner signature missing")
            f.owners[0]!.updateInput(0, { tapScriptSig: undefined });
        if (change === "owner signature invalid") {
            const ownerEntries = f.owners[0]!.getInput(0).tapScriptSig!;
            ownerEntries[0]![1][0] ^= 1;
            f.owners[0]!.updateInput(0, { tapScriptSig: undefined });
            f.owners[0]!.updateInput(0, { tapScriptSig: ownerEntries });
        }
        if (change === "Ark server signature invalid") {
            const input = ark.getInput(0);
            input.tapScriptSig!.at(-1)![1][0] ^= 1;
            ark.updateInput(0, { tapScriptSig: undefined });
            ark.updateInput(0, { tapScriptSig: input.tapScriptSig });
            f.response.finalArkTx = encode(ark);
        }
        if (change === "Ark server signature missing") {
            const ownerEntries = f.ark.getInput(0).tapScriptSig;
            ark.updateInput(0, { tapScriptSig: undefined });
            ark.updateInput(0, { tapScriptSig: ownerEntries });
            f.response.finalArkTx = encode(ark);
        }
        if (change === "server signature wrong amount") {
            checkpoint.updateInput(0, { tapScriptSig: undefined });
            checkpoint.updateInput(
                0,
                { witnessUtxo: { ...checkpoint.getInput(0).witnessUtxo!, amount: 999n } },
                true,
            );
            const incorrectlySigned = await identities[2]!.sign(checkpoint);
            f.response.signedCheckpointTxs[0] = encode(incorrectlySigned);
        }
        if (
            (change.startsWith("server signature") && change !== "server signature wrong amount") ||
            change === "checkpoint output" ||
            change === "owner signature conflict"
        ) {
            checkpoint.updateInput(0, { tapScriptSig: undefined });
            if (change !== "server signature missing")
                checkpoint.updateInput(0, { tapScriptSig: entries });
            f.response.signedCheckpointTxs[0] = encode(checkpoint);
        }
        await expect(
            createOperatorSubmitter(f.provider).submitTx(encode(f.ark), f.owners.map(encode)),
        ).rejects.toThrow();
        expect(f.finalizeTx).not.toHaveBeenCalled();
    });

    it("propagates finalization failure without another submit or finalize", async () => {
        const f = await fixture();
        const failure = new Error("finalization reply lost");
        f.finalizeTx.mockRejectedValueOnce(failure);
        await expect(
            createOperatorSubmitter(f.provider).submitTx(encode(f.ark), f.owners.map(encode)),
        ).rejects.toBe(failure);
        expect(f.submitTx).toHaveBeenCalledOnce();
        expect(f.finalizeTx).toHaveBeenCalledOnce();
    });

    it("merges a reclaim-shaped CLTV-multisig leaf and refuses a CSV-multisig one before submitting", async () => {
        const operator = identities[2]!;
        const operatorKey = await operator.xOnlyPublicKey();
        const unroll = CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: 10n },
            pubkeys: [operatorKey],
        });
        const submitLeaf = (leaf: Uint8Array) => {
            const tree = new VtxoScript([leaf]);
            const graph = buildOffchainTx(
                [
                    {
                        txid: "0c".repeat(32),
                        vout: 0,
                        value: 1_000,
                        tapLeafScript: tree.leaves[0]!,
                        tapTree: tree.encode(),
                    },
                ],
                [{ script: tree.pkScript, amount: 1_000n }],
                unroll,
            );
            const submitTx = vi.fn(async () => ({
                arkTxid: graph.arkTx.id,
                finalArkTx: encode(await operator.sign(graph.arkTx, [0])),
                signedCheckpointTxs: [encode(await operator.sign(graph.checkpoints[0]!, [0]))],
            }));
            const finalizeTx = vi.fn(async () => {});
            const provider = { submitTx, finalizeTx } as Pick<
                ArkProvider,
                "submitTx" | "finalizeTx"
            >;
            const outcome = createOperatorSubmitter(provider).submitTx(
                encode(graph.arkTx),
                graph.checkpoints.map(encode),
            );
            return { arkTxid: graph.arkTx.id, outcome, submitTx, finalizeTx };
        };

        const reclaim = submitLeaf(
            CLTVMultisigTapscript.encode({ absoluteTimelock: 800_000n, pubkeys: [operatorKey] })
                .script,
        );
        const merged = await reclaim.outcome;
        expect(parse(merged.signedArkTx).getInput(0).tapScriptSig).toHaveLength(1);
        expect(reclaim.finalizeTx).toHaveBeenCalledWith(
            reclaim.arkTxid,
            merged.signedCheckpointTxs,
        );

        const csv = submitLeaf(
            CSVMultisigTapscript.encode({
                timelock: { type: "blocks", value: 144n },
                pubkeys: [operatorKey],
            }).script,
        );
        await expect(csv.outcome).rejects.toThrow(/no canonical multisig spend leaf/);
        expect(csv.submitTx).not.toHaveBeenCalled();
        expect(csv.finalizeTx).not.toHaveBeenCalled();
    });
});

describe("submission observation", () => {
    const graph = {
        txid: "ab".repeat(32),
        vout: 1,
        inputs: [
            { txid: "0a".repeat(32), vout: 0 },
            { txid: "0b".repeat(32), vout: 2 },
        ],
    };
    const at = (o: { txid: string; vout: number }, facts: Partial<VirtualCoin> = {}): VirtualCoin =>
        ({ txid: o.txid, vout: o.vout, isUnrolled: false, ...facts }) as VirtualCoin;

    const indexerOf = (coins: VirtualCoin[]) => {
        const byPoint = new Map(coins.map((coin) => [`${coin.txid}:${coin.vout}`, coin]));
        const getVtxos = vi.fn(async (opts?: GetVtxosOptions) => ({
            vtxos: (opts?.outpoints ?? [])
                .map((o) => byPoint.get(`${o.txid}:${o.vout}`))
                .filter((coin): coin is VirtualCoin => coin !== undefined),
        }));
        return { indexer: { getVtxos }, getVtxos };
    };

    it("reads an indexed output as finalized without looking at the inputs", async () => {
        const { indexer, getVtxos } = indexerOf([at(graph)]);
        await expect(observeSubmission(indexer, graph)).resolves.toBe("finalized");
        expect(getVtxos).toHaveBeenCalledOnce();
    });

    it("reads unspent inputs and no output as absent", async () => {
        const { indexer } = indexerOf(graph.inputs.map((input) => at(input)));
        await expect(observeSubmission(indexer, graph)).resolves.toBe("absent");
    });

    it("reads inputs spent by the expected txid as pending", async () => {
        const { indexer } = indexerOf(
            graph.inputs.map((input) =>
                at(input, { isSpent: true, arkTxId: graph.txid.toUpperCase() }),
            ),
        );
        await expect(observeSubmission(indexer, graph)).resolves.toBe("pending");
    });

    it("reads an input spent by another txid as a conflict", async () => {
        const { indexer } = indexerOf([
            at(graph.inputs[0]!, { isSpent: true, arkTxId: graph.txid }),
            at(graph.inputs[1]!, { isSpent: true, arkTxId: "cd".repeat(32) }),
        ]);
        await expect(observeSubmission(indexer, graph)).resolves.toBe("conflict");
    });

    it("reads an input settled by a commitment with no arkTxId as a conflict", async () => {
        const { indexer } = indexerOf([
            at(graph.inputs[0]!, { isSpent: true, arkTxId: graph.txid }),
            at(graph.inputs[1]!, { settledBy: "ef".repeat(32) }),
        ]);
        await expect(observeSubmission(indexer, graph)).resolves.toBe("conflict");
    });

    it("throws when an input is not indexed", async () => {
        const { indexer } = indexerOf([at(graph.inputs[0]!)]);
        await expect(observeSubmission(indexer, graph)).rejects.toThrow(/is not indexed/);
    });
});
