import { describe, expect, it, vi } from "vitest";
import { arkade, networks, type IndexerProvider } from "@arkade-os/sdk";
import { DustCovenantScript, dustCovenantArgs, dustCovenantProgram } from "@arkade-taxi/covenant";
import { covenantParamsOf, renewalWindows } from "@arkade-taxi/core";
import { bytesToHex } from "@arkade-taxi/protocol";
import { covenantKeeper, renewCovenant } from "../../src/arkade/renewal";
import { advance, config, fundingCoin, NOW } from "../fixtures";
import { arkInfo } from "./fixtures";

const outpoint = { txid: "cc".repeat(32), vout: 0 };
const covenantAdvance = advance({ outpoint, claimMode: "recycle" });
const covenant = new DustCovenantScript({
    serverKey: config().serverPubkey,
    vtxoMinAmount: config().vtxoMinAmount,
    params: covenantParamsOf(covenantAdvance),
});
const script = bytesToHex(covenant.pkScript);
const TREE = 172_800n;
const observed = (createdAgo: bigint, life: bigint) => ({
    swept: false,
    createdAt: BigInt(NOW) - createdAgo,
    expiry: { kind: "time" as const, value: BigInt(NOW) - createdAgo + life },
});
const expiringIn = (seconds: bigint) => observed(2_592_000n, 2_592_000n + seconds);
const BATCH = [
    "registerIntent",
    "deleteIntent",
    "getEventStream",
    "confirmRegistration",
    "submitTreeNonces",
    "submitTreeSignatures",
    "submitSignedForfeitTxs",
];
const connect = (intentFee: Record<string, string> = {}) =>
    arkade.Arkade.connect({
        arkade: {
            getInfo: async () => arkInfo({ fees: { intentFee, txFeeRate: "0" } }),
            ...Object.fromEntries(BATCH.map((method) => [method, vi.fn()])),
        },
        indexer: { getVtxos: vi.fn(), getVirtualTxs: vi.fn() },
        network: networks.regtest,
    });

const keeper = (coin: object, executor?: { reserveSeconds: bigint }) => {
    const client = vi.fn(() => connect());
    const indexer = {
        getVtxos: vi.fn(async () => ({ vtxos: [coin] })),
    } as unknown as Pick<IndexerProvider, "getVtxos"> & { getVtxos: ReturnType<typeof vi.fn> };
    const renew = covenantKeeper({
        client,
        indexer,
        config: config(),
        windows: renewalWindows(
            {
                dueSeconds: config().renewalBeforeExpirySeconds,
                warningSeconds: config().recoveryBroadcastSeconds,
                criticalSeconds: config().recoveryCriticalSeconds,
            },
            executor,
        ),
        now: () => NOW,
        signal: new AbortController().signal,
        onRenewed: vi.fn(),
    });
    return { client, indexer, renew };
};

describe("covenant keeper", () => {
    it("waits until the coin's expiry is inside the renewal window", () => {
        const { indexer, renew } = keeper(fundingCoin({ ...outpoint, script }));
        const window = config().renewalBeforeExpirySeconds;
        expect(renew(covenantAdvance, expiringIn(window + 1n))).toBeUndefined();
        expect(renew(covenantAdvance, undefined)).toBeUndefined();
        expect(indexer.getVtxos).not.toHaveBeenCalled();
    });

    it.each([
        ["a covenant created now with 1.5 days left", observed(0n, 129_600n)],
        ["a renewal successor a minute into its 2-day tree", observed(60n, TREE)],
        ["a coin of unknown age", { swept: false, expiry: expiringIn(3_600n).expiry }],
        ["a coin of unknown expiry", { swept: false, createdAt: BigInt(NOW) }],
    ])("does not renew %s under the 3-day default window", (_, seen) => {
        const { indexer, renew } = keeper(fundingCoin({ ...outpoint, script }));
        expect(config().renewalBeforeExpirySeconds).toBe(259_200n);
        expect(renew(covenantAdvance, seen)).toBeUndefined();
        expect(indexer.getVtxos).not.toHaveBeenCalled();
    });

    it("renews a coin once it is inside half its own life", async () => {
        const { client, indexer, renew } = keeper(fundingCoin({ ...outpoint, script, value: 330 }));
        // Due, so it renews, here up to the prevout lookup this fixture leaves unanswered.
        await expect(renew(covenantAdvance, observed(TREE / 2n, TREE))).rejects.toThrow();
        expect(indexer.getVtxos).toHaveBeenCalledOnce();
        expect(client).toHaveBeenCalledOnce();
    });

    it("leaves a coin a batch already consumed to the watcher", async () => {
        const { client, renew } = keeper(fundingCoin({ ...outpoint, script, isSpent: true }));
        await expect(renew(covenantAdvance, expiringIn(3_600n))).resolves.toBeUndefined();
        expect(client).not.toHaveBeenCalled();
    });

    it("leaves the renewal to the Executor until a third of its reserve has passed", async () => {
        const { indexer, renew } = keeper(fundingCoin({ ...outpoint, script, isSpent: true }), {
            reserveSeconds: 900n,
        });
        for (const remaining of [3_600n, 900n, 601n])
            expect(renew(covenantAdvance, expiringIn(remaining))).toBeUndefined();
        expect(indexer.getVtxos).not.toHaveBeenCalled();
        await expect(renew(covenantAdvance, expiringIn(600n))).resolves.toBeUndefined();
        expect(indexer.getVtxos).toHaveBeenCalledOnce();
    });
});

describe("renewCovenant", () => {
    const coin = fundingCoin({ ...outpoint, script, value: 330 });

    it("renews the covenant's own tree: the SDK derives every claim mode's address", async () => {
        const client = await connect();
        for (const claimMode of [undefined, "recycle", "purchase"] as const) {
            const params = { ...covenantParamsOf(covenantAdvance), claimMode };
            const own = new DustCovenantScript({ ...covenant.options, params });
            expect(
                client.contract(dustCovenantProgram(), dustCovenantArgs(params)).pkScript,
            ).toEqual(own.pkScript);
        }
    });

    it("refuses a coin its covenant does not lock", async () => {
        await expect(
            renewCovenant(await connect(), covenant, { ...coin, script: "51" + "00".repeat(33) }),
        ).rejects.toThrow(/not locked by its covenant/);
    });

    it("names arkd's intent fee, which a covenant renewal cannot pay", async () => {
        await expect(
            renewCovenant(await connect({ offchainInput: "1.0" }), covenant, coin),
        ).rejects.toThrow(/arkd charges 1 sats per renewal.*intent fees to zero/);
    });
});
