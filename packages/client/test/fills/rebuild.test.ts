import { beforeEach, describe, expect, it, vi } from "vitest";
import { MultisigTapscript, Transaction, VtxoScript } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { buildCarrierFill, type TaxiBuildFill, type TaxiFillBuildRequest } from "../../src/fills";
import { solverSatsFlow } from "../../src/fills/rebuild";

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
