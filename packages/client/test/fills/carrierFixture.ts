import { vi } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import {
    ArkAddress,
    arkade,
    createAssetPacket,
    CSVMultisigTapscript,
    EmulatorPacket,
    Extension,
    MultisigTapscript,
    P2A,
    SingleKey,
    Transaction,
    VtxoScript,
} from "@arkade-os/sdk";
import {
    createCarrierConflictCanceller,
    createCarrierPinLedger,
    createTaxiCarrier,
    createTaxiReceiveCarrierObserver,
    createTaxiReceiveCarrierSettler,
    decodeTaxiAttempt,
    detachTaxiJsonObject,
    encodeTaxiAttempt,
    TAXI_FILL_TEMPLATE,
    type CarrierChainReader,
    type CarrierConflictArk,
    type CarrierConflictDeps,
    type CarrierOutpoint,
    type TaxiAttempt,
    type TaxiAttemptRecord,
    type TaxiAttemptStore,
    type TaxiCarrierComposition,
    type TaxiCarrierProofDeps,
    type TaxiCarrierSettleDeps,
    type TaxiCarrierTerms,
    type TaxiCoin,
    type TaxiFillGraph,
    type TaxiFillRow,
    type TaxiJsonObject,
    type TaxiQuarantinedAttempt,
} from "../../src/fills";
import { digestJointGraph } from "../../src/joint/jointGraph";

export const seed = (n: number) => new Uint8Array(32).fill(n);
export const SERVER_KEY = schnorr.getPublicKey(seed(0x59));
export const solver = SingleKey.fromPrivateKey(seed(0x53));
export const taxi = SingleKey.fromPrivateKey(seed(0x54));
export const solverKey = schnorr.getPublicKey(seed(0x53));
export const taxiKey = schnorr.getPublicKey(seed(0x54));
export const GATE_SCRIPT = new Uint8Array([0x51]);
export const gateKey = arkade.computeArkadeScriptPublicKey(SERVER_KEY, GATE_SCRIPT);
export const UNROLL = CSVMultisigTapscript.encode({
    timelock: { type: "blocks", value: 10n },
    pubkeys: [SERVER_KEY],
});
const CHECKPOINT = UNROLL.script;
export const payTo = (n: number) => hex.decode(`5120${hex.encode(schnorr.getPublicKey(seed(n)))}`);
export const ASSET = `${"12".repeat(32)}0000`;
export const me = hex.encode(solverKey);
export const DEPOSIT_TXID = "71".repeat(32);
export const FUNDING_TXID = "72".repeat(32);
export const DIRECTED_NONCE = "asset-swap-directed-nonce";
export const DIRECTED_NONCE_V2 = "asset-swap-directed-nonce-v2";

const spendEdge = (leaf: Uint8Array, n: number) => {
    const source = new VtxoScript([leaf]);
    const next = new VtxoScript([CHECKPOINT, leaf]);
    const checkpoint = new Transaction({ version: 3, lockTime: 0 });
    checkpoint.addInput({
        txid: seed(n),
        index: 0,
        witnessUtxo: { script: source.pkScript, amount: 1_000n },
        tapLeafScript: source.leaves,
    });
    checkpoint.addOutput({ script: next.pkScript, amount: 1_000n });
    checkpoint.addOutput(P2A);
    const input = {
        txid: checkpoint.id,
        index: 0,
        witnessUtxo: { script: next.pkScript, amount: 1_000n },
        tapLeafScript: [next.findLeaf(hex.encode(leaf))],
    };
    return { checkpoint, input };
};

