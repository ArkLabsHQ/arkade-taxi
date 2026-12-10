import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { DustCovenantScript } from "../src/vtxo";
import type { DustCovenantParams } from "../src/params";

const FILE = resolve(import.meta.dirname, "vectors.json");

type WireParams = {
    receiverKey: string;
    senderKey: string;
    operatorKey: string;
    operatorSignerKey: string;
    exitDelay: number;
    dust: number;
    topup: number;
    paymentSats?: number;
    assetTxid: string | null;
    assetIndex: number | null;
    locktime: number;
    recoveryRecipient?: "sender" | "receiver";
    claimMode?: "recycle" | "purchase";
    receiverFareCurrency?: "sats" | "asset";
    receiverFareUnits?: number;
};

const params = (w: WireParams): DustCovenantParams => ({
    receiverKey: hex.decode(w.receiverKey),
    senderKey: hex.decode(w.senderKey),
    operatorKey: hex.decode(w.operatorKey),
    operatorSignerKey: hex.decode(w.operatorSignerKey),
    exitDelay: { value: BigInt(w.exitDelay), type: w.exitDelay < 512 ? "blocks" : "seconds" },
    dust: BigInt(w.dust),
    topup: BigInt(w.topup),
    locktime: BigInt(w.locktime),
    ...(w.paymentSats === undefined ? {} : { paymentSats: BigInt(w.paymentSats) }),
    ...(w.assetTxid === null
        ? {}
        : { assetId: { txid: hex.decode(w.assetTxid), groupIndex: w.assetIndex! } }),
    ...(w.recoveryRecipient ? { recoveryRecipient: w.recoveryRecipient } : {}),
    ...(w.claimMode ? { claimMode: w.claimMode } : {}),
    ...(w.receiverFareCurrency
        ? {
              receiverFare: {
                  currency: w.receiverFareCurrency,
                  units: BigInt(w.receiverFareUnits!),
              },
          }
        : {}),
});

// UPDATE_VECTORS=1 rewrites the file from this derivation; the Go engine run executes it.
describe("engine vectors", () => {
    it("are the covenant this package derives, for every committed shape", () => {
        const committed = JSON.parse(readFileSync(FILE, "utf8"));
        const derived = {
            ...committed,
            cases: committed.cases.map(
                (c: { name: string; params: WireParams; vtxoMinAmount: number }) => {
                    const s = new DustCovenantScript({
                        serverKey: hex.decode(committed.serverKey),
                        params: params(c.params),
                        vtxoMinAmount: BigInt(c.vtxoMinAmount),
                    });
                    return {
                        name: c.name,
                        params: c.params,
                        vtxoMinAmount: c.vtxoMinAmount,
                        recycle: hex.encode(s.covenant.recycle),
                        purchase: hex.encode(s.covenant.purchase),
                        refund: hex.encode(s.covenant.refund),
                        reclaim: hex.encode(s.covenant.reclaim),
                        renew: hex.encode(s.covenant.renew),
                        leaves: s.scripts.map((leaf) => hex.encode(leaf)),
                        pkScript: hex.encode(s.pkScript),
                    };
                },
            ),
        };
        if (process.env.UPDATE_VECTORS)
            writeFileSync(FILE, `${JSON.stringify(derived, null, 4)}\n`);
        expect(derived).toEqual(committed);
    });
});
