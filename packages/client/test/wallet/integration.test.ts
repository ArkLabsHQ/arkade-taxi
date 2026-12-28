import { describe, expect, it, vi } from "vitest";
import type { IWallet } from "@arkade-os/sdk";
import { createTaxiWallet, taxiPaymentKey, type TaxiActivity } from "../../src/wallet/index";

const network = "regtest";
const sender = "ab".repeat(32);
const wallet = {
    identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(0xab) },
} as IWallet;
const operatorInfo = {
    network,
    url: "https://ark.example",
    signerPubkey: sender,
    dust: 330n,
    vtxoMinAmount: 1n,
    vtxoTreeExpiry: 144n,
    checkpointTapscript: "00",
};
const payment = {
    quoteId: "q",
    arkAddress: "receiver",
    amount: "100",
    assetId: "asset",
    payAmountSats: "500",
};
const send = {
    wallet,
    operatorInfo,
    receiverAddress: "receiver",
    taxi: { url: "https://taxi.example" },
    amount: 100n,
    mode: "sponsored" as const,
    confirmPayment: vi.fn(),
};

const makeStorage = () => {
    const map = new Map<string, string>();
    return {
        get length() {
            return map.size;
        },
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => void map.set(key, value),
        removeItem: (key: string) => void map.delete(key),
    };
};