export const directedFill = (
    depositKeys = [solverKey, gateKey],
    paid = false,
    reordered = false,
): TaxiFillGraph => {
    const edges = [
        spendEdge(MultisigTapscript.encode({ pubkeys: depositKeys }).script, 0x71),
        spendEdge(MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script, 0x72),
        spendEdge(MultisigTapscript.encode({ pubkeys: [taxiKey, SERVER_KEY] }).script, 0x73),
    ];
    if (reordered) edges.reverse();
    const ark = new Transaction({ version: 3, lockTime: 0 });
    for (const { input } of edges) ark.addInput(input);
    const gate = EmulatorPacket.create([{ vin: reordered ? 2 : 0, script: GATE_SCRIPT }]);
    if (paid) {
        const held = [{ assetId: ASSET, amount: 100n }];
        const outputs = [
            [payTo(0xa1), 330n],
            [payTo(0xc3), 2_000n],
            [payTo(0xb2), 670n],
        ] as const;
        for (const [script, amount] of reordered ? [...outputs].reverse() : outputs)
            ark.addOutput({ script, amount });
        ark.addOutput(
            Extension.create([
                createAssetPacket(new Map([[1, held]]), [
                    ...(reordered ? [{ address: "" }, { address: "" }] : []),
                    { address: "", assets: held },
                ]),
                gate,
            ]).txOut(),
        );
    } else {
        ark.addOutput({ script: payTo(0xa1), amount: 2_000n });
        ark.addOutput({ script: payTo(0xb2), amount: 1_000n });
        ark.addOutput(Extension.create([gate]).txOut());
    }
    const plan = {
        arkTx: base64.encode(ark.toPSBT()),
        checkpoints: edges.map(({ checkpoint }) => base64.encode(checkpoint.toPSBT())),
        inputOwners: reordered ? ["sponsor", "solver", null] : [null, "solver", "sponsor"],
    };
    return { ...plan, graphId: digestJointGraph(plan, TAXI_FILL_TEMPLATE) };
};

export const txOf = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));
export const keysOn = (psbt: string, index: number) =>
    (txOf(psbt).getInput(index).tapScriptSig ?? []).map(([data]) => hex.encode(data.pubKey)).sort();

export const CARRIER_TERMS: TaxiCarrierTerms = {
    mode: "recycle_receiver",
    quoteId: "q-1",
    physicalSats: 330n,
    loanSats: 330n,
    receiptSats: 0n,
    serviceFareSats: 0n,
    pricedSats: 0n,
    expiresAt: 1_600,
    taxiUrl: "https://taxi.example",
    taxiKey: "cc".repeat(32),
};

export const rowFor = (over: Partial<TaxiFillRow> = {}): TaxiFillRow => ({
    id: "row",
    rfqId: "row",
    pair: `arkade:BTC->arkade:${ASSET}`,
    fromAssetId: null,
    fromAmount: 20_000n,
    toAssetId: ASSET,
    toAmount: 100n,
    makerPkScript: hex.encode(payTo(0xa1)),
    makerPublicKey: "bb".repeat(32),
    offerPkScript: `5120${"dd".repeat(32)}`,
    offerAddress: "ark1qoffer",
    solverPubkey: me,
    validUntil: 1_500,
    depositTxid: DEPOSIT_TXID,
    depositVout: 0,
    contractVersion: DIRECTED_NONCE_V2,
    carrierTerms: CARRIER_TERMS,
    ...over,
});

const funding = new VtxoScript([
    MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script,
]);

