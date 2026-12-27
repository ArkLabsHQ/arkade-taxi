import { describe, expect, it, vi } from "vitest";
import { arkadeTaxi } from "../../src/wallet/arkade";

const own = "https://taxi.example/api";
const other = "https://custom.example";
const operator = {
    network: "regtest",
    signerPubkey: "ab".repeat(32),
    dust: 330n,
    vtxoMinAmount: 1n,
    vtxoTreeExpiry: 604800n,
};
const payment = {
    receiverAddress: "receiver",
    satoshis: 100,
    availableSats: 500,
    holdsAssets: false,
};
const receiver = { payer: "receiver" as const, url: other };
const asset = { assetId: "asset", amount: 10n, balance: 3n };
const taxi = arkadeTaxi({ operator, url: own });

describe("wallet Taxi integration", () => {
    it("does not prompt or fetch terms before the sender enters an amount", () => {
        const zeroFloor = arkadeTaxi({ operator: { ...operator, vtxoMinAmount: 0n }, url: own });
        for (const empty of [{ satoshis: 0 }, { asset: { ...asset, amount: 0n } }]) {
            const route = zeroFloor.plan({ ...payment, ...empty, request: receiver });
            expect(route.approval).toBeUndefined();
            expect(route.url).toBeUndefined();
            expect(route.resolve()).toBeUndefined();
        }
    });

    it("withholds the URL and both payment routes until a custom service is approved", () => {
        for (const args of [payment, { ...payment, asset }]) {
            const route = taxi.plan({ ...args, request: receiver });
            expect(route.approval).toBe(other);
            expect(route.url).toBeUndefined();
            expect(route.swap).toBeUndefined();
            expect(route.resolve()).toBeUndefined();
        }
    });

    it("permits only the approved service and does not remember it for another payment", () => {
        const args = { ...payment, request: receiver };
        expect(taxi.plan({ ...args, approvedUrl: other }).url).toBe(other);
        expect(taxi.plan({ ...args, approvedUrl: other, asset }).swap?.taxi).toEqual(receiver);
        expect(taxi.plan({ ...args, approvedUrl: own }).url).toBeUndefined();
        expect(taxi.plan({ ...args, approvedUrl: own, asset }).swap).toBeUndefined();
        expect(taxi.plan(args).approval).toBe(other);
    });

    it("trusts the configured base path only and keeps plain bitcoin independent of the Taxi", () => {
        const plan = (url: string, satoshis = 100) =>
            taxi.plan({ ...payment, satoshis, request: { ...receiver, url } });
        expect(plan(own + "/").approval).toBeUndefined();
        expect(plan(own).url).toBe(own);
        expect(plan(own + "/elsewhere").approval).toBe(own + "/elsewhere");
        expect(plan(own + "/?path=a/").approval).toBe(own + "?path=a/");
        expect(plan(other, 330).approval).toBeUndefined();
        expect(plan(other, 330).url).toBeUndefined();
    });

    it("keeps a plain partial asset send behind the carrier balance check without a service", async () => {
        const getSpendableVtxos = vi.fn();
        const offline = arkadeTaxi({ operator, wallet: { getSpendableVtxos } });
        const plan = offline.plan({
            ...payment,
            asset: { ...asset, balance: 20n },
            availableSats: 0,
            holdsAssets: true,
        });
        expect(plan.url).toBeUndefined();
        expect(plan.resolve()?.kind).toBe("refuse");
        expect(await offline.request(payment)).toBeUndefined();
        expect(getSpendableVtxos).not.toHaveBeenCalled();
    });
});
