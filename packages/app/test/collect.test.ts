import { describe, expect, it, vi } from "vitest";
import {
    buildOffchainTx,
    CSVMultisigTapscript,
    MultisigTapscript,
    VtxoScript,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { CustodyError, CustodyReleaseInputConflictError } from "@arkade-taxi/db";
import { completeCollect, prepareCollect, type CollectDeps } from "../src/collect";
import { CustodyAwaitingLiquidityError, CustodyReleaseError } from "../src/custody";
import { ServiceError } from "../src/errors";

const NOW = 1_757_000_000;
const HEIGHT = 700_000;
const ownerX = schnorr.getPublicKey(new Uint8Array(32).fill(21));
const serverX = schnorr.getPublicKey(new Uint8Array(32).fill(22));
const tree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [ownerX, serverX] }).script]);
const other = new VtxoScript([MultisigTapscript.encode({ pubkeys: [serverX, ownerX] }).script]);
const TXID = "bb".repeat(32);
const GRAPH_ID = "cd".repeat(32);
const UNITS = { assetId: "ee".repeat(34), amount: 5n };

const ledgerCoin = (overrides: Partial<VirtualCoin> = {}): VirtualCoin => ({
    txid: TXID,
    vout: 1,
    value: 600,
    status: { confirmed: true },
    createdAt: new Date(NOW * 1000),
    script: hex.encode(tree.pkScript),
    isUnrolled: false,
    expiresAt: new Date((NOW + 86_400) * 1000),
    assets: [UNITS],
    ...overrides,
});

const body = (overrides: Record<string, unknown> = {}) => ({
    ownerCoin: {
        txid: TXID,
        vout: 1,
        tapTree: hex.encode(tree.encode()),
        spendLeaf: hex.encode(tree.scripts[0]!),
        ...overrides,
    },
});

function harness(coins: VirtualCoin[] = [ledgerCoin()]) {
    const releaser = {
        prepare: vi.fn(async () => ({
            plan: { ownerAmount: 1_600n, netUnits: 3n },
            trusted: { arkTx: "ark", checkpoints: ["c0", "c1"], graphId: GRAPH_ID },
        })),
        complete: vi.fn(async () => ({ txid: "ab".repeat(32) })),
    };
    const deps = {
        releaser,
        indexer: { getVtxos: vi.fn(async () => ({ vtxos: coins })) },
        safety: () => ({ chainHeight: BigInt(HEIGHT), chainTime: BigInt(NOW) }),
        config: { minExpiryHeadroomBlocks: 144n, renewalCriticalSeconds: 3_600n },
    } as unknown as CollectDeps;
    return { deps, releaser };
}

