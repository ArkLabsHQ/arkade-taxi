import { describe, expect, it, vi } from "vitest";
import {
    ArkAddress,
    asset,
    buildOffchainTx,
    CSVMultisigTapscript,
    Extension,
    MultisigTapscript,
    SingleKey,
    Transaction,
    VtxoScript,
    type ExtendedVirtualCoin,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import type { HeldWire } from "@arkade-taxi/protocol";
import { sealCustodyGraph } from "../../src/joint/index";
import { collectHeld, heldCoin, isFreeHeld } from "../../src/wallet/index";
import { ClientErrorCode } from "../../src/errors";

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
const UNITS = asset.AssetId.create("12".repeat(32), 0).toString();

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

/** What a Taxi would build: its coin first, then the owner's, and the payout at vout 1. */
const release = (
    owner: ExtendedVirtualCoin,
    payout: { sats?: bigint; script?: Uint8Array; units?: [number, bigint][] } = {},
    ownerFirst = false,
) => {
    const input = (c: { txid: string; vout: number; value: number }, tree: VtxoScript) => ({
        txid: c.txid,
        vout: c.vout,
        value: c.value,
        tapLeafScript: tree.leaves[0]!,
        tapTree: tree.encode(),
    });
    const inputs = [
        input({ txid: "bb".repeat(32), vout: 0, value: 1_330 }, taxiTree),
        input(owner, ownerTree),
    ];
    if (ownerFirst) inputs.reverse();
    const outputs = [
        { script: taxiTree.pkScript, amount: 1_130n },
        { script: payout.script ?? ownerTree.pkScript, amount: payout.sats ?? 800n },
    ];
    if (payout.units)
        outputs.push(
            Extension.create([
                asset.Packet.create([
                    asset.AssetGroup.create(
                        asset.AssetId.fromString(UNITS),
                        null,
                        [asset.AssetInput.create(ownerFirst ? 0 : 1, 5n)],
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
        completeCollect: vi.fn(async () => ({ txid: "ee".repeat(32) })),
    };
};

const identity = SingleKey.fromPrivateKey(OWNER);

describe("collectHeld", () => {
    it("signs only its own coin and its checkpoint, then completes", async () => {
        const client = taxi(release(coin()));
        await expect(collectHeld({ client, held: held(), coin: coin(), identity })).resolves.toBe(
            "ee".repeat(32),
        );
        const [, , signed] = client.completeCollect.mock.calls[0]! as unknown as [
            string,
            string,
            { arkTx: string; checkpoints: string[] },
        ];
        const tx = Transaction.fromPSBT(base64.decode(signed.arkTx));
        expect(tx.getInput(0).tapScriptSig ?? []).toHaveLength(0);
        expect(tx.getInput(1).tapScriptSig).toHaveLength(1);
        const checkpoint = Transaction.fromPSBT(base64.decode(signed.checkpoints[1]!));
        expect(checkpoint.getInput(0).tapScriptSig).toHaveLength(1);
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
                coin({
                    txid: "05".repeat(32),
                    value: 135,
                    operatorKeyTweaks: [new Uint8Array(32)],
                }),
            ],
            OWNER_KEY,
        );
        expect(picked?.txid).toBe("03".repeat(32));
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
