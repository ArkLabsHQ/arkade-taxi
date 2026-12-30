import { beforeEach, describe, expect, it, vi } from "vitest";
import { MultisigTapscript, Transaction, VtxoScript } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import {
    buildCarrierFill,
    TAXI_FILL_TEMPLATE,
    type TaxiBuildFill,
    type TaxiFillBuildRequest,
} from "../../src/fills";
import { digestJointGraph } from "../../src/joint/jointGraph";
import { solverSatsFlow } from "../../src/fills/rebuild";
import { COIN, directedFill, payTo, rowFor, txOf } from "./carrierFixture";

const leaf = (seed: number) =>
    MultisigTapscript.encode({ pubkeys: [schnorr.getPublicKey(new Uint8Array(32).fill(seed))] })
        .script;
const tree = new VtxoScript([leaf(2), leaf(3)]);
const txid = "ab".repeat(32);
const DEPOSIT = "cd".repeat(32);
const request = (spendLeaf: string): TaxiFillBuildRequest =>
    ({
        row: { id: "leaf-check", depositTxid: DEPOSIT, depositVout: 2 },
        offerHex: "00",
        physicalSats: 1n,
        contributionSats: 1n,
        maxFareSats: 0n,
        inputs: [],
        quote: {
            descriptor: { physicalSats: 1n },
            params: { topup: 1n },
            quote: {
                fare: { currency: "sats", units: "0" },
                operatorScript: hex.encode(tree.pkScript),
                operatorInputs: [
                    { txid, vout: 3, value: "10", tapTree: hex.encode(tree.encode()), spendLeaf },
                ],
            },
        },
    }) as unknown as TaxiFillBuildRequest;

const planner = () =>
    vi.fn<TaxiBuildFill>(async () => {
        throw new Error("planner reached");
    });

const carrierRequest = () => {
    const graph = directedFill(undefined, true, true);
    const deposit = txOf(graph.checkpoints[2]!).getInput(0).witnessUtxo!;
    const row = rowFor({ offerPkScript: hex.encode(deposit.script), fromAmount: deposit.amount });
    const input = request(hex.encode(tree.scripts[1]!));
    const quote = input.quote;
    return {
        graph,
        terms: {
            ...input,
            row,
            physicalSats: 330n,
            contributionSats: 330n,
            proceedsScript: payTo(0xc3),
            inputs: [{ ...COIN, value: 1000 }],
            quote: {
                ...quote,
                descriptor: { ...quote.descriptor, physicalSats: 330n },
                params: { ...quote.params, topup: 330n },
                quote: {
                    ...quote.quote,
                    operatorInputs: [
                        {
                            ...quote.quote.operatorInputs[0]!,
                            txid: "73".repeat(32),
                            vout: 0,
                            value: "1000",
                        },
                    ],
                },
            },
        } satisfies TaxiFillBuildRequest,
    };
};

describe("checking a caller-built plan before signing", () => {
    it("matches the reserved outpoints and covenant independently of their positions", async () => {
        const { graph, terms } = carrierRequest();
        await expect(buildCarrierFill(terms, async () => graph)).resolves.toEqual(graph);
    });

    it("accounts for the entire deposit when it exceeds the quoted price", async () => {
        const { graph, terms } = carrierRequest();
        const overpaid = { ...terms, row: { ...terms.row, fromAmount: 999n } };
        await expect(buildCarrierFill(overpaid, async () => graph)).resolves.toEqual(graph);

        const tx = txOf(graph.arkTx);
        tx.updateOutput(0, { amount: 671n });
        tx.updateOutput(1, { amount: 1_999n });
        const diverted = { ...graph, arkTx: base64.encode(tx.toPSBT()) };
        diverted.graphId = digestJointGraph(diverted, TAXI_FILL_TEMPLATE);
        await expect(buildCarrierFill(overpaid, async () => diverted)).rejects.toThrow(
            "nets the solver 999 sats, under the 1000",
        );
    });

    it.each([
        ["deposit", { depositVout: 4 }, "spends no offer deposit"],
        ["source", { offerPkScript: hex.encode(payTo(0x33)) }, "does not match the funded offer"],
        ["price", { fromAmount: 1001n }, "does not match the funded offer"],
        ["destination", { makerPkScript: hex.encode(payTo(0x44)) }, "does not pay the maker"],
        ["asset units", { toAmount: 101n }, "does not pay the maker"],
    ] as const)("rejects a plan for a different %s", async (_, changed, error) => {
        const { graph, terms } = carrierRequest();
        const row = { ...terms.row, ...changed };
        await expect(buildCarrierFill({ ...terms, row }, async () => graph)).rejects.toThrow(error);
    });

    it.each(["solver", "sponsor"])("rejects a replacement %s coin", async (owner) => {
        const { graph, terms } = carrierRequest();
        const coin = owner === "solver" ? terms.inputs[0]! : terms.quote.quote.operatorInputs[0]!;
        coin.vout++;
        await expect(buildCarrierFill(terms, async () => graph)).rejects.toThrow(
            `different ${owner} inputs`,
        );
    });
});

beforeEach(() => vi.clearAllMocks());

it("rejects a misplaced deposit before counting the solver's proceeds", () => {
    expect(() =>
        solverSatsFlow(new Transaction(), [], ["solver", null], 0, tree.pkScript, "fill"),
    ).toThrow("names no offer deposit at input 0");
});

describe("Taxi funding spend-leaf admission", () => {
    it("names the outpoint and missing leaf before invoking the planner", async () => {
        const build = planner();
        await expect(buildCarrierFill(request("51"), build)).rejects.toThrow(
            `Taxi input ${txid}:3 spend leaf 51 is not in its tap tree`,
        );
        expect(build).not.toHaveBeenCalled();
    });

    it("passes the requested tapleaf to the planner, not the first one", async () => {
        const build = planner();
        const second = hex.encode(tree.scripts[1]!);
        await expect(buildCarrierFill(request(second), build)).rejects.toThrow("planner reached");
        expect(build).toHaveBeenCalledOnce();
        expect(build.mock.calls[0]![1].sponsor.fund[0]!.tapLeafScript).toEqual(
            tree.findLeaf(second),
        );
        expect(build.mock.calls[0]![1].fundingOutpoint).toEqual({ txid: DEPOSIT, vout: 2 });
    });
});