export const COIN: TaxiCoin = {
    txid: FUNDING_TXID,
    vout: 0,
    value: 5_000,
    expiresAtHeight: 2_000,
    assets: [{ assetId: ASSET, amount: 100n }],
    tapTree: funding.encode(),
    forfeitTapLeafScript: funding.leaves[0]!,
    script: hex.encode(funding.pkScript),
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export class MemoryAttemptStore implements TaxiAttemptStore {
    parked = false;
    readonly attempts = new Map<string, TaxiAttempt>();
    readonly refused = new Map<string, string>();

    constructor(private readonly row: TaxiFillRow = rowFor()) {}

    private matches(id: string, expected: TaxiAttempt): boolean {
        const current = this.attempts.get(id);
        return current !== undefined && encodeTaxiAttempt(current) === encodeTaxiAttempt(expected);
    }

    async startCarrierWrite<T>(id: string, expected: TaxiAttempt, start: () => Promise<T>) {
        if (this.parked || !this.matches(id, expected)) throw new Error("inactive attempt");
        return start();
    }

    async readCarrierAttempt(id: string): Promise<TaxiAttempt | null> {
        const attempt = this.attempts.get(id);
        return attempt === undefined ? null : decodeTaxiAttempt(encodeTaxiAttempt(attempt));
    }

    async prepareCarrierAttempt(id: string, snapshot: TaxiJsonObject): Promise<boolean> {
        if (this.attempts.has(id) || this.refused.has(id)) return false;
        this.attempts.set(id, {
            phase: "prepared",
            snapshot: detachTaxiJsonObject(snapshot, "snapshot"),
        });
        return true;
    }

    async bindCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        binding: TaxiJsonObject,
    ): Promise<boolean> {
        if (expected.phase !== "prepared" || !this.matches(id, expected)) return false;
        this.attempts.set(id, {
            phase: "quoted",
            snapshot: expected.snapshot,
            binding: detachTaxiJsonObject(binding, "binding"),
        });
        return true;
    }

    async markCarrierAttemptSubmitting(id: string, expected: TaxiAttempt): Promise<boolean> {
        if (expected.phase !== "quoted" || !this.matches(id, expected)) return false;
        this.attempts.set(id, { ...expected, phase: "submitting" });
        return true;
    }

    async settleCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        fillTxid: string,
    ): Promise<boolean> {
        if (
            (expected.phase !== "submitting" && expected.phase !== "cancelling") ||
            !this.matches(id, expected)
        )
            return false;
        this.attempts.set(id, { ...expected, phase: "settled", fillTxid });
        return true;
    }

    async cancelCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        next: TaxiAttempt,
    ): Promise<boolean> {
        if (expected.phase !== "submitting" || next.phase !== "cancelling")
            throw new Error(
                `carrier attempt ${id} cannot go '${expected.phase}' -> '${next.phase}'`,
            );
        const before = detachTaxiJsonObject(expected.binding ?? {}, "binding");
        const after = detachTaxiJsonObject(next.binding ?? {}, "binding");
        if (
            !same(
                detachTaxiJsonObject(next.snapshot, "snapshot"),
                detachTaxiJsonObject(expected.snapshot, "snapshot"),
            )
        )
            throw new Error(`carrier attempt ${id} cannot replace its snapshot while cancelling`);
        if (
            Object.keys(before).some(
                (key) => !Object.hasOwn(after, key) || !same(after[key], before[key]),
            )
        )
            throw new Error(
                `carrier attempt ${id} cannot rewrite its binding while cancelling, only extend it`,
            );
        if (!this.matches(id, expected)) return false;
        this.attempts.set(id, decodeTaxiAttempt(encodeTaxiAttempt(next)));
        return true;
    }

    async refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean> {
        if (this.attempts.has(id) || this.refused.has(id)) return false;
        this.refused.set(id, reason);
        return true;
    }

    async refuseNeverSubmittedCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean> {
        if (
            (expected.phase !== "prepared" && expected.phase !== "quoted") ||
            !this.matches(id, expected)
        )
            return false;
        this.attempts.set(id, { ...expected, phase: "not_submitted" });
        this.refused.set(id, reason);
        return true;
    }

    async refuseExpiredCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean> {
        if (expected.phase !== "submitting" || !this.matches(id, expected)) return false;
        this.attempts.set(id, { ...expected, phase: "not_submitted" });
        this.refused.set(id, reason);
        return true;
    }

    async refuseCancelledCarrierAttempt(
        id: string,
        expected: TaxiAttempt,
        reason: string,
    ): Promise<boolean> {
        if (expected.phase !== "cancelling" || !this.matches(id, expected)) return false;
        this.attempts.set(id, { ...expected, phase: "cancelled" });
        this.refused.set(id, reason);
        return true;
    }

    async listUnresolvedCarrierAttempts(): Promise<{
        records: readonly TaxiAttemptRecord[];
        quarantined: readonly TaxiQuarantinedAttempt[];
    }> {
        const records = [...this.attempts]
            .filter(
                ([, attempt]) => !["settled", "not_submitted", "cancelled"].includes(attempt.phase),
            )
            .map(([id, attempt]) => ({
                row: { ...this.row, id },
                attempt: decodeTaxiAttempt(encodeTaxiAttempt(attempt)),
            }));
        return { records, quarantined: [] };
    }
}