describe("Taxi wallet", () => {
    it("binds a payment to the issuing wallet, operator, amount and quote object", async () => {
        let owner = "original";
        const taxi = createTaxiWallet({
            storage: makeStorage(),
            getWalletId: () => owner,
            locks: { request: (_key, run) => run() },
        });
        const request = { ...payment, amount: 100n };
        const original = { id: "q", give: { amount: 500n } };
        const funded = { id: "offer:q", fundingTxid: "ff".repeat(32) };
        const accept = vi.fn(async () => {
            expect(await taxi.getPendingAssetPayment(wallet, network)).toEqual(payment);
            return funded;
        });
        const client = { accept, swaps: async () => [funded] };
        const adapter = {
            wallet,
            operatorInfo,
            client: async () => client,
            quote: async () => original,
            lookup: () => original,
            swapId: (id: string) => "offer:" + id,
            fundingNotSubmitted: async () => false,
            refusedBeforeFunding: () => false,
            funded: vi.fn(async () => {}),
        };
        const payments = taxi.swapPayments(adapter);
        await payments.quote(request, { receiveAddress: payment.arkAddress });
        const other = { identity: { xOnlyPublicKey: async () => new Uint8Array(32) } } as IWallet;
        for (const change of [
            { wallet: other },
            { operatorInfo: { ...operatorInfo, url: "https://other.example" } },
            { operatorInfo: { ...operatorInfo, network: "other" } },
            { lookup: () => ({ ...original }) },
        ]) {
            await expect(taxi.swapPayments({ ...adapter, ...change }).accept("q")).rejects.toThrow(
                "no longer available",
            );
        }
        original.give.amount++;
        await expect(payments.accept("q")).rejects.toThrow("no longer available");
        expect(accept).not.toHaveBeenCalled();
        original.give.amount--;
        expect(await taxi.swapPayments(adapter).accept("q")).toEqual(funded);
        await expect(payments.accept("q")).rejects.toThrow("no longer available");
        expect(accept).toHaveBeenCalledOnce();
        expect(adapter.funded).toHaveBeenCalledWith(funded);
        expect(await taxi.getPendingAssetPayment(wallet, network)).toBeUndefined();

        await payments.quote(request, { receiveAddress: payment.arkAddress });
        taxi.activity.forget();
        await expect(payments.accept("q")).rejects.toMatchObject({ name: "AbortError" });
        const fresh = taxi.swapPayments(adapter);
        await expect(fresh.accept("q")).rejects.toThrow("no longer available");
        expect(accept).toHaveBeenCalledOnce();
        await fresh.quote(request, { receiveAddress: payment.arkAddress });
        owner = "successor";
        await expect(fresh.accept("q")).rejects.toThrow("Taxi wallet changed");
        const next = taxi.swapPayments(adapter);
        await expect(next.accept("q")).rejects.toThrow("no longer available");
        expect(accept).toHaveBeenCalledOnce();
        await next.quote(request, { receiveAddress: payment.arkAddress });
        await expect(next.accept("q")).resolves.toEqual(funded);
    });

    it("checks a lost acceptance after restart without submitting a second offer", async () => {
        const storage = makeStorage();
        const options = {
            storage,
            locks: { request: <T>(_: string, run: () => Promise<T>) => run() },
        };
        const original = { id: "q", give: { amount: 500n } };
        const funded = { id: "offer:q", fundingTxid: "ff".repeat(32) };
        const accept = vi.fn().mockRejectedValue(new Error("response lost"));
        const swaps = vi.fn().mockResolvedValue([{ ...funded, id: "offer:other" }]);
        const adapter = {
            wallet,
            operatorInfo,
            client: async () => ({ accept, swaps }),
            quote: async () => original,
            lookup: () => original,
            swapId: (id: string) => "offer:" + id,
            fundingNotSubmitted: async () => false,
            refusedBeforeFunding: () => false,
            funded: vi.fn(async () => {}),
        };
        const start = createTaxiWallet(options).swapPayments(adapter);
        await start.quote({ ...payment, amount: 100n }, {});
        await expect(start.accept("q")).rejects.toThrow("response lost");
        const restarted = createTaxiWallet(options);
        const resumed = restarted.swapPayments(adapter);
        await expect(resumed.accept("q")).rejects.toThrow("unresolved");
        expect(await restarted.getPendingAssetPayment(wallet, network)).toEqual(payment);
        swaps.mockResolvedValue([funded]);
        await expect(resumed.check("q")).resolves.toEqual(funded);
        expect(await restarted.getPendingAssetPayment(wallet, network)).toBeUndefined();
        expect(accept).toHaveBeenCalledOnce();
    });

    it("rechecks the asset journal inside the same lock as a direct payment, including after restart", async () => {
        const storage = makeStorage();
        const restarted = createTaxiWallet({ storage });
        const locks = {
            request: <T>(key: string, run: () => Promise<T>) => {
                expect(key).toBe(taxiPaymentKey(network, sender));
                restarted.journal.storeAssetPayment(sender, network, payment);
                return run();
            },
        };
        const taxi = createTaxiWallet({ storage, locks });
        expect(await taxi.getPendingAssetPayment(wallet, network)).toBeUndefined();
        await expect(taxi.sendDirectTaxi(send)).rejects.toThrow("Check asset payment");
        expect(await taxi.getPendingAssetPayment(wallet, network)).toEqual(payment);
        expect(await restarted.getPendingAssetPayment(wallet, "other")).toBeUndefined();
        expect(
            await restarted.getPendingAssetPayment(
                {
                    identity: { xOnlyPublicKey: async () => new Uint8Array(32) },
                } as IWallet,
                network,
            ),
        ).toBeUndefined();
        expect(send.confirmPayment).not.toHaveBeenCalled();
    });

    it("coordinates resumes with the direct payment lock and never starts with a pending asset payment", async () => {
        const keys: string[] = [];
        const taxi = createTaxiWallet({
            storage: makeStorage(),
            locks: {
                request: (key, run) => {
                    keys.push(key);
                    return run();
                },
            },
        });
        await taxi.resumePendingDirectTaxi(wallet, network, "id", operatorInfo.url);
        expect(keys).toEqual([taxiPaymentKey(network, sender)]);
        taxi.journal.storeAssetPayment(sender, network, payment);
        await expect(taxi.sendDirectTaxi(send)).rejects.toThrow("Check asset payment");
        expect(await taxi.getPendingAssetPayment(wallet, network)).toEqual(payment);
        expect(keys).toHaveLength(2);
    });

    it("never starts a payment without a coordinator", async () => {
        const taxi = createTaxiWallet({ storage: makeStorage(), locks: null });
        await expect(taxi.sendDirectTaxi(send)).rejects.toThrow("safely coordinate");
        await expect(
            taxi.resumePendingDirectTaxi(wallet, network, "id", operatorInfo.url),
        ).rejects.toThrow("safely coordinate");
    });

    it.each([
        ["expired", 1],
        ["locking", 0],
    ] as const)(
        "only resumes a failed submission once it cannot still land (%s)",
        async (state, attempts) => {
            const keys: string[] = [];
            const taxi = createTaxiWallet({
                storage: makeStorage(),
                locks: {
                    request: (key, run) => {
                        keys.push(key);
                        return run();
                    },
                },
            });
            const record: TaxiActivity = {
                role: "sender",
                network,
                taxiUrl: send.taxi.url,
                transferId: "transfer-1",
                units: "500",
                state,
                submissionPhase: "failed",
                createdAt: 1,
                updatedAt: 1,
            };
            taxi.activity.record(record);
            const refresh = vi.spyOn(taxi.activity, "refresh").mockResolvedValue(undefined);
            await taxi.checkTaxiPayment(record, wallet, operatorInfo.url);
            taxi.activity.forget();
            await taxi.checkTaxiPayment(record, wallet, operatorInfo.url);
            taxi.activity.record({ ...record, createdAt: 2, updatedAt: 2 });
            await taxi.checkTaxiPayment(record, wallet, operatorInfo.url);
            expect(refresh).toHaveBeenCalledOnce();
            expect(keys).toEqual(attempts ? [`directTaxiPending:${network}:${sender}`] : []);
        },
    );
});
