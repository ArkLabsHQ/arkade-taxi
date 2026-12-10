import {
    CLTVMultisigTapscript,
    MultisigTapscript,
    Transaction,
    assertSubmittedArkTxid,
    decodeTapscript,
    matchServerCheckpoints,
    type ArkProvider,
    type IndexerProvider,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import {
    assertDefaultTapScriptSigs,
    setTapScriptSigEntries,
    tapLeavesOfInput,
} from "./arkTransaction";

/** A submitted graph with every signer's signatures merged in. */
export interface SubmittedGraph {
    signedArkTx: string;
    signedCheckpointTxs: string[];
}

/** Submits a signed Ark transaction and its checkpoints, and returns them co-signed. */
export interface GraphSubmitter {
    submitTx(arkTx: string, checkpointTxs: string[]): Promise<SubmittedGraph>;
}

const spendLeafKeys = (script: Uint8Array, context: string): string[] => {
    const decoded = decodeTapscript(script);
    // CLTV admits the native reclaim leaf; fills never carry one (assertForeignInput).
    const canonical = MultisigTapscript.is(decoded)
        ? MultisigTapscript.encode(decoded.params)
        : CLTVMultisigTapscript.is(decoded)
          ? CLTVMultisigTapscript.encode(decoded.params)
          : undefined;
    const keys = canonical?.params.pubkeys.map((key) => hex.encode(key)) ?? [];
    if (
        !canonical ||
        keys.length === 0 ||
        new Set(keys).size !== keys.length ||
        hex.encode(canonical.script) !== hex.encode(script)
    )
        throw new Error(`${context} has no canonical multisig spend leaf`);
    return keys;
};

const spendLeaf = (tx: Transaction, i: number) => {
    const leaves = tapLeavesOfInput(tx, i);
    if (leaves.length !== 1) throw new Error(`Ark fill input ${i} has no unique spend leaf`);
    const leaf = leaves[0]!;
    if (leaf.version !== 0xc0)
        throw new Error(`Ark fill input ${i} has no canonical multisig spend leaf`);
    return { leaf, keys: spendLeafKeys(leaf.script, `Ark fill input ${i}`) };
};

const mergeSignatures = (original: Transaction, response: Transaction): Transaction => {
    // arkd rebuilds checkpoint maps, so retain the authenticated request metadata.
    const merged = original.clone();
    for (let i = 0; i < original.inputsLength; i++) {
        const { leaf, keys } = spendLeaf(original, i);
        const entries = new Map<
            string,
            { pubKey: Uint8Array; leafHash: Uint8Array; signature: Uint8Array }
        >();
        for (const tx of [original, response]) {
            const input = tx.getInput(i);
            if (
                input.tapKeySig?.length ||
                input.partialSig?.length ||
                input.finalScriptSig?.length ||
                input.finalScriptWitness?.length ||
                (input.sighashType !== undefined && input.sighashType !== 0)
            )
                throw new Error(`Ark fill input ${i} has an unsupported signature`);
            for (const [data, signature] of input.tapScriptSig ?? []) {
                const id = `${hex.encode(data.pubKey)}:${hex.encode(data.leafHash)}`;
                const prior = entries.get(id);
                if (prior && hex.encode(prior.signature) !== hex.encode(signature))
                    throw new Error(`Ark fill input ${i} has conflicting signatures`);
                entries.set(id, { ...data, signature });
            }
        }
        setTapScriptSigEntries(merged, i, [...entries.values()]);
        assertDefaultTapScriptSigs(merged, i, {
            allowedPubKeys: keys,
            leafHash: hex.decode(leaf.leafHashHex),
            context: `Ark fill input ${i}`,
        });
    }
    return merged;
};

/** arkd's `submitTx`, its signatures merged onto the request's own PSBTs. Not yet finalized. */
export async function submitToOperator(
    ark: Pick<ArkProvider, "submitTx">,
    arkTx: string,
    checkpointTxs: string[],
): Promise<SubmittedGraph & { arkTxid: string }> {
    const originalArk = Transaction.fromPSBT(base64.decode(arkTx));
    const originalCheckpoints = checkpointTxs.map((psbt) =>
        Transaction.fromPSBT(base64.decode(psbt)),
    );
    if (new Set(originalCheckpoints.map((cp) => cp.id)).size !== originalCheckpoints.length)
        throw new Error("Ark fill repeats a checkpoint");
    // Before arkd sees it: a graph refused after submitTx stays pending there, unfinalized.
    for (const tx of [originalArk, ...originalCheckpoints])
        for (let i = 0; i < tx.inputsLength; i++) spendLeaf(tx, i);
    const response = await ark.submitTx(arkTx, checkpointTxs);
    assertSubmittedArkTxid(response, originalArk, "Ark fill submitTx");
    const signedArk = mergeSignatures(
        originalArk,
        Transaction.fromPSBT(base64.decode(response.finalArkTx)),
    );
    const checkpoints = new Map(
        matchServerCheckpoints(
            [...response.signedCheckpointTxs],
            originalCheckpoints,
            "Ark fill submitTx",
        ).map(({ local, server }) => [local.id, mergeSignatures(local, server)]),
    );
    return {
        arkTxid: response.arkTxid,
        signedArkTx: base64.encode(signedArk.toPSBT()),
        signedCheckpointTxs: originalCheckpoints.map((cp) =>
            base64.encode(checkpoints.get(cp.id)!.toPSBT()),
        ),
    };
}

/** What the ledger says about a submitted graph. Only `finalized` and `conflict` are terminal. */
export type SubmissionOutcome = "finalized" | "absent" | "pending" | "conflict";

const point = (o: { txid: string; vout: number }) => `${o.txid.toLowerCase()}:${o.vout}`;

/**
 * Decides a submission's outcome from the ledger alone, never from an error.
 *
 * `pending` is projection lag or a two-step submission of our exact graph; both clear by
 * observing again, so a caller backs off rather than branching.
 */
export async function observeSubmission(
    indexer: Pick<IndexerProvider, "getVtxos">,
    graph: { txid: string; vout: number; inputs: readonly { txid: string; vout: number }[] },
): Promise<SubmissionOutcome> {
    const expected = point(graph);
    const made = await indexer.getVtxos({
        outpoints: [{ txid: graph.txid, vout: graph.vout }],
    });
    if (made.vtxos.some((coin) => point(coin) === expected)) return "finalized";
    const { vtxos } = await indexer.getVtxos({
        outpoints: graph.inputs.map(({ txid, vout }) => ({ txid, vout })),
    });
    const byPoint = new Map(vtxos.map((coin) => [point(coin), coin]));
    const coins = graph.inputs.map((input) => {
        const coin = byPoint.get(point(input));
        if (!coin) throw new Error(`submission input ${point(input)} is not indexed`);
        return coin;
    });
    const gone = coins.filter(
        (coin) => coin.isSpent || coin.isUnrolled || coin.isSwept || coin.settledBy,
    );
    if (gone.length === 0) return "absent";
    const txid = graph.txid.toLowerCase();
    const ours = (coin: VirtualCoin) => coin.arkTxId?.toLowerCase() === txid;
    return gone.every(ours) ? "pending" : "conflict";
}

/** arkd's `submitTx` then `finalizeTx`, refusing a response it cannot verify before finalizing. */
export const createOperatorSubmitter = (
    ark: Pick<ArkProvider, "submitTx" | "finalizeTx">,
): GraphSubmitter => ({
    submitTx: async (arkTx: string, checkpointTxs: string[]) => {
        const { arkTxid, ...signed } = await submitToOperator(ark, arkTx, checkpointTxs);
        await ark.finalizeTx(arkTxid, signed.signedCheckpointTxs);
        return signed;
    },
});