const rejects = async (work: Promise<unknown>, code: string, status: number) => {
    const error = await work.then(
        () => expect.fail("expected a ServiceError"),
        (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ServiceError);
    expect(error).toMatchObject({ code, status });
};

describe("prepareCollect", () => {
    it("prices the owner coin from the ledger and answers the Taxi's graph", async () => {
        const { deps, releaser } = harness();
        await expect(prepareCollect(deps, "adv-1", body())).resolves.toEqual({
            transferId: "adv-1",
            graphId: GRAPH_ID,
            arkTx: "ark",
            checkpoints: ["c0", "c1"],
            payoutSats: "1600",
            units: "3",
        });
        expect(releaser.prepare).toHaveBeenCalledWith({
            advanceId: "adv-1",
            ownerCoin: {
                txid: TXID,
                vout: 1,
                value: 600n,
                assets: [UNITS],
                tapTree: tree.encode(),
                spendLeaf: tree.scripts[0],
            },
        });
    });

    it("hands the releaser the owner coin's operator key tweaks", async () => {
        const { deps, releaser } = harness();
        const tweak = "1a".repeat(32);
        await prepareCollect(deps, "adv-1", body({ operatorKeyTweaks: [tweak] }));
        expect(releaser.prepare).toHaveBeenCalledWith({
            advanceId: "adv-1",
            ownerCoin: expect.objectContaining({ operatorKeyTweaks: [hex.decode(tweak)] }),
        });
    });

    it.each([
        ["no coin at the outpoint", []],
        ["a spent coin", [ledgerCoin({ spentBy: "cc".repeat(32) })]],
        ["a settled coin", [ledgerCoin({ settledBy: "cc".repeat(32) })]],
        ["a swept coin", [ledgerCoin({ isSwept: true })]],
        ["an unrolled coin", [ledgerCoin({ isUnrolled: true })]],
        ["a coin with no expiry", [ledgerCoin({ expiresAt: undefined })]],
        [
            "a coin inside the time floor",
            [ledgerCoin({ expiresAt: new Date((NOW + 14_399) * 1000) })],
        ],
        [
            "a coin inside the height floor",
            [ledgerCoin({ expiresAt: undefined, expiresAtHeight: HEIGHT + 143 })],
        ],
        ["a coin at another script", [ledgerCoin({ script: hex.encode(other.pkScript) })]],
    ])("refuses %s before the releaser sees it", async (_, coins) => {
        const { deps, releaser } = harness(coins);
        await rejects(prepareCollect(deps, "adv-1", body()), "custody_owner_coin_invalid", 400);
        expect(releaser.prepare).not.toHaveBeenCalled();
    });

    it("takes a coin exactly at the height floor", async () => {
        const { deps } = harness([
            ledgerCoin({ expiresAt: undefined, expiresAtHeight: HEIGHT + 144 }),
        ]);
        await expect(prepareCollect(deps, "adv-1", body())).resolves.toMatchObject({
            graphId: GRAPH_ID,
        });
    });

    it.each([
        ["no body", undefined],
        ["no owner coin", {}],
        ["an uppercase txid", body({ txid: TXID.toUpperCase() })],
        ["a fractional vout", body({ vout: 0.5 })],
        ["an odd-length tapTree", body({ tapTree: "abc" })],
        ["a missing spend leaf", body({ spendLeaf: undefined })],
        ["an empty tweak list", body({ operatorKeyTweaks: [] })],
        ["17 tweaks", body({ operatorKeyTweaks: Array(17).fill("1a".repeat(32)) })],
        ["a 31-byte tweak", body({ operatorKeyTweaks: ["1a".repeat(31)] })],
        ["an uppercase tweak", body({ operatorKeyTweaks: ["1A".repeat(32)] })],
        ["a tweak outside a list", body({ operatorKeyTweaks: "1a".repeat(32) })],
    ])("answers 400 for %s", async (_, request) => {
        const { deps, releaser } = harness();
        await rejects(prepareCollect(deps, "adv-1", request), "invalid_custody_request", 400);
        expect(releaser.prepare).not.toHaveBeenCalled();
    });

    it("answers 503 when the indexer or the chain clock is unavailable", async () => {
        const down = harness();
        down.deps.indexer.getVtxos = vi.fn(async () => {
            throw new Error("offline");
        });
        await rejects(prepareCollect(down.deps, "adv-1", body()), "runtime_unsafe", 503);
        const blind = harness();
        blind.deps.safety = () => ({ chainHeight: null, chainTime: BigInt(NOW) });
        await rejects(prepareCollect(blind.deps, "adv-1", body()), "runtime_unsafe", 503);
    });

    it.each([
        [new CustodyError("custody_not_found", "adv-1"), "custody_not_found", 404],
        [new CustodyError("custody_released", "adv-1"), "custody_released", 409],
        [
            new CustodyReleaseError("custody_fare_exceeds_owed", "x"),
            "custody_fare_exceeds_owed",
            409,
        ],
        [new CustodyReleaseError("custody_owner_unsigned", "x"), "custody_owner_unsigned", 400],
        [new CustodyAwaitingLiquidityError("adv-1", 1n), "custody_release_awaiting_liquidity", 503],
    ] as const)("maps %s to its status", async (error, code, status) => {
        const { deps, releaser } = harness();
        releaser.prepare.mockRejectedValueOnce(error);
        await rejects(prepareCollect(deps, "adv-1", body()), code, status);
    });

    it("lets an unexpected failure through unmapped", async () => {
        const { deps, releaser } = harness();
        const boom = new Error("boom");
        releaser.prepare.mockRejectedValueOnce(boom);
        await expect(prepareCollect(deps, "adv-1", body())).rejects.toBe(boom);
    });
});

describe("completeCollect", () => {
    const unroll = CSVMultisigTapscript.encode({
        timelock: { type: "blocks", value: 10n },
        pubkeys: [serverX],
    });
    const input = (txid: string) => ({
        txid,
        vout: 0,
        value: 1_000,
        tapLeafScript: tree.leaves[0]!,
        tapTree: tree.encode(),
    });
    const { arkTx, checkpoints } = buildOffchainTx(
        [input("a1".repeat(32)), input(TXID)],
        [{ script: tree.pkScript, amount: 2_000n }],
        unroll,
    );
    const signed = {
        arkTx: base64.encode(arkTx.toPSBT()),
        checkpoints: checkpoints.map((c) => base64.encode(c.toPSBT())),
    };

    it("hands the releaser the sealed graph under the URL's graphId", async () => {
        const { deps, releaser } = harness();
        await expect(completeCollect(deps, "adv-1", GRAPH_ID, signed)).resolves.toEqual({
            txid: "ab".repeat(32),
        });
        expect(releaser.complete).toHaveBeenCalledWith({
            advanceId: "adv-1",
            graphId: GRAPH_ID,
            signed: expect.objectContaining({ ...signed, inputOwners: ["taxi", "owner"] }),
        });
    });

    it.each([
        ["a short graphId", "cd", signed],
        ["no arkTx", GRAPH_ID, { checkpoints: signed.checkpoints }],
        ["one checkpoint", GRAPH_ID, { ...signed, checkpoints: signed.checkpoints.slice(1) }],
        ["257 checkpoints", GRAPH_ID, { ...signed, checkpoints: Array(257).fill("AA==") }],
        ["an unparsable PSBT", GRAPH_ID, { ...signed, arkTx: "bm90LWEtcHNidA==" }],
    ])("answers 400 for %s", async (_, graphId, request) => {
        const { deps, releaser } = harness();
        await rejects(
            completeCollect(deps, "adv-1", graphId, request),
            "invalid_custody_request",
            400,
        );
        expect(releaser.complete).not.toHaveBeenCalled();
    });

    it.each([
        [new CustodyReleaseError("custody_release_stale", "x"), "custody_release_stale", 409],
        [new CustodyReleaseError("custody_graph_mismatch", "x"), "custody_graph_mismatch", 400],
        [
            new CustodyReleaseError("custody_release_unconfirmed", "x"),
            "custody_release_unconfirmed",
            503,
        ],
        [new CustodyReleaseInputConflictError(), "custody_release_input_conflict", 409],
    ] as const)("maps %s to its status", async (error, code, status) => {
        const { deps, releaser } = harness();
        releaser.complete.mockRejectedValueOnce(error);
        await rejects(completeCollect(deps, "adv-1", GRAPH_ID, signed), code, status);
    });
});
