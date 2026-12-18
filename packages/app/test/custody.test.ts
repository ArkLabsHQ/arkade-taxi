import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    buildOffchainTx,
    CLTVMultisigTapscript,
    ConditionMultisigTapscript,
    CSVMultisigTapscript,
    decodeTapscript,
    ExecutorContractHandler,
    Extension,
    getArkPsbtFields,
    MultisigTapscript,
    OperatorKeyTweak,
    SingleKey,
    Transaction,
    VtxoScript,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { type JointGraph, deriveJointInputs } from "@arkade-taxi/client";
import type { Advance, Outpoint } from "@arkade-taxi/core";
import {
    CustodyReleaseInputConflictError,
    openStore,
    type AdvanceRepository,
    type CustodyRepository,
} from "@arkade-taxi/db";
import {
    assertCustodyReleaseAuthorised,
    buildCustodyReleaseGraph,
    createCustodyReconciler,
    createCustodyReleaser,
    custodySolvencyView,
    CustodyAwaitingLiquidityError,
    entitleCustodyOwner,
    planCustodyRelease,
    type CustodyCoin,
    type CustodyOutcome,
    type CustodyPrepared,
    type CustodyReleasePlan,
    type CustodyReleaser,
} from "../src/custody";
import { swapAssetId } from "../src/proceeds";
import { ServiceError } from "../src/errors";

const WINDOW = 8_640_000;
const INT64_MAX = 9_223_372_036_854_775_807n;
const V2_DEADLINE = 1_757_000_000n + 8_640_000n;
const RECLAIM = "12".repeat(32);
const TIP = { hash: "34".repeat(32), height: 700_000 };
const HELD_AT = 1_757_001_000;
const DUE = HELD_AT + WINDOW;
const DUST = 330n;

const OWNER_SEED = new Uint8Array(32).fill(21);
const SERVER_SEED = new Uint8Array(32).fill(22);
const STRANGER_SEED = new Uint8Array(32).fill(23);
const ownerX = schnorr.getPublicKey(OWNER_SEED);
const serverX = schnorr.getPublicKey(SERVER_SEED);
const ASSET = { txid: new Uint8Array(32).fill(9), groupIndex: 0 };

const strangerX = schnorr.getPublicKey(STRANGER_SEED);
const tree = new VtxoScript([
    MultisigTapscript.encode({ pubkeys: [ownerX, serverX] }).script,
    CSVMultisigTapscript.encode({ timelock: { type: "blocks", value: 144n }, pubkeys: [ownerX] })
        .script,
]);
const strangerTree = new VtxoScript([
    MultisigTapscript.encode({ pubkeys: [strangerX, serverX] }).script,
]);
const renewal = ExecutorContractHandler.createScript(
    ExecutorContractHandler.serializeParams({
        template: "renewal",
        owner: new Uint8Array([2, ...ownerX]),
        exitDelay: 144,
        renewalWindow: 86_400,
        maxFee: 1_000,
        batchCosignerPubKey: new Uint8Array([2, ...strangerX]),
        operatorPubKey: new Uint8Array([2, ...serverX]),
    }),
);
const renewalLeaf = hex.decode(renewal.forfeitScript);
const tweaksOf = (tx: Transaction, index: number) =>
    getArkPsbtFields(tx, index, OperatorKeyTweak).flat().map(hex.encode);
const unroll = CSVMultisigTapscript.encode({
    timelock: { type: "blocks", value: 10n },
    pubkeys: [serverX],
});
const coin = (txid: string, value: number) => ({
    txid,
    vout: 0,
    value,
    tapLeafScript: tree.leaves[0],
    tapTree: tree.encode(),
});

const TAXI_COIN = { txid: "a1".repeat(32), vout: 0 };
const TAXI_CUSTODY_COIN = {
    ...TAXI_COIN,
    value: 1_330n,
    tapTree: tree.encode(),
    spendLeaf: tree.scripts[0]!,
    assets: [],
};
const OWNER_COIN_SATS = 600n;
const OWNER_COIN = {
    txid: "bb".repeat(32),
    vout: 0,
    value: OWNER_COIN_SATS,
    tapTree: tree.encode(),
    spendLeaf: tree.scripts[0]!,
    assets: [],
};

/** Taxi inputs first, the owner's last — the shape the authoriser pins. */
const releaseGraph = async (
    seed: Uint8Array | null,
    outputs = [
        { script: new Uint8Array([0x51, 0x20, ...new Uint8Array(32).fill(0xc3)]), amount: 330n },
        { script: tree.pkScript, amount: 1_600n },
    ],
    ownerTweaks?: Uint8Array[],
): Promise<JointGraph> => {
    const owner = coin("bb".repeat(32), Number(OWNER_COIN_SATS));
    const { arkTx, checkpoints } = buildOffchainTx(
        [
            coin(TAXI_COIN.txid, 1_330),
            ownerTweaks ? { ...owner, operatorKeyTweaks: ownerTweaks } : owner,
        ],
        outputs,
        unroll,
    );
    const signer = seed ? SingleKey.fromPrivateKey(seed) : undefined;
    const ark = signer ? await signer.sign(arkTx.clone(), [1]) : arkTx;
    const cps = await Promise.all(
        checkpoints.map(async (cp, i) =>
            signer && i === 1 ? await signer.sign(cp.clone(), [0]) : cp,
        ),
    );
    return {
        arkTx: base64.encode(ark.toPSBT()),
        checkpoints: cps.map((c) => base64.encode(c.toPSBT())),
        graphId: "cd".repeat(32),
        inputOwners: ["taxi", "owner"],
    };
};

