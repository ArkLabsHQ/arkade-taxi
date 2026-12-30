import { base64, hex } from "@scure/base";
import { Extension, ExtensionNotFoundError, Transaction, VtxoScript } from "@arkade-os/sdk";
import { verifyJointGraph } from "../joint/jointGraph";
import { deriveJointInputs } from "../joint/jointGraphDerivation";
import { canonicalDecimal } from "./quote";
import { messageOf, outpointKey } from "./util";
import type {
    CarrierOutpoint,
    TaxiBuildFill,
    TaxiBuildPlan,
    TaxiCoin,
    TaxiFillBuildRequest,
    TaxiFillGraph,
    TaxiFillRow,
} from "./types";

export const TAXI_FILL_TEMPLATE = "offer-fill/1";

export interface TaxiAuthorisedSats {
    physicalSats: bigint;
    contributionSats: bigint;
    maxFareSats: bigint;
}

export const verifyCarrierFillPlan = (
    plan: TaxiFillGraph,
    template = TAXI_FILL_TEMPLATE,
): boolean =>
    template.length > 0 &&
    plan.inputOwners.every(
        (owner) => owner === null || owner === "solver" || owner === "sponsor",
    ) &&
    verifyJointGraph(plan, template);

export const assertSolverSatsFloor = (
    flow: { depositValue: bigint; solverInputsSum: bigint; solverPayout: bigint },
    authorised: TaxiAuthorisedSats,
    label: string,
): void => {
    const net = flow.solverPayout - flow.solverInputsSum;
    const floor =
        flow.depositValue +
        authorised.contributionSats -
        authorised.physicalSats -
        authorised.maxFareSats;
    if (net < floor) {
        throw new Error(
            `${label} nets the solver ${net} sats, under the ${floor} its authorised terms guarantee ` +
                `(deposit ${flow.depositValue} + contribution ${authorised.contributionSats} ` +
                `- carrier ${authorised.physicalSats} - fare cap ${authorised.maxFareSats})`,
        );
    }
};

const solverFunding = (coin: TaxiCoin, label: string) => {
    if (coin.tapTree === undefined || coin.forfeitTapLeafScript === undefined) {
        throw new Error(
            `${label} input ${coin.txid}:${coin.vout} carries no taproot evidence to spend it with`,
        );
    }
    return {
        txid: coin.txid,
        vout: coin.vout,
        value: coin.value,
        tapTree: coin.tapTree,
        tapLeafScript: coin.forfeitTapLeafScript,
        assets: (coin.assets ?? []).map((held) => ({
            assetId: held.assetId,
            amount: BigInt(held.amount),
        })),
    };
};

export const buildCarrierFill = async (
    request: TaxiFillBuildRequest,
    build: TaxiBuildFill,
    template = TAXI_FILL_TEMPLATE,
): Promise<TaxiFillGraph> => {
    const label = `carrier fill ${request.row.id}`;
    const { quote, params, descriptor } = request.quote;
    if (
        descriptor.physicalSats !== request.physicalSats ||
        params.topup !== request.contributionSats
    ) {
        throw new Error(`${label} receive quote changed its authorised carrier or loan`);
    }
    if (quote.fare.currency !== "sats") throw new Error(`${label} authorises only a sats fare`);
    const fare = canonicalDecimal(quote.fare.units, `${label} fare`);
    if (fare > request.maxFareSats) throw new Error(`${label} fare exceeds its authorised cap`);
    const changeScript = hex.decode(quote.operatorScript);
    const sponsor = {
        fund: quote.operatorInputs.map((input, index) => {
            const value = canonicalDecimal(input.value, `${label} Taxi input ${index}`);
            if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
                throw new Error(`${label} invalid Taxi input value`);
            if (input.assetPacket !== undefined)
                throw new Error(`${label} Taxi funding carries assets`);
            const tree = VtxoScript.decode(hex.decode(input.tapTree));
            let tapLeafScript: ReturnType<VtxoScript["findLeaf"]>;
            try {
                tapLeafScript = tree.findLeaf(input.spendLeaf);
            } catch (cause) {
                throw new Error(
                    `${label} Taxi input ${input.txid}:${input.vout} spend leaf ${input.spendLeaf} is not in its tap tree`,
                    { cause },
                );
            }
            return {
                txid: input.txid,
                vout: input.vout,
                value: Number(value),
                tapTree: tree.encode(),
                tapLeafScript,
            };
        }),
        netContributionSats: params.topup,
        changeScript,
        ...(fare === 0n
            ? {}
            : { fare: { script: changeScript, sats: fare, combineSatsFareWithChange: true } }),
    };
    const plan: TaxiBuildPlan = {
        fund: request.inputs.map((coin) => solverFunding(coin, label)),
        payoutScript: request.proceedsScript,
        fundingOutpoint: { txid: request.row.depositTxid!, vout: request.row.depositVout! },
        assetCarrierSats: request.physicalSats,
        sponsor,
    };
    const built = await build(request.offerHex, plan);
    if (!verifyCarrierFillPlan(built, template)) {
        throw new Error(`${label} rebuilt a graph off its own template`);
    }
    const inspected = inspectCarrierGraph(built, {
        row: request.row,
        deposit: { txid: request.row.depositTxid!, vout: request.row.depositVout! },
        selected: request.inputs,
        sponsor: quote.operatorInputs,
        proceedsScript: request.proceedsScript,
        authorised: request,
        label,
    });
    const deposit = inspected.checkpoints[inspected.depositIndex]!.getInput(0).witnessUtxo;
    if (
        !deposit ||
        hex.encode(deposit.script) !== request.row.offerPkScript.toLowerCase() ||
        deposit.amount < request.row.fromAmount
    )
        throw new Error(`${label} deposit does not match the funded offer`);
    return built;
};

