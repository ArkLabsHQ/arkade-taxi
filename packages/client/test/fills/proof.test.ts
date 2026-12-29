import { describe, expect, it, onTestFinished, vi } from "vitest";
import { base64 } from "@scure/base";
import { boundedChain } from "../../src/fills/proof";
import {
    CarrierReplayUnsentError,
    createCarrierPinLedger,
    createTaxiCarrierObserver,
    createTaxiReceiveCarrierObserver,
    decodeTaxiAttempt,
    encodeTaxiAttempt,
    restoreCarrierAttemptPins,
    storedFillRequest,
    type CarrierOutpoint,
    type TaxiAttempt,
    type TaxiAttemptRecord,
    type TaxiJsonObject,
} from "../../src/fills";
import {
    COIN,
    DEPOSIT_TXID,
    FUNDING_TXID,
    MemoryAttemptStore,
    cancellerFor,
    emptyChain,
    observerFor,
    rowFor,
    seedSubmitting,
    settlementChain,
    solver,
    txOf,
} from "./carrierFixture";

const savedConflict = async (coin = COIN, proceeds?: string) => {
    const store = new MemoryAttemptStore();
    const { attempt, graph } = seedSubmitting(store);
    const snapshot = attempt.snapshot;
    attempt.snapshot = {
        ...snapshot,
        inputs: [{ txid: coin.txid, vout: coin.vout }],
        proceeds_script: proceeds ?? snapshot.proceeds_script!,
    };
    await cancellerFor(store, {
        chain: { ...emptyChain, getVtxos: async ({ outpoints }) => ({ vtxos: outpoints }) },
        coins: async () => [coin],
    })(rowFor(), attempt);
    const saved = (await store.readCarrierAttempt("row"))!;
    saved.snapshot = snapshot;
    store.attempts.set("row", saved);
    const conflict = saved.binding!.conflict as TaxiJsonObject;
    const output = { txid: txOf(conflict.ark_tx as string).id, vout: 0 };
    const pins = createCarrierPinLedger();
    const release = vi.fn();
    pins.adopt("row", release);
    store.parked = true;
    const write = vi.fn((): never => {
        throw new Error("unexpected spending operation");
    });
    const sign = vi.spyOn(solver, "sign").mockImplementation(write);
    onTestFinished(() => {
        sign.mockRestore();
    });
    const read = vi.fn(async (_outpoints: readonly CarrierOutpoint[]) => ({ vtxos: [output] }));
    const delivery = { ...emptyChain };
    const { observeDelivery, reconcile } = await createTaxiCarrierObserver({
        store,
        pins,
        chain: {
            getVirtualTxs: (ids) => delivery.getVirtualTxs(ids),
            getVtxos: (request) =>
                request.outpoints[0]?.txid === output.txid
                    ? read(request.outpoints)
                    : delivery.getVtxos(request),
        },
        identity: solver,
        coins: write,
        ark: write,
        serverKey: write,
        serverUnrollScript: write,
    });
    const observe = () =>
        store.parked
            ? observeDelivery(rowFor({ state: "stuck" }))
            : reconcile(rowFor({ state: "filling" }));
    return { store, saved, conflict, output, release, write, read, observe, delivery, graph };
};