export const seedSubmitting = (
    store: MemoryAttemptStore,
    options: {
        id?: string;
        inputs?: readonly CarrierOutpoint[];
        graph?: TaxiFillGraph;
        provider?: string;
        toAmount?: bigint;
    } = {},
) => {
    const id = options.id ?? "row";
    const graph = options.graph ?? directedFill(undefined, true);
    const inputs = options.inputs ?? [{ txid: FUNDING_TXID, vout: 0 }];
    const attempt: TaxiAttempt = {
        phase: "submitting",
        snapshot: {
            inputs: inputs.map(({ txid, vout }) => ({ txid, vout })),
            operation: id,
            provider: options.provider ?? "https://taxi.example",
            offer: "00",
            deposit: { txid: DEPOSIT_TXID, vout: 0 },
            quote: { id: "q-1", expires_at: 1_600 },
            input_expiry_floor: { kind: "height", value: "1500" },
            proceeds_script: hex.encode(payTo(0xc3)),
            physical_sats: "330",
            contribution_sats: "330",
            max_fare_sats: "0",
            valid_until: 1_530,
        },
        binding: {
            operation_id: id,
            quote_id: "q-1",
            expires_at: 1_530,
            graph: {
                id: graph.graphId,
                ark_tx: graph.arkTx,
                checkpoints: [...graph.checkpoints],
                input_owners: [...graph.inputOwners],
            },
        },
    };
    store.attempts.set(id, attempt);
    return { attempt, graph };
};

export const emptyChain: CarrierChainReader = {
    getVtxos: async () => ({ vtxos: [] }),
    getVirtualTxs: async () => ({ txs: [] }),
};

export const defaultArk: CarrierConflictArk = {
    submitTx: async (arkTx: string, checkpoints: string[]) =>
        ({ arkTxid: txOf(arkTx).id, signedCheckpointTxs: checkpoints }) as never,
    finalizeTx: async () => {},
    getPendingTxs: async () => [],
};

export const observerFor = (store: TaxiAttemptStore, over: Partial<TaxiCarrierProofDeps> = {}) =>
    createTaxiReceiveCarrierObserver({
        store,
        chain: emptyChain,
        pins: createCarrierPinLedger(),
        cancel: async () => ({ status: "pending" as const }),
        ...over,
    }).reconcile;

export const cancellerFor = (store: TaxiAttemptStore, over: Partial<CarrierConflictDeps> = {}) =>
    createCarrierConflictCanceller({
        store,
        chain: emptyChain,
        pins: createCarrierPinLedger(),
        ark: () => defaultArk,
        serverUnrollScript: () => UNROLL,
        signer: solver,
        coins: async () => [],
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        now: () => 100_000,
        ...over,
    });

export const carrierFor = async (
    store: TaxiAttemptStore,
    over: Partial<TaxiCarrierComposition> = {},
) =>
    (
        await createTaxiCarrier({
            taxiUrl: "https://taxi.example",
            policy: { isMainnet: false, allowPrivate: true },
            quoteValiditySeconds: 30,
            store,
            chain: emptyChain,
            pins: createCarrierPinLedger(),
            trust: {
                dustSats: 330n,
                vtxoMinAmount: 330n,
                hrp: "tark",
                locktimeDomain: "height",
                inputExpiryMargin: 10n,
            },
            maxServiceFareSats: 330n,
            coins: async () => [],
            reserved: () => new Set(),
            reserve: () => () => {},
            ark: () => defaultArk,
            serverUnrollScript: () => UNROLL,
            identity: solver,
            serverKey: () => SERVER_KEY,
            offerHex: () => "00",
            proceedsAddress: new ArkAddress(SERVER_KEY, solverKey, "tark").encode(),
            buildFill: async () => {
                throw new Error("planner unused");
            },
            solverKeys: [me],
            now: () => 1_000,
            ...over,
        })
    ).reconcile;