export const carrierOutputIndex = (tx: Transaction, script: string, label: string): number => {
    const target = script.toLowerCase();
    let index = -1;
    for (let i = 0; i < tx.outputsLength; i++) {
        const output = tx.getOutput(i);
        if (output.script === undefined || hex.encode(output.script) !== target) continue;
        if (index !== -1) throw new Error(`${label} repeats the carrier covenant`);
        index = i;
    }
    if (index === -1) throw new Error(`${label} does not pay the maker the row named`);
    return index;
};

const assertAssetPayouts = (
    finalTx: Transaction,
    receiverIndex: number,
    proceeds: string,
    row: Pick<TaxiFillRow, "toAssetId" | "toAmount">,
    label: string,
): void => {
    if (row.toAmount <= 0n)
        throw new Error(
            `${label} sells ${row.toAmount} of ${row.toAssetId}, which is nothing to pay`,
        );
    const outputs = Array.from({ length: finalTx.outputsLength }, (_, i) => finalTx.getOutput(i));
    const groups = assetGroupsOf(finalTx, label);
    for (const group of groups) {
        const assetId = group.assetId?.toString() ?? "an issuance";
        for (const output of group.outputs) {
            if (output.amount <= 0n) continue;
            const script = outputs[output.vout]?.script;
            const where = script === undefined ? "nowhere" : hex.encode(script);
            if (output.vout !== receiverIndex && where !== proceeds) {
                throw new Error(
                    `${label} pays ${output.amount} of ${assetId} to ${where}, which is not ours`,
                );
            }
        }
    }
    const toMaker = groups
        .flatMap((group) =>
            group.outputs.map((output) => ({ assetId: group.assetId?.toString(), output })),
        )
        .filter((entry) => entry.output.vout === receiverIndex && entry.output.amount > 0n);
    const wanted = toMaker.filter((entry) => entry.assetId === row.toAssetId);
    const paid = wanted.reduce((total, entry) => total + entry.output.amount, 0n);
    if (paid !== row.toAmount || toMaker.length !== wanted.length) {
        throw new Error(
            `${label} does not pay the maker ${row.toAmount} of ${row.toAssetId} and nothing else`,
        );
    }
};

const assetGroupsOf = (tx: Transaction, label: string) => {
    try {
        return Extension.fromTx(tx).getAssetPacket()?.groups ?? [];
    } catch (error) {
        if (error instanceof ExtensionNotFoundError) return [];
        throw new Error(`${label} could not decode its asset packet: ${messageOf(error)}`, {
            cause: error,
        });
    }
};