describe("the carrier fill proof observer", () => {
    it("bounds each indexer request without accepting a partial lookup", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const page = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
        let last = 16_000;
        const chain = boundedChain(
            (read) => ({
                ...emptyChain,
                getVtxos: async ({ outpoints }) => {
                    await read("first", page(16_000));
                    await read("second", page(last));
                    return { vtxos: outpoints };
                },
            }),
            30_000,
        );
        const outpoints = [{ txid: FUNDING_TXID, vout: 0 }];
        const complete = chain.getVtxos({ outpoints });
        await vi.advanceTimersByTimeAsync(32_000);
        expect(await complete).toEqual({ vtxos: outpoints });
        last = 31_000;
        const stalled = expect(chain.getVtxos({ outpoints })).rejects.toThrow(
            "second did not answer",
        );
        await vi.advanceTimersByTimeAsync(46_000);
        await stalled;
    });

    it.each([
        ["deposit", true],
        ["graph", true],
        ["payout", true],
        ["deposit", false],
        ["graph", false],
        ["payout", false],
    ] as const)(
        "checks the saved cancellation while the %s lookup fails (parked=%s)",
        async (missing, parked) => {
            const { store, release, write, read, delivery, graph, output, observe } =
                await savedConflict();
            store.parked = parked;
            const chain = settlementChain(txOf(graph.arkTx), txOf(graph.checkpoints[0]!));
            const down = () => {
                throw new Error("delivery read failed");
            };
            delivery.getVirtualTxs = missing === "graph" ? down : chain.getVirtualTxs;
            delivery.getVtxos = async (request) =>
                (request.outpoints[0]?.txid === DEPOSIT_TXID ? "deposit" : "payout") === missing
                    ? down()
                    : chain.getVtxos(request);
            read.mockResolvedValueOnce({ vtxos: [] }).mockResolvedValueOnce({
                vtxos: [{ ...output, vout: 1 }],
            });
            await expect(observe()).rejects.toThrow("delivery read failed");
            expect(read).toHaveBeenCalledWith([output]);
            expect(await observe()).toEqual({ status: "pending" });
            expect(release).not.toHaveBeenCalled();
            expect(store.attempts.get("row")?.phase).toBe("cancelling");
            const record = vi
                .spyOn(store, "refuseCancelledCarrierAttempt")
                .mockResolvedValueOnce(false);
            await observe();
            expect(record).toHaveBeenCalledOnce();
            expect(release).not.toHaveBeenCalled();
            await observe();
            expect(read).toHaveBeenCalledTimes(4);
            expect(store.attempts.get("row")?.phase).toBe("cancelled");
            expect(release).toHaveBeenCalledOnce();
            expect(write).not.toHaveBeenCalled();
        },
    );

    it("keeps a contradictory delivery proof visible even when the conflict is indexed", async () => {
        const { graph, delivery, observe, read, release, write } = await savedConflict();
        const checkpoint = txOf(graph.checkpoints[0]!);
        checkpoint.updateInput(
            0,
            {
                witnessUtxo: { ...checkpoint.getInput(0).witnessUtxo!, amount: 1n },
            },
            true,
        );
        Object.assign(delivery, settlementChain(txOf(graph.arkTx), checkpoint));
        await expect(observe()).rejects.toThrow("input 0 prevout value");
        expect(read).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
    });

    it("retires a parked conflict only after indexing its exact return and committing the refusal", async () => {
        const { store, saved, output, release, write, read, observe } = await savedConflict();
        const record = vi
            .spyOn(store, "refuseCancelledCarrierAttempt")
            .mockResolvedValueOnce(false);
        read.mockRejectedValueOnce(new Error("indexer down"))
            .mockResolvedValueOnce({ vtxos: [] })
            .mockResolvedValueOnce({ vtxos: [{ ...output, vout: 1 }] })
            .mockResolvedValueOnce({ vtxos: [{ ...output, txid: FUNDING_TXID }] });
        await expect(observe()).rejects.toThrow("indexer down");
        expect(read).toHaveBeenCalledWith([output]);
        for (let i = 0; i < 3; i++) expect(await observe()).toEqual({ status: "pending" });
        expect(record).not.toHaveBeenCalled();
        await observe();
        expect(record).toHaveBeenCalledWith("row", saved, expect.stringContaining(output.txid));
        expect(release).not.toHaveBeenCalled();
        expect(await observe()).toEqual({ status: "pending" });
        expect(store.attempts.get("row")?.phase).toBe("cancelled");
        await observe();
        expect(record).toHaveBeenCalledTimes(2);
        expect(release).toHaveBeenCalledOnce();
        expect(write).not.toHaveBeenCalled();
    });

    it.each([
        ["checkpoint ids", COIN, undefined, "conflict bytes"],
        ["held inputs", { ...COIN, vout: 1 }, undefined, "inputs it pinned"],
        ["return script", COIN, rowFor().makerPkScript, "does not pay the solver"],
    ] as const)(
        "rejects a parked conflict with different %s",
        async (field, coin, proceeds, message) => {
            const { store, conflict, release, read, observe } = await savedConflict(coin, proceeds);
            if (field === "checkpoint ids") conflict.checkpoint_txids = [DEPOSIT_TXID];
            await expect(observe()).rejects.toThrow(message);
            expect(read).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();
            expect(store.refused.size).toBe(0);
        },
    );

    it.each(["unchanged", "different", "unreadable"])(
        "checks the exact cancellation after a lost reply when the saved attempt is %s",
        async (result) => {
            const { store, saved, release, write, observe } = await savedConflict();
            store.refuseCancelledCarrierAttempt = async () => {
                const snapshot =
                    result === "different"
                        ? { ...saved.snapshot, operation: "other" }
                        : saved.snapshot;
                store.attempts.set("row", { ...saved, snapshot, phase: "cancelled" });
                if (result === "unreadable")
                    vi.spyOn(store, "readCarrierAttempt").mockRejectedValueOnce(
                        new Error("unavailable"),
                    );
                throw new Error("lost reply");
            };
            await expect(observe()).rejects.toThrow("lost reply");
            expect(release).toHaveBeenCalledTimes(result === "unchanged" ? 1 : 0);
            expect(write).not.toHaveBeenCalled();
        },
    );

    it.each(["submitting", "cancelling"] as const)(
        "observes a parked %s attempt without replay or conflict, releasing only on durable proof",
        async (phase) => {
            const store = new MemoryAttemptStore();
            const { graph, attempt } = seedSubmitting(store);
            store.attempts.set("row", { ...attempt, phase });
            const pins = createCarrierPinLedger();
            const release = vi.fn();
            pins.adopt("row", release);
            const unanswered = new Set(["row"]);
            const write = vi.fn(async () => {
                throw new Error("unexpected write");
            });
            const finalTx = txOf(graph.arkTx);
            const checkpoint = txOf(graph.checkpoints[0]!);
            let makerOutput = 1;
            const { observeDelivery } = createTaxiReceiveCarrierObserver({
                store,
                pins,
                chain: settlementChain(finalTx, checkpoint, () => makerOutput),
                cancel: write,
                resubmit: write,
                unanswered,
            });
            const row = rowFor({ state: "stuck" });
            const record = vi.spyOn(store, "settleCarrierAttempt").mockResolvedValueOnce(false);
            expect(await observeDelivery(row)).toEqual({ status: "pending" });
            expect(record).not.toHaveBeenCalled();
            makerOutput = 0;
            expect(await observeDelivery(row)).toEqual({ status: "pending" });
            expect(release).not.toHaveBeenCalled();
            expect(await observeDelivery(row)).toEqual({ status: "settled", txid: finalTx.id });
            expect(await observeDelivery(row)).toEqual({ status: "pending" });
            expect(write).not.toHaveBeenCalled();
            expect(release).toHaveBeenCalledOnce();
            expect(unanswered.size).toBe(0);
        },
    );

    it("leaves a parked row without a submitted attempt alone", async () => {
        const store = new MemoryAttemptStore();
        const pins = createCarrierPinLedger();
        const release = vi.fn();
        pins.adopt("row", release);
        const unused = vi.fn(async () => {
            throw new Error("unexpected lookup or write");
        });
        const { observeDelivery } = createTaxiReceiveCarrierObserver({
            store,
            pins,
            chain: { getVtxos: unused, getVirtualTxs: unused },
            cancel: unused,
        });
        const row = rowFor({ state: "stuck" });
        const refuse = vi.spyOn(store, "refuseUnattemptedCarrierFill");
        expect(await observeDelivery(row)).toEqual({ status: "pending" });
        store.attempts.set("row", { phase: "prepared", snapshot: {} });
        expect(await observeDelivery(row)).toEqual({ status: "pending" });
        expect(store.attempts.get("row")?.phase).toBe("prepared");
        expect(refuse).not.toHaveBeenCalled();
        expect(unused).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
    });

    it.each(["prepared", "quoted"] as const)(
        "refuses a restored %s attempt without posting, cancelling or looking up a fill",
        async (phase) => {
            const {
                attempt: { snapshot, binding },
            } = seedSubmitting(new MemoryAttemptStore());
            const bytes = encodeTaxiAttempt({
                phase,
                snapshot,
                ...(phase === "quoted" ? { binding } : {}),
            });
            const store = new MemoryAttemptStore();
            const attempt = decodeTaxiAttempt(bytes);
            store.attempts.set("row", attempt);
            const pins = createCarrierPinLedger();
            const release = vi.fn();
            const row = rowFor();
            await restoreCarrierAttemptPins({
                attempts: async () => [{ row, attempt }],
                reserve: () => release,
                pins,
            });
            expect(pins.heldFor(row.id)).toHaveLength(1);
            const unused = vi.fn(async () => {
                throw new Error("unexpected remote operation");
            });
            const reconcile = observerFor(store, {
                pins,
                cancel: unused,
                resubmit: unused,
                unanswered: new Set([row.id]),
                chain: { getVtxos: unused, getVirtualTxs: unused },
            });
            await reconcile(row);
            expect(store.attempts.get(row.id)?.phase).toBe("not_submitted");
            expect(pins.heldFor(row.id)).toHaveLength(0);
            await reconcile(row);
            expect(release).toHaveBeenCalledOnce();
            expect(unused).not.toHaveBeenCalled();
        },
    );

    it("replays stored bytes once when the fill is not yet seen, and leaves the rest to the conflict", async () => {
        const store = new MemoryAttemptStore();
        const { attempt } = seedSubmitting(store);
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const unanswered = new Set(["row"]);
        const cancel = vi.fn(async () => ({ status: "pending" as const }));
        const posted: unknown[] = [];
        const resubmit = vi.fn(async (row, sent: TaxiAttempt) => {
            posted.push(storedFillRequest(row, sent));
        });
        const reconcile = createTaxiReceiveCarrierObserver({
            store,
            chain: {
                getVtxos: async () => ({ vtxos: [] }),
                getVirtualTxs: async () => ({ txs: [] }),
            },
            pins,
            cancel,
            resubmit,
            unanswered,
        }).reconcile;
        const row = rowFor();
        expect(await reconcile(row)).toEqual({ status: "pending" });
        expect(await reconcile(row)).toEqual({ status: "pending" });
        expect(resubmit).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledOnce();
        expect(posted).toEqual([storedFillRequest(row, attempt)]);
    });

    it("posts nothing when it reconciles with no replay, and keeps the pin for the conflict", async () => {
        const store = new MemoryAttemptStore();
        seedSubmitting(store);
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const cancel = vi.fn(async () => ({ status: "pending" as const }));
        const reconcile = observerFor(store, { pins, cancel });
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        expect(cancel).toHaveBeenCalledOnce();
        expect(pins.heldFor("row")).toHaveLength(1);
    });

    it("settles only once the maker output is indexed", async () => {
        const store = new MemoryAttemptStore();
        const { graph } = seedSubmitting(store);
        const finalTx = txOf(graph.arkTx);
        const checkpoint = txOf(graph.checkpoints[0]!);
        let delivered = false;
        const pins = createCarrierPinLedger();
        pins.adopt("row", () => {});
        const cancel = vi.fn(async () => ({ status: "pending" as const }));
        const reconcile = observerFor(store, {
            chain: settlementChain(finalTx, checkpoint, () => (delivered ? 0 : 1)),
            pins,
            cancel,
        });
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        expect(cancel).toHaveBeenCalledOnce();
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("submitting");
        expect(pins.heldFor("row")).toHaveLength(1);
        delivered = true;
        expect(await reconcile(rowFor())).toEqual({ status: "settled", txid: finalTx.id });
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("settled");
        expect(pins.heldFor("row")).toHaveLength(0);
    });

    it("forgets the replay token of a settled row, also when it reads the attempt already settled", async () => {
        const store = new MemoryAttemptStore();
        const { graph } = seedSubmitting(store);
        const finalTx = txOf(graph.arkTx);
        const checkpoint = txOf(graph.checkpoints[0]!);
        const base = settlementChain(finalTx, checkpoint);
        const getVtxos = vi.fn(base.getVtxos);
        const unanswered = new Set(["row"]);
        const resubmit = vi.fn(async () => {});
        const reconcile = observerFor(store, {
            chain: { getVtxos, getVirtualTxs: base.getVirtualTxs },
            resubmit,
            unanswered,
        });
        expect(await reconcile(rowFor())).toEqual({ status: "settled", txid: finalTx.id });
        expect(unanswered.size).toBe(0);
        const reads = getVtxos.mock.calls.length;
        unanswered.add("row");
        expect(await reconcile(rowFor())).toEqual({ status: "settled", txid: finalTx.id });
        expect(unanswered.size).toBe(0);
        expect(getVtxos).toHaveBeenCalledTimes(reads);
    });

    it("raises the same read error again once a read in between has succeeded", async () => {
        const store = new MemoryAttemptStore();
        seedSubmitting(store);
        let down = true;
        const reconcile = observerFor(store, {
            chain: {
                getVtxos: async () => {
                    if (down) throw new Error("indexer unavailable");
                    return { vtxos: [] };
                },
                getVirtualTxs: async () => ({ txs: [] }),
            },
        });
        await expect(reconcile(rowFor())).rejects.toThrow("indexer unavailable");
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        down = false;
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        down = true;
        await expect(reconcile(rowFor())).rejects.toThrow("indexer unavailable");
    });

    it("keeps the replay available when the replay provably sent nothing", async () => {
        const store = new MemoryAttemptStore();
        seedSubmitting(store);
        const pins = createCarrierPinLedger();
        const unanswered = new Set(["row"]);
        const cancel = vi.fn(async () => ({ status: "pending" as const }));
        let resubmit = async (): Promise<void> => {
            throw new CarrierReplayUnsentError("bound to another Taxi");
        };
        const reconcile = createTaxiReceiveCarrierObserver({
            store,
            chain: {
                getVtxos: async () => ({ vtxos: [] }),
                getVirtualTxs: async () => ({ txs: [] }),
            },
            pins,
            cancel,
            resubmit: () => resubmit(),
            unanswered,
        }).reconcile;
        const row = rowFor();
        await expect(reconcile(row)).rejects.toThrow("bound to another Taxi");
        expect(unanswered).toEqual(new Set(["row"]));
        resubmit = async () => {
            throw new Error("the POST may have landed");
        };
        await expect(reconcile(row)).rejects.toThrow("may have landed");
        expect(unanswered.size).toBe(0);
        expect(cancel).not.toHaveBeenCalled();
    });

    it("raises a contradiction even after a transient read error was raised for the row", async () => {
        const store = new MemoryAttemptStore();
        const { graph } = seedSubmitting(store);
        const forged = txOf(graph.checkpoints[0]!);
        forged.updateInput(
            0,
            { witnessUtxo: { ...forged.getInput(0).witnessUtxo!, amount: 1n } },
            true,
        );
        let down = true;
        const reconcile = observerFor(store, {
            chain: {
                getVtxos: async () => {
                    if (down) throw new Error("indexer unavailable");
                    return {
                        vtxos: [{ txid: DEPOSIT_TXID, vout: 0, spentBy: forged.id }],
                    };
                },
                getVirtualTxs: async () => ({
                    txs: [
                        base64.encode(forged.toPSBT()),
                        base64.encode(txOf(graph.arkTx).toPSBT()),
                    ],
                }),
            },
        });
        const row = rowFor();
        await expect(reconcile(row)).rejects.toThrow("indexer unavailable");
        down = false;
        await expect(reconcile(row)).rejects.toThrow("input 0 prevout value");
        expect(await reconcile(row)).toEqual({ status: "pending" });
    });
});