function advance(overrides: Partial<Advance> = {}): Advance {
    const result: Advance = {
        id: "adv-1",
        state: "locked",
        receiverKey: tree.tweakedPublicKey,
        senderKey: new Uint8Array(32).fill(0xb2),
        operatorKey: new Uint8Array(32).fill(0xc3),
        operatorSignerKey: new Uint8Array(32).fill(0xd4),
        exitDelay: { value: 5n, type: "blocks" },
        dust: DUST,
        topup: 330n,
        paymentSats: 1_000n,
        assetId: ASSET,
        assetUnits: 7n,
        receiverFare: { currency: "asset", units: 2n },
        recoveryRecipient: "receiver",
        locktime: V2_DEADLINE,
        recoveryLocktime: { kind: "time", value: V2_DEADLINE },
        operatorInputs: [{ txid: "ab".repeat(32), vout: 7 }],
        unsignedLockupTx: "unsigned-lockup",
        unsignedLockupId: "cd".repeat(32),
        covenantAddress: "tark1qcovenantexample",
        fare: { currency: "sats", units: 25n },
        outpoint: { txid: "ef".repeat(32), vout: 0 },
        createdAt: 1_757_000_000,
        updatedAt: 1_757_000_001,
        expiresAt: 1_757_000_600,
        ...overrides,
    };
    result.recoveryLocktime ??= { kind: "time", value: result.locktime };
    return result;
}

let advances: AdvanceRepository;
let custody: CustodyRepository;

const reclaim = (overrides: Partial<Advance> = {}) => {
    const row = advance(overrides);
    advances.insert(row);
    expect(
        advances.recordSpendObservation(row.id, "locked", "recovered", RECLAIM, HELD_AT, TIP),
    ).toBe("recorded");
};

beforeEach(() => {
    ({ advances, custody } = openStore(":memory:", { custodyWindowSeconds: WINDOW }));
});

describe("planCustodyRelease", () => {
    beforeEach(() => reclaim());
    const plan = (over: Partial<Parameters<typeof planCustodyRelease>[0]> = {}) =>
        planCustodyRelease({
            row: custody.get("adv-1")!,
            ownerCoinSats: OWNER_COIN_SATS,
            ownerScript: tree.pkScript,
            dust: DUST,
            vtxoMinAmount: DUST,
            ...over,
        });

    it("pays the owner what is owed beside their own coin, and keeps the asset fare", () => {
        expect(plan()).toMatchObject({
            netSats: 1_000n,
            netUnits: 5n,
            assetFare: 2n,
            ownerAmount: OWNER_COIN_SATS + 1_000n,
            neededSats: 0n,
            ownerScript: tree.pkScript,
        });
    });

    // The reclaim already repaid the loan, so a release never re-charges it.
    it("does not re-charge the loan the reclaim already repaid", () => {
        expect(custody.get("adv-1")?.loanSats).toBe(330n);
        expect(plan().netSats).toBe(custody.get("adv-1")!.owedSats);
    });

    it("funds the net plus dust, so a change output always exists", () => {
        expect(plan().fundingSats).toBe(1_000n + DUST);
    });

    it("takes a sats fare out of what is owed", () => {
        const row = { ...custody.get("adv-1")!, fare: { currency: "sats", units: 40n } as const };
        expect(plan({ row })).toMatchObject({ netSats: 960n, assetFare: 0n, netUnits: 7n });
    });

    it("refuses a fare that leaves the owner nothing", () => {
        const units = { ...custody.get("adv-1")!, fare: { currency: "asset", units: 9n } as const };
        expect(() => plan({ row: units })).toThrow(/custody_fare_exceeds_owed/);
        const { assetId: _, assetUnits: __, ...sats } = custody.get("adv-1")!;
        const satsOnly = { ...sats, fare: { currency: "sats", units: 1_000n } as const };
        expect(() => plan({ row: satsOnly })).toThrow(/custody_fare_exceeds_owed/);
    });

    it("lets the owner pay a receiver-paid sats fare out of their own coin", () => {
        const row = {
            ...custody.get("adv-1")!,
            owedSats: 0n,
            fare: { currency: "sats", units: 7n } as const,
        };
        expect(plan({ row })).toMatchObject({
            netSats: -7n,
            netUnits: 7n,
            ownerAmount: OWNER_COIN_SATS - 7n,
            fundingSats: DUST,
            neededSats: DUST + 7n,
        });
    });

    it("refuses an owner output below dust and says what to bring", () => {
        const thin = { ...custody.get("adv-1")!, owedSats: 100n };
        expect(() => plan({ row: thin, ownerCoinSats: 0n })).toThrow(/custody_change_below_dust/);
        expect(plan({ row: thin, ownerCoinSats: 500n }).neededSats).toBe(230n);
    });
});