export const reservationLedger = () => {
    const held = new Set<string>();
    return {
        reserved: () => new Set(held),
        reserve: (outpoints: readonly CarrierOutpoint[]) => {
            const keys = outpoints.map(({ txid, vout }) => `${txid}:${vout}`);
            for (const key of keys) held.add(key);
            return () => {
                for (const key of keys) held.delete(key);
            };
        },
    };
};

export const settlementChain = (
    finalTx: Transaction,
    checkpoint: Transaction,
    makerVout: number | null | (() => number | null) = 0,
): CarrierChainReader => ({
    getVtxos: async ({ outpoints }) => {
        const vout = typeof makerVout === "function" ? makerVout() : makerVout;
        return {
            vtxos: outpoints.flatMap((point) =>
                point.txid === DEPOSIT_TXID
                    ? [{ ...point, spentBy: checkpoint.id }]
                    : vout === null || (point.txid === finalTx.id && point.vout === vout)
                      ? [point]
                      : [],
            ),
        };
    },
    getVirtualTxs: async () => ({
        txs: [base64.encode(checkpoint.toPSBT()), base64.encode(finalTx.toPSBT())],
    }),
});

const unchanged = async (graph: TaxiFillGraph) => graph;

export const settleCase = async (
    options: {
        store?: MemoryAttemptStore;
        row?: TaxiFillRow;
        contractVersion?: string | null;
        post?: () => Promise<unknown>;
        over?:
            | Partial<TaxiCarrierSettleDeps>
            | ((store: MemoryAttemptStore) => Partial<TaxiCarrierSettleDeps>);
    } = {},
) => {
    const row =
        options.row ??
        rowFor({
            contractVersion:
                options.contractVersion === undefined ? DIRECTED_NONCE_V2 : options.contractVersion,
        });
    const store = options.store ?? new MemoryAttemptStore(row);
    const floor = { kind: "height" as const, value: 1_500n };
    const atPost: (TaxiAttempt | null)[] = [];
    const readAtPost = store.readCarrierAttempt.bind(store);
    const submitFill = vi.fn(async (_request: unknown): Promise<never> => {
        atPost.push(await readAtPost(row.id));
        return (options.post ? await options.post() : {}) as never;
    });
    const pins = createCarrierPinLedger();
    const wallet = reservationLedger();
    const unanswered = new Set<string>();
    const overrides =
        typeof options.over === "function" ? options.over(store) : (options.over ?? {});
    const settle = createTaxiReceiveCarrierSettler({
        store,
        taxiFor: () => ({ provider: "https://taxi.example", fills: { submitFill } }),
        resolve: async () => ({ inputExpiryFloor: floor, expiresAt: 1_600 }) as never,
        receiveQuote: async () =>
            ({
                quote: { inputExpiryFloor: { kind: "height", value: "1500" } },
                descriptor: { expiresAt: 1_600 },
            }) as never,
        coins: async () => [COIN],
        reserved: wallet.reserved,
        reserve: wallet.reserve,
        pins,
        dustSats: 330n,
        offerHex: () => "00",
        proceedsScript: payTo(0xc3),
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        fill: { rebuild: async () => directedFill(undefined, true), sign: unchanged },
        now: () => 1_000,
        unanswered,
        ...overrides,
    }).settle;
    const outcome = await settle(row).catch((error: unknown) => error);
    return {
        store,
        row,
        coin: COIN,
        pins,
        wallet,
        unanswered,
        atPost,
        submitFill,
        outcome,
    };
};