describe("restoring carrier pins", () => {
    const inputs = [{ txid: FUNDING_TXID, vout: 0 }];
    const record: TaxiAttemptRecord = {
        row: rowFor(),
        attempt: { phase: "submitting", snapshot: { inputs } },
    };

    it("adopts pins for unresolved and quarantined attempts", async () => {
        const pins = createCarrierPinLedger();
        const reserve = vi.fn((_outpoints: readonly CarrierOutpoint[]) => () => {});
        const quarantinedInputs = [{ txid: "7f".repeat(32), vout: 3 }];
        expect(
            await restoreCarrierAttemptPins({
                attempts: async () => [record],
                quarantined: [
                    {
                        id: "unreadable",
                        snapshot: { inputs: quarantinedInputs },
                        reason: "phase unknown",
                    },
                ],
                reserve,
                pins,
            }),
        ).toEqual(["row", "unreadable"]);
        expect(reserve).toHaveBeenNthCalledWith(1, inputs);
        expect(reserve).toHaveBeenNthCalledWith(2, quarantinedInputs);
        expect(pins.heldFor("row")).toHaveLength(1);
        expect(pins.heldFor("unreadable")).toHaveLength(1);
    });

    it("pins nothing when a quarantined row does not name its inputs either", async () => {
        const pins = createCarrierPinLedger();
        const reserve = vi.fn((_outpoints: readonly CarrierOutpoint[]) => () => {});
        await expect(
            restoreCarrierAttemptPins({
                attempts: async () => [record],
                quarantined: [{ id: "unreadable", snapshot: {}, reason: "phase unknown" }],
                reserve,
                pins,
            }),
        ).rejects.toThrow("unreadable");
        expect(reserve).not.toHaveBeenCalled();
        expect(pins.heldFor("row")).toHaveLength(0);
    });
});