describe("entitleCustodyOwner", () => {
    const receiver = { owner: "receiver", ownerKey: tree.tweakedPublicKey } as const;
    const sender = { owner: "sender", ownerKey: ownerX } as const;
    const entitle = (
        row: { owner: "sender" | "receiver"; ownerKey: Uint8Array },
        coinTree = tree,
        spendLeaf = tree.scripts[0]!,
        operatorKeyTweaks?: Uint8Array[],
    ) =>
        entitleCustodyOwner({
            row,
            coin: {
                tapTree: coinTree.encode(),
                spendLeaf,
                ...(operatorKeyTweaks ? { operatorKeyTweaks } : {}),
            },
            serverKey: serverX,
        });

    it("names the identity behind a receiver's address and pays that address", () => {
        expect(entitle(receiver)).toEqual({ signerKey: ownerX, ownerScript: tree.pkScript });
    });

    it("pays a sender at their coin's own script, not at 0x5120||senderKey", () => {
        expect(entitle(sender)).toEqual({ signerKey: ownerX, ownerScript: tree.pkScript });
        expect(tree.pkScript).not.toEqual(new Uint8Array([0x51, 0x20, ...ownerX]));
    });

    it.each([
        ["a receiver's coin at another address", receiver, strangerTree, strangerTree.scripts[0]!],
        [
            "a sender's coin whose leaf names another key",
            sender,
            strangerTree,
            strangerTree.scripts[0]!,
        ],
        ["a unilateral exit leaf", sender, tree, tree.scripts[1]!],
        ["a leaf its tree does not contain", sender, strangerTree, tree.scripts[0]!],
        [
            "a coin with another collaborative leaf the Arkade Service does not sign",
            sender,
            new VtxoScript([
                tree.scripts[0]!,
                MultisigTapscript.encode({ pubkeys: [ownerX] }).script,
            ]),
            tree.scripts[0]!,
        ],
        [
            "a coin with a leaf naming the Arkade Service twice",
            sender,
            new VtxoScript([
                tree.scripts[0]!,
                MultisigTapscript.encode({ pubkeys: [ownerX, serverX, serverX] }).script,
            ]),
            tree.scripts[0]!,
        ],
        [
            "a coin with a timelocked collaborative leaf the Arkade Service does not sign",
            sender,
            new VtxoScript([
                tree.scripts[0]!,
                CLTVMultisigTapscript.encode({ absoluteTimelock: 800_000n, pubkeys: [ownerX] })
                    .script,
            ]),
            tree.scripts[0]!,
        ],
        [
            "a coin with a conditional collaborative leaf the Arkade Service does not sign",
            sender,
            new VtxoScript([
                tree.scripts[0]!,
                ConditionMultisigTapscript.encode({
                    conditionScript: new Uint8Array([0x51]),
                    pubkeys: [ownerX],
                }).script,
            ]),
            tree.scripts[0]!,
        ],
        [
            "a coin with a leaf arkd cannot read",
            sender,
            new VtxoScript([tree.scripts[0]!, new Uint8Array([0x51])]),
            tree.scripts[0]!,
        ],
    ])("refuses %s", (_, row, coinTree, spendLeaf) => {
        expect(() => entitle(row, coinTree, spendLeaf)).toThrow(/custody_owner_coin_invalid/);
    });

    describe("an Executor renewal coin", () => {
        const tweaks = renewal.operatorKeyTweaks;
        const other = new Uint8Array(32).fill(0x11);
        const paid = { signerKey: ownerX, ownerScript: renewal.pkScript };

        it("is its sender's, and its receiver's at its address, with its real tweak", () => {
            expect(tweaks).toHaveLength(1);
            expect(entitle(sender, renewal, renewalLeaf, tweaks)).toEqual(paid);
            const atAddress = { owner: "receiver", ownerKey: renewal.tweakedPublicKey } as const;
            expect(entitle(atAddress, renewal, renewalLeaf, tweaks)).toEqual(paid);
        });

        it.each([
            ["no tweak", undefined],
            ["a wrong tweak", [other]],
            ["an extra tweak", [...tweaks, other]],
            ["its tweak twice", [...tweaks, ...tweaks]],
            ["a zero tweak", [new Uint8Array(32)]],
        ])("is refused with %s", (_, declared) => {
            expect(() => entitle(sender, renewal, renewalLeaf, declared)).toThrow(
                /custody_owner_coin_invalid/,
            );
        });

        it("takes a leaf naming the Arkade Service once plain and once tweaked, as arkd does, but not twice either way", () => {
            const tweakedX = renewal.scripts
                .flatMap((script) => decodeTapscript(script).params.pubkeys as Uint8Array[])
                .find(
                    (key) =>
                        ![ownerX, serverX].some((known) => hex.encode(known) === hex.encode(key)),
                )!;
            const withLeaf = (...keys: Uint8Array[]) =>
                new VtxoScript([
                    tree.scripts[0]!,
                    MultisigTapscript.encode({ pubkeys: [ownerX, ...keys] }).script,
                ]);
            const both = withLeaf(serverX, tweakedX);
            expect(entitle(sender, both, tree.scripts[0]!, tweaks)).toEqual({
                signerKey: ownerX,
                ownerScript: both.pkScript,
            });
            for (const twice of [withLeaf(serverX, serverX), withLeaf(tweakedX, tweakedX)])
                expect(() => entitle(sender, twice, tree.scripts[0]!, tweaks)).toThrow(
                    /custody_owner_coin_invalid/,
                );
        });

        it("lends its tweak to no coin without the tweaked leaf", () => {
            expect(() => entitle(sender, tree, tree.scripts[0]!, tweaks)).toThrow(
                /custody_owner_coin_invalid/,
            );
        });
    });
});

