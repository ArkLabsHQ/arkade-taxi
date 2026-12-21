import { describe, expect, it, vi } from "vitest";
import {
    ArkAddress,
    asset,
    buildOffchainTx,
    CSVMultisigTapscript,
    ExecutorContractHandler,
    Extension,
    MultisigTapscript,
    OperatorKeyTweak,
    SingleKey,
    Transaction,
    VtxoScript,
    type ExtendedVirtualCoin,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { assetIdToWire, type HeldWire } from "@arkade-taxi/protocol";
import { sealCustodyGraph } from "../../src/joint/index";
import { collectHeld, CollectSent, heldCoin, isFreeHeld } from "../../src/wallet/index";
import { ClientErrorCode, TaxiError } from "../../src/errors";
import { taxiAssetId } from "../../src/lockup";

const SERVER = new Uint8Array(32).fill(0x61);
const TAXI = new Uint8Array(32).fill(0x62);
const OWNER = new Uint8Array(32).fill(0x63);
const key = (seed: Uint8Array) => schnorr.getPublicKey(seed);
const OWNER_KEY = hex.encode(key(OWNER));
const treeOf = (seed: Uint8Array) =>
    new VtxoScript([
        MultisigTapscript.encode({ pubkeys: [key(seed), key(SERVER)] }).script,
        CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: 144n },
            pubkeys: [key(seed)],
        }).script,
    ]);
const ownerTree = treeOf(OWNER);
const taxiTree = treeOf(TAXI);
const renewal = ExecutorContractHandler.createScript(
    ExecutorContractHandler.serializeParams({
        template: "renewal",
        owner: new Uint8Array([2, ...key(OWNER)]),
        exitDelay: 144,
        renewalWindow: 86_400,
        maxFee: 1_000,
        batchCosignerPubKey: new Uint8Array([2, ...key(TAXI)]),
        operatorPubKey: new Uint8Array([2, ...key(SERVER)]),
    }),
);
const OTHER_TWEAK = new Uint8Array(32).fill(0x11);
// Not a palindrome, so a txid read in the wrong byte order names another asset.
const UNITS = asset.AssetId.create(`${"12".repeat(31)}34`, 0).toString();

const coin = (over: Partial<ExtendedVirtualCoin> = {}, tree = ownerTree): ExtendedVirtualCoin =>
    ({
        txid: "aa".repeat(32),
        vout: 1,
        value: 600,
        script: hex.encode(tree.pkScript),
        tapTree: tree.encode(),
        forfeitTapLeafScript: tree.leaves[0],
        intentTapLeafScript: tree.leaves[0],
        expiresAtHeight: 900_000,
        createdAt: new Date(0),
        status: { confirmed: false },
        isSpent: false,
        isSwept: false,
        isUnrolled: false,
        isPreconfirmed: true,
        spentBy: "",
        commitmentTxIds: [],
        ...over,
    }) as unknown as ExtendedVirtualCoin;

const renewalCoin = (over: Partial<ExtendedVirtualCoin> = {}) => {
    const derived = ExecutorContractHandler.deriveTapscripts(renewal, {} as never);
    return coin(
        {
            txid: "0a".repeat(32),
            forfeitTapLeafScript: derived.forfeitTapLeafScript,
            intentTapLeafScript: derived.proofTapLeafScript,
            operatorKeyTweaks: derived.operatorKeyTweaks!,
            ...over,
        },
        renewal,
    );
};

const held = (over: Partial<HeldWire> = {}): HeldWire => ({
    transferId: "held-1",
    owner: "sender",
    ownerKey: OWNER_KEY,
    state: "held",
    owedSats: "200",
    fareSats: "0",
    neededSats: "130",
    collectable: true,
    expiresAt: 1_800_000_000,
    updatedAt: 1_757_000_000,
    ...over,
});

/**
 * What a Taxi would build: its coin first, then the owner's under the coin's own leaf and
 * tweaks, and the payout at vout 1.
 */