const valueSpentBy = (checkpoint: Transaction, label: string): bigint => {
    const amount = checkpoint.getInput(0).witnessUtxo?.amount;
    if (amount === undefined)
        throw new Error(`${label} declares no witness utxo to value its input`);
    return amount;
};

export const solverSatsFlow = (
    finalTx: Transaction,
    checkpoints: readonly Transaction[],
    inputOwners: readonly (string | null)[],
    depositIndex: number,
    proceedsScript: Uint8Array,
    label: string,
): { depositValue: bigint; solverInputsSum: bigint; solverPayout: bigint } => {
    if (inputOwners[depositIndex] !== null)
        throw new Error(`${label} names no offer deposit at input ${depositIndex}`);
    const proceeds = hex.encode(proceedsScript).toLowerCase();
    return {
        depositValue: valueSpentBy(checkpoints[depositIndex]!, `${label} deposit checkpoint`),
        solverInputsSum: inputOwners.reduce(
            (total, owner, i) =>
                owner === "solver"
                    ? total + valueSpentBy(checkpoints[i]!, `${label} checkpoint ${i}`)
                    : total,
            0n,
        ),
        solverPayout: Array.from({ length: finalTx.outputsLength }, (_, i) =>
            finalTx.getOutput(i),
        ).reduce(
            (total, output) =>
                output?.script !== undefined && hex.encode(output.script) === proceeds
                    ? total + (output.amount ?? 0n)
                    : total,
            0n,
        ),
    };
};

const assertFunding = (
    inputs: ReturnType<typeof deriveJointInputs>,
    owner: "solver" | "sponsor",
    expected: readonly CarrierOutpoint[],
    label: string,
): void => {
    const selected = new Set(expected.map(({ txid, vout }) => outpointKey(txid, vout)));
    const owned = inputs.filter((input) => input.owner === owner);
    if (
        owned.length !== expected.length ||
        owned.some((input) => !selected.has(outpointKey(input.txid, input.vout)))
    )
        throw new Error(`${label} spends different ${owner} inputs than reserved`);
};

export const inspectCarrierGraph = (
    graph: TaxiFillGraph,
    expected: {
        row: TaxiFillRow;
        deposit: CarrierOutpoint;
        selected: readonly CarrierOutpoint[];
        sponsor?: readonly CarrierOutpoint[];
        proceedsScript: Uint8Array;
        authorised: TaxiAuthorisedSats;
        label: string;
    },
) => {
    const { row, deposit, selected, sponsor, proceedsScript, authorised, label } = expected;
    const finalTx = Transaction.fromPSBT(base64.decode(graph.arkTx));
    const checkpoints = graph.checkpoints.map((psbt) => Transaction.fromPSBT(base64.decode(psbt)));
    const inputs = deriveJointInputs({
        arkTx: finalTx,
        checkpoints,
        inputOwners: graph.inputOwners,
    });
    const depositIndex = inputs.findIndex(
        (input) =>
            input.owner === null && input.txid === deposit.txid && input.vout === deposit.vout,
    );
    if (depositIndex < 0)
        throw new Error(`${label} spends no offer deposit at ${deposit.txid}:${deposit.vout}`);
    assertFunding(inputs, "solver", selected, label);
    if (sponsor) assertFunding(inputs, "sponsor", sponsor, label);
    const receiverIndex = carrierOutputIndex(finalTx, row.makerPkScript, label);
    const receiver = finalTx.getOutput(receiverIndex);
    if (receiver.amount !== authorised.physicalSats)
        throw new Error(
            `${label} carries the maker ${receiver.amount} sats, not the authorised ${authorised.physicalSats}`,
        );
    const proceeds = hex.encode(proceedsScript);
    const flow = solverSatsFlow(
        finalTx,
        checkpoints,
        graph.inputOwners,
        depositIndex,
        proceedsScript,
        label,
    );
    if (flow.solverPayout <= 0n || proceeds === row.makerPkScript.toLowerCase())
        throw new Error(`${label} pays the solver proceeds nowhere`);
    assertSolverSatsFloor(flow, authorised, label);
    if (row.toAssetId === null) throw new Error(`${label} names no asset leg`);
    assertAssetPayouts(finalTx, receiverIndex, proceeds, row, label);
    return { finalTx, checkpoints, depositIndex, receiverIndex };
};