describe("assertCustodyReleaseAuthorised", () => {
    it("accepts a graph the owner really signed", async () => {
        const trusted = await releaseGraph(null);
        const signed = await releaseGraph(OWNER_SEED);
        expect(() =>
            assertCustodyReleaseAuthorised({ signed, trusted, signerKey: ownerX }),
        ).not.toThrow();
    });

    it("refuses a release the owner did not sign", async () => {
        const trusted = await releaseGraph(null);
        expect(() =>
            assertCustodyReleaseAuthorised({ signed: trusted, trusted, signerKey: ownerX }),
        ).toThrow(/custody_owner_unsigned/);
    });

    it("refuses a signature attributed to a key that is not the owner", async () => {
        const trusted = await releaseGraph(null);
        const signed = await releaseGraph(OWNER_SEED);
        const tx = Transaction.fromPSBT(base64.decode(signed.arkTx));
        const [[meta, sig]] = tx.getInput(1).tapScriptSig!;
        tx.updateInput(1, { tapScriptSig: undefined });
        tx.updateInput(1, {
            tapScriptSig: [[{ ...meta, pubKey: schnorr.getPublicKey(STRANGER_SEED) }, sig]],
        });
        expect(() =>
            assertCustodyReleaseAuthorised({
                signed: { ...signed, arkTx: base64.encode(tx.toPSBT()) },
                trusted,
                signerKey: ownerX,
            }),
        ).toThrow(/custody_owner_unsigned/);
    });

    it("refuses an owner signature whose bytes do not verify", async () => {
        const trusted = await releaseGraph(null);
        const signed = await releaseGraph(OWNER_SEED);
        const tx = Transaction.fromPSBT(base64.decode(signed.arkTx));
        const [[meta, sig]] = tx.getInput(1).tapScriptSig!;
        const bad = new Uint8Array(sig);
        bad[10] ^= 0xff;
        tx.updateInput(1, { tapScriptSig: undefined });
        tx.updateInput(1, { tapScriptSig: [[meta, bad]] });
        expect(() =>
            assertCustodyReleaseAuthorised({
                signed: { ...signed, arkTx: base64.encode(tx.toPSBT()) },
                trusted,
                signerKey: ownerX,
            }),
        ).toThrow(/custody_owner_unsigned/);
    });

    it("refuses a signed graph whose outputs differ from the one the Taxi built", async () => {
        const trusted = await releaseGraph(null);
        const signed = await releaseGraph(OWNER_SEED, [
            {
                script: new Uint8Array([0x51, 0x20, ...new Uint8Array(32).fill(0xc3)]),
                amount: 330n,
            },
            { script: tree.pkScript, amount: 1_599n },
        ]);
        expect(() =>
            assertCustodyReleaseAuthorised({ signed, trusted, signerKey: ownerX }),
        ).toThrow(/custody_graph_mismatch/);
    });

    it("binds the owner input's tweaks: a signed graph that drops or alters them differs", async () => {
        const tweaks = renewal.operatorKeyTweaks;
        const trusted = await releaseGraph(null, undefined, tweaks);
        const authorise = async (declared?: Uint8Array[]) =>
            assertCustodyReleaseAuthorised({
                signed: await releaseGraph(OWNER_SEED, undefined, declared),
                trusted,
                signerKey: ownerX,
            });
        await expect(authorise(tweaks)).resolves.toBeUndefined();
        await expect(authorise()).rejects.toThrow(/custody_graph_mismatch/);
        await expect(authorise([new Uint8Array(32).fill(0x11)])).rejects.toThrow(
            /custody_graph_mismatch/,
        );
    });
});

const txidOf = (graph: JointGraph) => Transaction.fromPSBT(base64.decode(graph.arkTx)).id;

type Observed = { txid: string; vout: number; inputs: readonly Outpoint[] };
const oneInputUnspent = async ({ inputs }: Observed): Promise<CustodyOutcome> =>
    inputs.length > 1 ? "conflict" : "absent";

