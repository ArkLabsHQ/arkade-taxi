import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildOffchainTx, Extension, MultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import {
    CARRIER_CANCEL_ARK_TIMEOUT_MS,
    createCarrierPinLedger,
    type CarrierChainReader,
    type CarrierSpentVtxo,
    type TaxiAttempt,
} from "../../src/fills";
import {
    ASSET,
    COIN,
    FUNDING_TXID,
    MemoryAttemptStore,
    SERVER_KEY,
    UNROLL,
    cancellerFor,
    defaultArk,
    payTo,
    rowFor,
    seedSubmitting,
    solverKey,
    txOf,
} from "./carrierFixture";

describe("the carrier conflict canceller", () => {
    it("checks a park before each conflict submit and finalize", async () => {
        const store = new MemoryAttemptStore();
        const { attempt } = seedSubmitting(store);
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const submitTx = vi.fn(async (...args: Parameters<typeof defaultArk.submitTx>) => {
            store.parked = true;
            return defaultArk.submitTx(...args);
        });
        const finalizeTx = vi.fn(defaultArk.finalizeTx);
        let parkOnRead = false;
        const cancel = cancellerFor(store, {
            pins,
            chain: {
                getVtxos: async ({ outpoints }) => {
                    if (parkOnRead) store.parked = true;
                    return { vtxos: outpoints.filter((point) => point.txid === COIN.txid) };
                },
                getVirtualTxs: async () => ({ txs: [] }),
            },
            ark: () => ({ ...defaultArk, submitTx, finalizeTx }),
            coins: async () => [COIN],
        });
        const drive = (current: TaxiAttempt) => cancel(rowFor(), current).catch((e: unknown) => e);
        const first = await drive(attempt);
        const conflict = (await store.readCarrierAttempt("row"))!;
        expect(conflict.phase).toBe("cancelling");
        expect(submitTx).toHaveBeenCalledOnce();
        expect.soft(finalizeTx).not.toHaveBeenCalled();
        store.parked = false;
        parkOnRead = true;
        const retry = await drive(conflict);
        expect.soft(submitTx).toHaveBeenCalledOnce();
        expect.soft(finalizeTx).not.toHaveBeenCalled();
        expect(first).toEqual(new Error("inactive attempt"));
        expect(String(retry)).toContain("inactive attempt");
        expect(await store.readCarrierAttempt("row")).toEqual(conflict);
        expect(pins.heldFor("row")).toHaveLength(1);
    });

    it("returns every pinned asset to the stored proceeds output in the signed conflict", async () => {
        const store = new MemoryAttemptStore();
        const extra = "34".repeat(32) + "0000";
        const coins = [
            COIN,
            {
                ...COIN,
                txid: "73".repeat(32),
                assets: [
                    { assetId: ASSET, amount: 23n },
                    { assetId: extra, amount: 5n },
                ],
            },
        ];
        const { attempt } = seedSubmitting(store, { inputs: coins });
        const submitTx = vi.fn(defaultArk.submitTx);
        const cancel = cancellerFor(store, {
            coins: async () => coins,
            chain: {
                getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }),
                getVirtualTxs: async () => ({ txs: [] }),
            },
            ark: () => ({ ...defaultArk, submitTx }),
        });
        await cancel(rowFor(), attempt);
        expect(submitTx).toHaveBeenCalledOnce();
        const tx = txOf(submitTx.mock.calls[0]![0]);
        expect(tx.getOutput(0).script).toEqual(payTo(0xc3));
        const packet = Extension.fromTx(tx).getAssetPacket()!;
        expect(
            packet.groups.map((group) => ({
                asset: group.assetId?.toString(),
                inputs: group.inputs.map(({ vin, amount }) => [vin, amount]),
                outputs: group.outputs.map(({ vout, amount }) => [vout, amount]),
            })),
        ).toEqual([
            {
                asset: ASSET,
                inputs: [
                    [0, 100n],
                    [1, 23n],
                ],
                outputs: [[0, 123n]],
            },
            { asset: extra, inputs: [[1, 5n]], outputs: [[0, 5n]] },
        ]);
    });

    it("spends a pinned coin through the same checkpoint the fill does, so only arkTxId separates them", () => {
        const funding = new VtxoScript([
            MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script,
        ]);
        const pinned = {
            txid: FUNDING_TXID,
            vout: 0,
            value: 5_000,
            tapLeafScript: funding.leaves[0]!,
            tapTree: funding.encode(),
        };
        const spendTo = (script: Uint8Array, amount: bigint) =>
            buildOffchainTx([pinned], [{ script, amount }], UNROLL);
        const asFill = spendTo(payTo(0xa1), 4_000n);
        const asConflict = spendTo(payTo(0xc3), 5_000n);
        expect(asConflict.checkpoints[0]!.id).toBe(asFill.checkpoints[0]!.id);
        expect(asConflict.arkTx.id).not.toBe(asFill.arkTx.id);
    });

    it("never invents a conflict from a spent flag, and parks on a foreign spender even beside an unindexed sibling", async () => {
        const store = new MemoryAttemptStore();
        const { attempt } = seedSubmitting(store);
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const conflicts: string[] = [];
        const recordingArk = {
            ...defaultArk,
            submitTx: async (arkTx: string, checkpoints: string[]) => {
                const tx = txOf(arkTx);
                conflicts.push(tx.id);
                return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never;
            },
        };
        const canceller = (chain: CarrierChainReader, ark: typeof defaultArk = recordingArk) =>
            cancellerFor(store, {
                pins,
                chain,
                ark: () => ark,
                coins: async () => [COIN],
            });
        const row = rowFor();
        for (const over of [{ isSpent: true }, { isSwept: true }]) {
            const cancel = canceller({
                getVtxos: async ({ outpoints }) => ({
                    vtxos: outpoints.map((point) => ({ ...point, ...over })),
                }),
                getVirtualTxs: async () => ({ txs: [] }),
            });
            expect(await cancel(row, attempt)).toEqual({ status: "pending" });
            expect(conflicts).toEqual([]);
            expect((await store.readCarrierAttempt("row"))?.phase).toBe("submitting");
            expect(pins.heldFor("row")).toHaveLength(1);
        }

        const [held, quiet] = [
            { txid: FUNDING_TXID, vout: 0 },
            { txid: "73".repeat(32), vout: 0 },
        ];
        const foreign = "ee".repeat(32);
        for (const inputs of [
            [held, quiet],
            [quiet, held],
        ]) {
            for (const over of [null, { isSpent: true }, { isSwept: true }]) {
                const cancel = canceller(
                    {
                        getVtxos: async ({ outpoints }) => ({
                            vtxos: outpoints.flatMap((point): CarrierSpentVtxo[] =>
                                point.txid !== quiet.txid
                                    ? [{ ...point, spentBy: foreign }]
                                    : over
                                      ? [{ ...point, ...over }]
                                      : [],
                            ),
                        }),
                        getVirtualTxs: async () => ({ txs: [] }),
                    },
                    {
                        ...defaultArk,
                        submitTx: async () => {
                            throw new Error("a stuck attempt sends nothing");
                        },
                    },
                );
                const withInputs = {
                    ...attempt,
                    snapshot: { ...attempt.snapshot, inputs },
                };
                expect(await cancel(row, withInputs)).toEqual({
                    status: "stuck",
                    reason: `carrier input spent by ${foreign}, which is neither the fill nor its conflict`,
                });
                expect(pins.heldFor("row")).toHaveLength(1);
            }
        }
    });

    it("bounds each arkd call, starts no second conflict POST while one is outstanding, and resends once it settles", async () => {
        const store = new MemoryAttemptStore();
        seedSubmitting(store);
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const calls = { submitTx: 0, finalizeTx: 0, getPendingTxs: 0 };
        const replies: (() => void)[] = [];
        let stall: keyof typeof calls | "none" = "none";
        let duplicate = false;
        let finalizeFails = false;
        let indexed = false;
        const answered = <T>(at: keyof typeof calls, answer: () => T): Promise<T> => {
            calls[at] += 1;
            const settle = (resolve: (value: T) => void, reject: (error: unknown) => void) => {
                try {
                    resolve(answer());
                } catch (error) {
                    reject(error);
                }
            };
            return new Promise<T>((resolve, reject) => {
                if (stall === at) replies.push(() => settle(resolve, reject));
                else settle(resolve, reject);
            });
        };
        const cancel = cancellerFor(store, {
            pins,
            chain: {
                getVtxos: async ({ outpoints }) => ({
                    vtxos: outpoints
                        .filter((point) => indexed || point.txid === COIN.txid)
                        .map((point) => ({ ...point })),
                }),
                getVirtualTxs: async () => ({ txs: [] }),
            },
            ark: () => ({
                submitTx: (arkTx: string, checkpoints: string[]) =>
                    answered("submitTx", () => {
                        const tx = txOf(arkTx);
                        if (duplicate) throw new Error(`duplicated offchain tx ${tx.id}`);
                        return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never;
                    }),
                finalizeTx: () =>
                    answered("finalizeTx", () => {
                        if (finalizeFails) throw new Error("arkd closed the connection");
                    }),
                getPendingTxs: () => answered("getPendingTxs", () => [] as never),
            }),
            coins: async () => [COIN],
        });
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const row = rowFor();
        const timesOut = async (at: keyof typeof calls, attempt: TaxiAttempt) => {
            stall = at;
            const pending = cancel(row, attempt).catch((error: unknown) => error);
            await vi.advanceTimersByTimeAsync(CARRIER_CANCEL_ARK_TIMEOUT_MS);
            expect(String(await pending)).toContain("did not answer within");
            stall = "none";
        };
        const answers = async () => {
            replies.shift()!();
            await vi.advanceTimersByTimeAsync(0);
        };

        await timesOut("submitTx", (await store.readCarrierAttempt("row"))!);
        const cancelling = (await store.readCarrierAttempt("row"))!;
        expect(cancelling.phase).toBe("cancelling");
        expect(cancelling.binding!.conflict).toBeDefined();
        expect(calls.submitTx).toBe(1);

        const blocked = async (at: keyof typeof calls) => {
            const sent = calls[at];
            await expect(cancel(row, cancelling)).rejects.toThrow("is still outstanding");
            expect(calls[at]).toBe(sent);
        };
        await blocked("submitTx");
        expect((await store.readCarrierAttempt("row"))!.binding!.conflict).toEqual(
            cancelling.binding!.conflict,
        );
        expect(pins.heldFor("row")).toHaveLength(1);

        await answers();
        expect(await cancel(row, cancelling)).toEqual({ status: "pending" });
        expect(calls.submitTx).toBe(2);

        await timesOut("finalizeTx", cancelling);
        expect(calls.finalizeTx).toBe(2);
        expect((await store.readCarrierAttempt("row"))!.binding!.conflict).toEqual(
            cancelling.binding!.conflict,
        );
        expect(pins.heldFor("row")).toHaveLength(1);
        await blocked("finalizeTx");
        finalizeFails = true;
        await answers();
        await expect(cancel(row, cancelling)).rejects.toThrow("arkd closed the connection");
        expect(calls.finalizeTx).toBe(3);
        finalizeFails = false;

        duplicate = true;
        await timesOut("getPendingTxs", cancelling);
        expect(calls.getPendingTxs).toBe(1);
        expect((await store.readCarrierAttempt("row"))!.binding!.conflict).toEqual(
            cancelling.binding!.conflict,
        );
        expect(pins.heldFor("row")).toHaveLength(1);
        await expect(cancel(row, cancelling)).rejects.toThrow("holds no pending copy");
        expect(calls.getPendingTxs).toBe(2);

        duplicate = false;
        await timesOut("submitTx", cancelling);
        indexed = true;
        expect(await cancel(row, cancelling)).toEqual({ status: "pending" });
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("cancelled");
        expect(pins.heldFor("row")).toHaveLength(0);
    }, 15_000);
});