const release = (
    owner: ExtendedVirtualCoin,
    payout: {
        sats?: bigint;
        script?: Uint8Array;
        units?: [number, bigint][];
        unitsIn?: number;
        ownerTweaks?: Uint8Array[];
        taxiTweaks?: Uint8Array[];
    } = {},
    ownerFirst = false,
) => {
    const tweaked = <T extends object>(input: T, tweaks?: Uint8Array[]) =>
        tweaks?.length ? { ...input, operatorKeyTweaks: tweaks } : input;
    const inputs = [
        tweaked(
            {
                txid: "bb".repeat(32),
                vout: 0,
                value: 1_330,
                tapLeafScript: taxiTree.leaves[0]!,
                tapTree: taxiTree.encode(),
            },
            payout.taxiTweaks,
        ),
        tweaked(
            {
                txid: owner.txid,
                vout: owner.vout,
                value: owner.value,
                tapLeafScript: owner.forfeitTapLeafScript,
                tapTree: owner.tapTree,
            },
            "ownerTweaks" in payout ? payout.ownerTweaks : owner.operatorKeyTweaks,
        ),
    ];
    if (ownerFirst) inputs.reverse();
    const outputs = [
        { script: taxiTree.pkScript, amount: 1_130n },
        { script: payout.script ?? hex.decode(owner.script), amount: payout.sats ?? 800n },
    ];
    if (payout.units)
        outputs.push(
            Extension.create([
                asset.Packet.create([
                    asset.AssetGroup.create(
                        asset.AssetId.fromString(UNITS),
                        null,
                        [
                            asset.AssetInput.create(
                                payout.unitsIn ?? (ownerFirst ? 0 : 1),
                                payout.units.reduce((sum, [, units]) => sum + units, 0n),
                            ),
                        ],
                        payout.units.map(([vout, units]) => asset.AssetOutput.create(vout, units)),
                        [],
                    ),
                ]),
            ]).txOut(),
        );
    const { arkTx, checkpoints } = buildOffchainTx(
        inputs,
        outputs,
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

const taxi = (
    graph: ReturnType<typeof release>,
    over: { graphId?: string; payout?: string } = {},
) => {
    const payout = Transaction.fromPSBT(base64.decode(graph.arkTx)).getOutput(1).amount!;
    return {
        prepareCollect: vi.fn(async () => ({
            transferId: "held-1",
            graphId: over.graphId ?? graph.graphId,
            arkTx: graph.arkTx,
            checkpoints: [...graph.checkpoints],
            payoutSats: over.payout ?? payout.toString(),
        })),
        completeCollect: vi.fn(async () => ({
            txid: Transaction.fromPSBT(base64.decode(graph.arkTx)).id,
        })),
    };
};

const identity = SingleKey.fromPrivateKey(OWNER);

describe("collectHeld", () => {
    it("signs only its own coin and its checkpoint, then completes", async () => {
        const client = taxi(release(coin()));
        const beforeSubmit = vi.fn();
        const txid = await collectHeld({
            client,
            held: held(),
            coin: coin(),
            identity,
            beforeSubmit,
        });
        expect(beforeSubmit).toHaveBeenCalledWith(txid);
        expect(beforeSubmit).toHaveBeenCalledBefore(client.completeCollect);
        const [, , signed] = client.completeCollect.mock.calls[0]! as unknown as [
            string,
            string,
            { arkTx: string; checkpoints: string[] },
        ];
        const tx = Transaction.fromPSBT(base64.decode(signed.arkTx));
        expect(txid).toBe(tx.id);
        expect(tx.getInput(0).tapScriptSig ?? []).toHaveLength(0);
        expect(tx.getInput(1).tapScriptSig).toHaveLength(1);
        const checkpoint = Transaction.fromPSBT(base64.decode(signed.checkpoints[1]!));
        expect(checkpoint.getInput(0).tapScriptSig).toHaveLength(1);
    });

    it("keeps an ambiguous submission when the Taxi substitutes the release id", async () => {
        const client = taxi(release(coin()));
        client.completeCollect.mockResolvedValueOnce({ txid: "ee".repeat(32) });
        await expect(
            collectHeld({ client, held: held(), coin: coin(), identity }),
        ).rejects.toMatchObject({
            mayHaveSubmitted: true,
        });
    });

    it("signs when the payout returns the coin's units", async () => {
        const owner = coin({ assets: [{ assetId: UNITS, amount: 5n }] });
        const client = taxi(release(owner, { units: [[1, 5n]] }));
        await collectHeld({ client, held: held(), coin: owner, identity });
        expect(client.completeCollect).toHaveBeenCalledOnce();
    });

    it.each([
        ["pays less than the coin plus what is owed", () => taxi(release(coin(), { sats: 799n }))],
        [
            "pays a script that is not the coin's",
            () => taxi(release(coin(), { script: taxiTree.pkScript })),
        ],
        ["spends the coin first", () => taxi(release(coin(), {}, true))],
        ["names another graph", () => taxi(release(coin()), { graphId: "ab".repeat(32) })],
        ["misstates the payout", () => taxi(release(coin()), { payout: "1" })],
    ])("refuses a release that %s", async (_name, make) => {
        const client = make();
        await expect(
            collectHeld({ client, held: held(), coin: coin(), identity }),
        ).rejects.toMatchObject({ code: ClientErrorCode.CollectRefused });
        expect(client.completeCollect).not.toHaveBeenCalled();
    });

    it("refuses a release that keeps the coin's units", async () => {
        const owner = coin({ assets: [{ assetId: UNITS, amount: 5n }] });
        const client = taxi(release(owner, { units: [[0, 5n]] }));
        await expect(collectHeld({ client, held: held(), coin: owner, identity })).rejects.toThrow(
            /carries 0 of 5 units/,
        );
        expect(client.completeCollect).not.toHaveBeenCalled();
    });

    it("pays units the Taxi holds net of their fare, read from the wire's byte order", async () => {
        const entry = held({
            asset: { assetId: assetIdToWire(taxiAssetId(UNITS)), owedUnits: "7", fareUnits: "2" },
        });
        const client = taxi(
            release(coin(), {
                units: [
                    [0, 2n],
                    [1, 5n],
                ],
                unitsIn: 0,
            }),
        );
        await collectHeld({ client, held: entry, coin: coin(), identity });
        expect(client.completeCollect).toHaveBeenCalledOnce();

        const short = taxi(
            release(coin(), {
                units: [
                    [0, 3n],
                    [1, 4n],
                ],
                unitsIn: 0,
            }),
        );
        await expect(
            collectHeld({ client: short, held: entry, coin: coin(), identity }),
        ).rejects.toThrow(/carries 4 of 5 units/);
    });

    it.each<[string, boolean]>([
        ["custody_release_unconfirmed", true],
        [ClientErrorCode.Network, true],
        ["database_busy", true],
        ["custody_release_stale", false],
        ["custody_release_input_conflict", false],
        ["not_ready", false],
        ["runtime_unsafe", false],
        ["shutting_down", false],
        ["custody_release_unavailable", false],
    ])("after %s, says whether the payout may still land", async (code, may) => {
        const client = taxi(release(coin()));
        client.completeCollect.mockRejectedValueOnce(new TaxiError(code, "x"));
        const thrown = await collectHeld({ client, held: held(), coin: coin(), identity }).catch(
            (e: unknown) => e,
        );
        expect(thrown).toBeInstanceOf(CollectSent);
        expect((thrown as CollectSent).mayHaveSubmitted).toBe(may);
    });

    it("sends an Executor renewal coin's tweaks and signs the release that carries them", async () => {
        const owner = renewalCoin();
        const client = taxi(release(owner));
        await collectHeld({ client, held: held(), coin: owner, identity });
        expect(client.prepareCollect).toHaveBeenCalledWith(
            "held-1",
            expect.objectContaining({ operatorKeyTweaks: renewal.operatorKeyTweaks }),
        );
        expect(client.completeCollect).toHaveBeenCalledOnce();
    });

    it.each([
        ["drops the owner input's tweak", renewalCoin, { ownerTweaks: undefined }],
        ["alters the owner input's tweak", renewalCoin, { ownerTweaks: [OTHER_TWEAK] }],
        [
            "adds to the owner input's tweaks",
            renewalCoin,
            { ownerTweaks: [...renewal.operatorKeyTweaks, OTHER_TWEAK] },
        ],
        ["tweaks the Taxi's input", renewalCoin, { taxiTweaks: [OTHER_TWEAK] }],
        ["tweaks an ordinary coin's input", () => coin(), { ownerTweaks: [OTHER_TWEAK] }],
    ])("refuses a release that %s", async (_name, make, shape) => {
        const owner = make();
        const client = taxi(release(owner, shape));
        await expect(
            collectHeld({ client, held: held(), coin: owner, identity }),
        ).rejects.toMatchObject({
            code: ClientErrorCode.CollectRefused,
            message: expect.stringMatching(/operator key tweaks/),
        });
        expect(client.completeCollect).not.toHaveBeenCalled();
    });

    it("refuses a release whose operator key tweak field it cannot read", async () => {
        const owner = renewalCoin();
        const graph = release(owner, { ownerTweaks: undefined });
        const tx = Transaction.fromPSBT(base64.decode(graph.arkTx));
        const [field, value] = OperatorKeyTweak.encode(renewal.operatorKeyTweaks);
        tx.updateInput(1, { unknown: [[field, value.subarray(1)]] });
        const client = taxi(
            sealCustodyGraph({
                arkTx: base64.encode(tx.toPSBT()),
                checkpoints: [...graph.checkpoints],
            }),
        );
        await expect(collectHeld({ client, held: held(), coin: owner, identity })).rejects.toThrow(
            /malformed operator key tweak/,
        );
        expect(client.completeCollect).not.toHaveBeenCalled();
    });

    it("asks nothing of the Taxi for an entry it cannot collect", async () => {
        const client = taxi(release(coin()));
        await expect(
            collectHeld({ client, held: held({ collectable: false }), coin: coin(), identity }),
        ).rejects.toMatchObject({ code: ClientErrorCode.CollectRefused });
        expect(client.prepareCollect).not.toHaveBeenCalled();
    });
});

describe("heldCoin", () => {
    it("takes the smallest coin that brings enough, on a leaf naming the sender", () => {
        const picked = heldCoin(
            held(),
            [
                coin({ txid: "01".repeat(32), value: 129 }),
                coin({ txid: "02".repeat(32), value: 900 }),
                coin({ txid: "03".repeat(32), value: 140 }),
                coin({ txid: "04".repeat(32), value: 131 }, taxiTree),
            ],
            OWNER_KEY,
        );
        expect(picked?.txid).toBe("03".repeat(32));
    });

    it("takes an Executor renewal coin, whose spend leaf is the sender's and the Arkade Service's", () => {
        const plain = coin({ txid: "03".repeat(32), value: 140 });
        expect(heldCoin(held(), [plain, renewalCoin({ value: 135 })], OWNER_KEY)?.txid).toBe(
            "0a".repeat(32),
        );
        const address = new ArkAddress(key(SERVER), renewal.tweakedPublicKey, "ark").encode();
        const entry = held({ owner: "receiver", ownerKey: undefined, receiverAddress: address });
        expect(heldCoin(entry, [plain, renewalCoin()], OWNER_KEY)?.txid).toBe("0a".repeat(32));
    });

    it("takes a receiver's coin only at the address the payment was for", () => {
        const address = new ArkAddress(key(SERVER), ownerTree.tweakedPublicKey, "ark").encode();
        const entry = held({ owner: "receiver", ownerKey: undefined, receiverAddress: address });
        const other = coin({ txid: "01".repeat(32) }, taxiTree);
        expect(heldCoin(entry, [other, coin()], OWNER_KEY)?.txid).toBe("aa".repeat(32));
        expect(heldCoin(entry, [other], OWNER_KEY)).toBeUndefined();
    });

    it("never takes a coin for another sender's row", () => {
        expect(heldCoin(held({ ownerKey: "0d".repeat(32) }), [coin()], OWNER_KEY)).toBeUndefined();
    });

    it("takes a sender's coin only on a leaf of the sender and one other key", () => {
        const shared = new VtxoScript([
            MultisigTapscript.encode({ pubkeys: [key(OWNER), key(SERVER), key(TAXI)] }).script,
            CSVMultisigTapscript.encode({
                timelock: { type: "blocks", value: 144n },
                pubkeys: [key(OWNER)],
            }).script,
        ]);
        expect(heldCoin(held(), [coin({}, shared)], OWNER_KEY)).toBeUndefined();
    });

    it("reads an entry as free only when neither fare takes anything", () => {
        expect(isFreeHeld(held())).toBe(true);
        expect(isFreeHeld(held({ fareSats: "1" }))).toBe(false);
        expect(
            isFreeHeld(
                held({
                    asset: {
                        assetId: { txid: "12".repeat(32), groupIndex: 0 },
                        owedUnits: "5",
                        fareUnits: "1",
                    },
                }),
            ),
        ).toBe(false);
    });
});