describe("the releaser", () => {
    let ids = 0;
    const nextGraphId = () => (++ids).toString(16).padStart(64, "0");

    const releaser = (
        over: Partial<{
            select: (request: { plan: CustodyReleasePlan }) => Promise<readonly CustodyCoin[]>;
            submit: (graph: JointGraph) => Promise<void>;
            observe: (release: Observed) => Promise<CustodyOutcome>;
            recheck: () => Promise<void>;
            sign: (args: { signed: JointGraph }) => Promise<JointGraph>;
            graphId: () => string;
            now: () => number;
            maxPrepared: number;
        }> = {},
    ) =>
        createCustodyReleaser({
            custody,
            dust: DUST,
            vtxoMinAmount: DUST,
            serverKey: serverX,
            selectFunding: over.select ?? (async () => [TAXI_CUSTODY_COIN]),
            build: async () => ({
                ...(await releaseGraph(null)),
                graphId: (over.graphId ?? nextGraphId)(),
            }),
            recheck: over.recheck ?? (async () => {}),
            sign: over.sign ?? (async ({ signed }) => signed),
            submit: over.submit ?? (async () => {}),
            observe: over.observe ?? (async () => "finalized"),
            now: over.now ?? (() => HELD_AT + 10),
            workerId: "worker-1",
            leaseSeconds: 60,
            ...(over.maxPrepared ? { maxPrepared: over.maxPrepared } : {}),
        });

    const signedFor = async (prepared: CustodyPrepared) => ({
        ...(await releaseGraph(OWNER_SEED)),
        graphId: prepared.trusted.graphId,
    });

    const complete = async (
        release: CustodyReleaser,
        prepared: CustodyPrepared,
        advanceId = "adv-1",
    ) =>
        release.complete({
            advanceId,
            graphId: prepared.trusted.graphId,
            signed: await signedFor(prepared),
        });

    const prepare = (release: CustodyReleaser, advanceId = "adv-1") =>
        release.prepare({ advanceId, ownerCoin: OWNER_COIN });

    it("prepares without touching the row or binding a coin", async () => {
        reclaim();
        const select = vi.fn(async () => [TAXI_CUSTODY_COIN]);
        const prepared = await prepare(releaser({ select }));
        expect(select).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ plan: expect.objectContaining({ fundingSats: 1_330n }) }),
        );
        expect(prepared.inputs).toEqual([TAXI_COIN]);
        expect(custody.get("adv-1")).toMatchObject({ state: "held", releaseInputs: [] });
        expect(custody.listHeldOutpoints()).toEqual([]);
    });

    it("leaves the row held when liquidity is short, and says retry", async () => {
        reclaim();
        const select = vi.fn(async () => {
            throw new ServiceError("operator_inventory_insufficient", 503, "short");
        });
        const release = releaser({ select });
        await expect(prepare(release)).rejects.toThrow(CustodyAwaitingLiquidityError);
        expect(custody.get("adv-1")?.state).toBe("held");
        expect(release.waiting()).toEqual([{ advanceId: "adv-1", since: HELD_AT + 10 }]);
    });

    it("reads only a short inventory as awaiting liquidity (D10)", async () => {
        reclaim();
        const unsafe = new ServiceError("runtime_unsafe", 503, "stale wallet");
        const release = releaser({
            select: async () => {
                throw unsafe;
            },
        });
        await expect(prepare(release)).rejects.toBe(unsafe);
        expect(release.waiting()).toEqual([]);
    });

    it("pays a receiver who signs with the identity behind their address", async () => {
        reclaim();
        const release = releaser();
        const prepared = await prepare(release);
        expect(prepared.signerKey).toEqual(ownerX);
        expect(prepared.plan.ownerScript).toEqual(tree.pkScript);
        await expect(complete(release, prepared)).resolves.toEqual({
            txid: txidOf(prepared.trusted),
        });
    });

    it("stores the signed graph before it submits, then records the chain txid", async () => {
        reclaim();
        const seen: unknown[] = [];
        const submit = vi.fn(async (graph: JointGraph) => {
            seen.push(
                custody.get("adv-1")?.state,
                custody.releaseGraph("adv-1") === JSON.stringify(graph),
            );
        });
        const release = releaser({ submit });
        const prepared = await prepare(release);
        expect(await complete(release, prepared)).toEqual({ txid: txidOf(prepared.trusted) });
        expect(seen).toEqual(["releasing", true]);
        expect(submit).toHaveBeenCalledTimes(1);
        expect(custody.get("adv-1")).toMatchObject({
            state: "released",
            releaseTxid: txidOf(prepared.trusted),
            releaseInputs: [],
        });
    });

    it("pays once when two prepared graphs both come back signed", async () => {
        reclaim();
        const submit = vi.fn(async () => {});
        const release = releaser({ submit });
        const first = await prepare(release);
        const second = await prepare(release);
        await complete(release, first);
        await expect(complete(release, second)).rejects.toThrow(/custody_released/);
        await expect(complete(release, first)).rejects.toThrow(/custody_release_stale/);
        expect(submit).toHaveBeenCalledTimes(1);
    });

    it("never submits a graph the owner did not sign", async () => {
        reclaim();
        const submit = vi.fn(async () => {});
        const release = releaser({ submit });
        const prepared = await prepare(release);
        await expect(
            release.complete({
                advanceId: "adv-1",
                graphId: prepared.trusted.graphId,
                signed: prepared.trusted,
            }),
        ).rejects.toThrow(/custody_owner_unsigned/);
        expect(submit).not.toHaveBeenCalled();
        expect(custody.get("adv-1")?.state).toBe("held");
    });

    it("refuses a signed graph other than the one it prepared", async () => {
        reclaim();
        const submit = vi.fn(async () => {});
        const release = releaser({ submit });
        const prepared = await prepare(release);
        const signedOther = await releaseGraph(OWNER_SEED, [
            {
                script: new Uint8Array([0x51, 0x20, ...new Uint8Array(32).fill(0xc3)]),
                amount: 331n,
            },
            { script: tree.pkScript, amount: 1_599n },
        ]);
        await expect(
            release.complete({
                advanceId: "adv-1",
                graphId: prepared.trusted.graphId,
                signed: signedOther,
            }),
        ).rejects.toThrow(/custody_graph_mismatch/);
        expect(submit).not.toHaveBeenCalled();
    });

    it("re-checks the Taxi's coins before it commits anything", async () => {
        reclaim();
        const submit = vi.fn(async () => {});
        const release = releaser({
            submit,
            recheck: async () => {
                throw new CustodyReleaseInputConflictError();
            },
        });
        await expect(complete(release, await prepare(release))).rejects.toThrow(
            CustodyReleaseInputConflictError,
        );
        expect(custody.get("adv-1")?.state).toBe("held");
        expect(submit).not.toHaveBeenCalled();
    });

    it("re-checks the Taxi's coins once it has signed, before it commits", async () => {
        reclaim();
        let renewalStarted = false;
        const submit = vi.fn(async () => {});
        const release = releaser({
            submit,
            sign: async ({ signed }) => {
                renewalStarted = true;
                return signed;
            },
            recheck: async () => {
                if (renewalStarted) throw new CustodyReleaseInputConflictError();
            },
        });
        await expect(complete(release, await prepare(release))).rejects.toThrow(
            CustodyReleaseInputConflictError,
        );
        expect(custody.get("adv-1")?.state).toBe("held");
        expect(submit).not.toHaveBeenCalled();
    });

    it("keeps equal graphs for two rows apart, and pays their shared txid once", async () => {
        reclaim();
        reclaim({ id: "adv-2", outpoint: { txid: "ef".repeat(32), vout: 1 } });
        const submit = vi.fn(async () => {});
        const release = releaser({ submit, graphId: () => "77".repeat(32) });
        const first = await prepare(release, "adv-1");
        const second = await prepare(release, "adv-2");
        expect(second.trusted.graphId).toBe(first.trusted.graphId);
        await complete(release, first, "adv-1");
        await expect(complete(release, second, "adv-2")).rejects.toThrow(
            CustodyReleaseInputConflictError,
        );
        expect(custody.get("adv-1")?.state).toBe("released");
        expect(custody.get("adv-2")?.state).toBe("held");
        expect(submit).toHaveBeenCalledOnce();
    });

    it("leaves the row releasing for the reconciler when the outcome is unknown", async () => {
        reclaim();
        const release = releaser({
            submit: async () => {
                throw new Error("provider timed out");
            },
            observe: async () => "absent",
        });
        await expect(complete(release, await prepare(release))).rejects.toThrow(
            /custody_release_unconfirmed/,
        );
        expect(custody.get("adv-1")?.state).toBe("releasing");
        expect(custody.releaseGraph("adv-1")).toBeDefined();
    });

    it("frees the row and its coins when the release can never land", async () => {
        reclaim();
        const release = releaser({ observe: oneInputUnspent });
        await expect(complete(release, await prepare(release))).rejects.toThrow(
            CustodyReleaseInputConflictError,
        );
        expect(custody.get("adv-1")?.state).toBe("held");
        expect(custody.listHeldOutpoints()).toEqual([]);
    });

    it("keeps the row releasing when every input is gone and one went elsewhere", async () => {
        reclaim();
        const release = releaser({ observe: async () => "conflict" });
        await expect(complete(release, await prepare(release))).rejects.toThrow(
            /custody_release_unconfirmed/,
        );
        expect(custody.get("adv-1")?.state).toBe("releasing");
    });

    it("answers stale after a restart, and the row is still held", async () => {
        reclaim();
        const prepared = await prepare(releaser());
        await expect(complete(releaser(), prepared)).rejects.toThrow(/custody_release_stale/);
        expect(custody.get("adv-1")?.state).toBe("held");
    });

    it("answers stale for a graph another row prepared", async () => {
        reclaim();
        reclaim({ id: "adv-2", outpoint: { txid: "ef".repeat(32), vout: 1 } });
        const release = releaser();
        const other = await prepare(release, "adv-2");
        await expect(complete(release, other, "adv-1")).rejects.toThrow(/custody_release_stale/);
    });

    it("answers stale once the prepared graph lapses", async () => {
        reclaim();
        let now = HELD_AT + 10;
        const release = releaser({ now: () => now });
        const prepared = await prepare(release);
        now += 600;
        await expect(complete(release, prepared)).rejects.toThrow(/custody_release_stale/);
    });

    it("answers stale when the graph lapses while the Taxi signs, and commits nothing", async () => {
        reclaim();
        let now = HELD_AT + 10;
        const submit = vi.fn(async () => {});
        const release = releaser({
            now: () => now,
            submit,
            sign: async ({ signed }) => {
                now += 600;
                return signed;
            },
        });
        await expect(complete(release, await prepare(release))).rejects.toThrow(
            /custody_release_stale/,
        );
        expect(custody.get("adv-1")?.state).toBe("held");
        expect(submit).not.toHaveBeenCalled();
    });

    it("drops the oldest prepared graph past its bound", async () => {
        reclaim();
        const release = releaser({ maxPrepared: 1 });
        const first = await prepare(release);
        const second = await prepare(release);
        await expect(complete(release, first)).rejects.toThrow(/custody_release_stale/);
        await expect(complete(release, second)).resolves.toEqual({
            txid: txidOf(second.trusted),
        });
    });

    it("refuses to prepare a row another release holds", async () => {
        reclaim();
        custody.beginRelease(
            "adv-1",
            "elsewhere",
            "tok",
            HELD_AT + 70,
            { inputs: [TAXI_COIN], txid: "ab".repeat(32), graph: "{}" },
            HELD_AT + 10,
        );
        await expect(prepare(releaser())).rejects.toThrow(/custody_release_in_progress/);
    });

    it("releases a row past its window that has not been written off", async () => {
        reclaim();
        const release = releaser({ now: () => DUE + 1 });
        const prepared = await prepare(release);
        await expect(complete(release, prepared)).resolves.toEqual({
            txid: txidOf(prepared.trusted),
        });
    });

    it("refuses a release after a write-off, naming the actor and the time", async () => {
        reclaim();
        custody.writeOff("adv-1", "ops@example", DUE);
        const select = vi.fn(async () => [TAXI_CUSTODY_COIN]);
        await expect(prepare(releaser({ select, now: () => DUE + 1 }))).rejects.toMatchObject({
            code: "custody_swept",
            actor: "ops@example",
            at: DUE,
        });
        expect(select).not.toHaveBeenCalled();
    });

    it("refuses a release for an advance with no row", async () => {
        await expect(prepare(releaser(), "missing")).rejects.toThrow(/custody_not_found/);
    });
});

describe("the release reconciler", () => {
    const LEASE_END = HELD_AT + 70;

    const committed = async (ownerTweaks?: Uint8Array[]) => {
        reclaim();
        const graph = await releaseGraph(OWNER_SEED, undefined, ownerTweaks);
        custody.beginRelease(
            "adv-1",
            "worker-1",
            "tok-1",
            LEASE_END,
            { inputs: [TAXI_COIN], txid: txidOf(graph), graph: JSON.stringify(graph) },
            HELD_AT + 10,
        );
        return graph;
    };

    const reconciler = (
        observe: (release: Observed) => Promise<CustodyOutcome>,
        over: Partial<{
            submit: (graph: JointGraph) => Promise<void>;
            now: () => number;
            onUnresolved: (advanceId: string, txid: string, outcome: CustodyOutcome) => void;
        }> = {},
    ) =>
        createCustodyReconciler({
            custody,
            observe: vi.fn(observe),
            submit: over.submit ?? (async () => {}),
            now: over.now ?? (() => LEASE_END + 1),
            workerId: "reconciler",
            leaseSeconds: 60,
            ...(over.onUnresolved ? { onUnresolved: over.onUnresolved } : {}),
        });

    it("leaves a release whose lease is still live alone", async () => {
        await committed();
        const observe = vi.fn(async (): Promise<CustodyOutcome> => "finalized");
        await reconciler(observe, { now: () => LEASE_END - 1 }).tick();
        expect(observe).not.toHaveBeenCalled();
        expect(custody.get("adv-1")?.state).toBe("releasing");
    });

    it("reads the release's own inputs and the owner's output", async () => {
        const graph = await committed();
        const observe = vi.fn(async (): Promise<CustodyOutcome> => "finalized");
        await reconciler(observe).tick();
        expect(observe).toHaveBeenCalledWith({
            txid: txidOf(graph),
            vout: 1,
            inputs: [TAXI_COIN, { txid: "bb".repeat(32), vout: 0 }],
        });
    });

    it("records a release the ledger shows landed", async () => {
        const graph = await committed();
        await reconciler(async () => "finalized").tick();
        expect(custody.get("adv-1")).toMatchObject({
            state: "released",
            releaseTxid: txidOf(graph),
        });
    });

    it("resubmits the stored bytes unchanged when the release is absent", async () => {
        const graph = await committed();
        const outcomes: CustodyOutcome[] = ["absent", "finalized"];
        const submit = vi.fn(async () => {});
        await reconciler(async () => outcomes.shift()!, { submit }).tick();
        expect(submit).toHaveBeenCalledExactlyOnceWith(graph);
        expect(custody.get("adv-1")?.state).toBe("released");
    });

    it("resubmits stored bytes whose owner input carries a tweak, tweak and all", async () => {
        const graph = await committed(renewal.operatorKeyTweaks);
        const outcomes: CustodyOutcome[] = ["absent", "finalized"];
        const submit = vi.fn(async () => {});
        await reconciler(async () => outcomes.shift()!, { submit }).tick();
        expect(submit).toHaveBeenCalledExactlyOnceWith(graph);
        const sent = Transaction.fromPSBT(base64.decode(graph.arkTx));
        expect(tweaksOf(sent, 1)).toEqual(renewal.operatorKeyTweaks.map(hex.encode));
        expect(custody.get("adv-1")?.state).toBe("released");
    });

    it("frees a tweaked release that can never land", async () => {
        await committed(renewal.operatorKeyTweaks);
        await reconciler(oneInputUnspent).tick();
        expect(custody.get("adv-1")).toMatchObject({ state: "held", releaseInputs: [] });
    });

    it("never abandons a release that is only absent", async () => {
        await committed();
        const submit = vi.fn(async () => {
            throw new Error("arkd refused");
        });
        await reconciler(async () => "absent", { submit }).tick();
        expect(submit).toHaveBeenCalledTimes(1);
        expect(custody.get("adv-1")).toMatchObject({
            state: "releasing",
            releaseInputs: [TAXI_COIN],
            releaseLease: { owner: "reconciler" },
        });
    });

    it("waits on a pending release and says so", async () => {
        const graph = await committed();
        const submit = vi.fn(async () => {});
        const onUnresolved = vi.fn();
        await reconciler(async () => "pending", { submit, onUnresolved }).tick();
        expect(onUnresolved).toHaveBeenCalledExactlyOnceWith("adv-1", txidOf(graph), "pending");
        expect(submit).not.toHaveBeenCalled();
        expect(custody.get("adv-1")?.state).toBe("releasing");
    });

    it("returns the row to held when the release can never land", async () => {
        await committed();
        await reconciler(oneInputUnspent).tick();
        expect(custody.get("adv-1")).toMatchObject({ state: "held", releaseInputs: [] });
        expect(custody.releaseGraph("adv-1")).toBeUndefined();
    });

    it("keeps a conflicted release whose inputs are all gone, and says so", async () => {
        const graph = await committed();
        const onUnresolved = vi.fn();
        await reconciler(async () => "conflict", { onUnresolved }).tick();
        expect(onUnresolved).toHaveBeenCalledExactlyOnceWith("adv-1", txidOf(graph), "conflict");
        expect(custody.get("adv-1")?.state).toBe("releasing");
    });
});

describe("buildCustodyReleaseGraph", () => {
    const taxiX = schnorr.getPublicKey(new Uint8Array(32).fill(24));
    const taxiTree = new VtxoScript([
        MultisigTapscript.encode({ pubkeys: [taxiX, serverX] }).script,
    ]);
    const A = swapAssetId(ASSET);
    const B = swapAssetId({ txid: new Uint8Array(32).fill(8), groupIndex: 1 });
    type Units = { assetId: string; amount: bigint }[];
    const taxiCoin = (assets: Units = []) => ({
        txid: TAXI_COIN.txid,
        vout: 0,
        value: 1_330n,
        tapTree: taxiTree.encode(),
        spendLeaf: taxiTree.scripts[0]!,
        assets,
    });
    const plan = (over: Partial<CustodyReleasePlan> = {}): CustodyReleasePlan => ({
        fundingSats: 1_330n,
        netSats: 1_000n,
        netUnits: 0n,
        assetFare: 0n,
        ownerScript: tree.pkScript,
        ownerAmount: 1_600n,
        neededSats: 0n,
        ...over,
    });
    const build = (over: Partial<Parameters<typeof buildCustodyReleaseGraph>[0]> = {}) =>
        buildCustodyReleaseGraph({
            plan: plan(),
            assetId: undefined,
            taxiCoins: [taxiCoin()],
            ownerCoin: OWNER_COIN,
            taxiSignerKey: taxiX,
            ownerSignerKey: ownerX,
            serverKey: serverX,
            unroll,
            dust: DUST,
            vtxoMaxAmount: -1n,
            ...over,
        });
    const arkTxOf = (graph: JointGraph) => Transaction.fromPSBT(base64.decode(graph.arkTx));

    it("returns the Taxi's change at vout 0 and pays the owner at vout 1", () => {
        const graph = build();
        const tx = arkTxOf(graph);
        expect(
            [0, 1].map((i) => [tx.getOutput(i).amount, hex.encode(tx.getOutput(i).script!)]),
        ).toEqual([
            [330n, hex.encode(taxiTree.pkScript)],
            [1_600n, hex.encode(tree.pkScript)],
        ]);
        expect(graph.inputOwners).toEqual(["taxi", "owner"]);
        expect(deriveJointInputs(graph).map(({ txid, vout }) => ({ txid, vout }))).toEqual([
            TAXI_COIN,
            { txid: "bb".repeat(32), vout: 0 },
        ]);
    });

    it("puts the owner coin's tweaks on its ark tx input and nowhere else", () => {
        const tweaks = renewal.operatorKeyTweaks;
        const graph = build({
            plan: plan({ ownerScript: renewal.pkScript }),
            ownerCoin: {
                ...OWNER_COIN,
                tapTree: renewal.encode(),
                spendLeaf: renewalLeaf,
                operatorKeyTweaks: tweaks,
            },
        });
        const tx = arkTxOf(graph);
        expect([0, 1].map((i) => tweaksOf(tx, i))).toEqual([[], tweaks.map(hex.encode)]);
        for (const checkpoint of graph.checkpoints)
            expect(tweaksOf(Transaction.fromPSBT(base64.decode(checkpoint)), 0)).toEqual([]);
    });

    it("gives the owner its own units and the row's net units, and the Taxi the rest", () => {
        const graph = build({
            plan: plan({ netUnits: 5n }),
            assetId: A,
            taxiCoins: [
                taxiCoin([
                    { assetId: A, amount: 10n },
                    { assetId: B, amount: 4n },
                ]),
            ],
            ownerCoin: { ...OWNER_COIN, assets: [{ assetId: A, amount: 3n }] },
        });
        const groups = Extension.fromTx(arkTxOf(graph)).getAssetPacket()!.groups;
        const allocation = Object.fromEntries(
            groups.map((group) => [
                group.assetId!.toString(),
                group.outputs.map(({ vout, amount }) => [vout, amount]),
            ]),
        );
        expect(allocation).toEqual({
            [A]: [
                [0, 10n - 5n],
                [1, 5n + 3n],
            ],
            [B]: [[0, 4n]],
        });
    });

    it("refuses when the Taxi's coins carry fewer units than it owes", () => {
        expect(() =>
            build({
                plan: plan({ netUnits: 11n }),
                assetId: A,
                taxiCoins: [taxiCoin([{ assetId: A, amount: 10n }])],
            }),
        ).toThrow(/too few units/);
        expect(() => build({ plan: plan({ netUnits: 1n }), assetId: A })).toThrow(/carries/);
    });

    it("refuses an output above the Arkade Service's vtxoMaxAmount", () => {
        expect(() => build({ vtxoMaxAmount: 1_000n })).toThrow(/vtxoMaxAmount/);
    });

    it("spends a Taxi coin only under the Taxi's own leaf", () => {
        const stranger = {
            ...taxiCoin(),
            tapTree: strangerTree.encode(),
            spendLeaf: strangerTree.scripts[0]!,
        };
        expect(() => build({ taxiCoins: [stranger] })).toThrow(/owner and Arkade Service/);
    });
});

describe("custodySolvencyView", () => {
    const coinWith = (units: bigint) =>
        ({
            txid: "cc".repeat(32),
            vout: 0,
            value: 5_000,
            // Keyed through the shared converter: the SDK string form reverses
            // the genesis txid, and re-deriving it here would only test itself.
            assets: [{ assetId: swapAssetId(ASSET), amount: units }],
        }) as never;

    it("matches held units to the liability's own asset id", () => {
        reclaim();
        const view = custodySolvencyView({
            liabilities: custody.liabilities(),
            coins: [coinWith(7n)],
            lendableSats: 10_000n,
            receivableSats: 0n,
        });
        expect(view).toMatchObject({
            owedSats: 1_000n,
            coverageSats: 9_000n,
            shortfall: false,
        });
        expect(view.coverageAssets).toEqual([{ assetId: ASSET, units: 0n }]);
    });

    it("is short when the held units fall below the liability", () => {
        reclaim();
        const view = custodySolvencyView({
            liabilities: custody.liabilities(),
            coins: [coinWith(6n)],
            lendableSats: 10_000n,
            receivableSats: 0n,
        });
        expect(view.shortfall).toBe(true);
        expect(view.shortAssets).toEqual([ASSET]);
    });
});
