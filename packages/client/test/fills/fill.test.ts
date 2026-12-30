import { describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { prepareFillSubmission, sealFillGraph, signFillForTaxi, TaxiError } from "../../src";
import { carrierFillSigner, storedFillRequest } from "../../src/fills";
import { digestJointGraph } from "../../src/joint/jointGraph";
import {
    DIRECTED_NONCE,
    DIRECTED_NONCE_V2,
    MemoryAttemptStore,
    directedFill,
    gateKey,
    keysOn,
    me,
    observerFor,
    rowFor,
    settleCase,
    settlementChain,
    solver,
    taxi,
    taxiKey,
    txOf,
} from "./carrierFixture";

type BoundGraph = { ark_tx: string; checkpoints: string[] };

describe("the carrier fill signer", () => {
    it("signs the directed deposit as its taker, and the Taxi's own path carries that signature through", async () => {
        const signed = await carrierFillSigner(solver)(directedFill());
        expect(keysOn(signed.arkTx, 0)).toEqual([me]);
        expect(keysOn(signed.checkpoints[0]!, 0)).toEqual([me]);
        expect(keysOn(signed.arkTx, 1)).toEqual([me]);
        expect(keysOn(signed.arkTx, 2)).toEqual([]);

        const sealed = sealFillGraph({
            arkTx: signed.arkTx,
            checkpoints: [...signed.checkpoints],
            taxiInputIndexes: [2],
        });
        const partial = await signFillForTaxi({
            expected: sealed,
            bindings: [{ inputIndex: 2, identity: taxi }],
        });
        const prepared = prepareFillSubmission({
            expected: sealed,
            partial,
            ownerKeys: { taxi: [hex.encode(taxiKey)] },
        });
        expect(keysOn(prepared.arkTx, 0)).toEqual([me]);
        expect(keysOn(prepared.checkpointTxs[0]!, 0)).toEqual([me]);
        expect(keysOn(prepared.arkTx, 2)).toEqual([hex.encode(taxiKey)]);
    }, 15_000);

    it("refuses a deposit whose fulfill leaf does not name this solver", async () => {
        await expect(carrierFillSigner(solver)(directedFill([taxiKey, gateKey]))).rejects.toThrow(
            "taker",
        );
    });
});

describe("settling a carrier fill", () => {
    it("does not post if parked after recording the submission", async () => {
        const store = new MemoryAttemptStore();
        const mark = store.markCarrierAttemptSubmitting.bind(store);
        store.markCarrierAttemptSubmitting = async (...args) => {
            const marked = await mark(...args);
            store.parked = true;
            return marked;
        };
        const { submitFill, pins, outcome } = await settleCase({ store });
        expect(submitFill).not.toHaveBeenCalled();
        expect(outcome).toEqual(new Error("inactive attempt"));
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("submitting");
        expect(pins.heldFor("row")).toHaveLength(1);
    });

    it("binds the signed graph before it posts, and posts exactly the bytes it bound", async () => {
        const { store, submitFill, outcome, unanswered, atPost } = await settleCase({
            over: {
                fill: {
                    rebuild: async () => directedFill(undefined, true),
                    sign: carrierFillSigner(solver),
                },
            },
        });
        expect(outcome).toEqual({ status: "submitted" });
        expect(unanswered.size).toBe(0);
        const bound = (await store.readCarrierAttempt("row"))!;
        const graph = bound.binding!.graph as BoundGraph;
        expect(bound.phase).toBe("submitting");
        expect(atPost).toEqual([bound]);
        expect(keysOn(graph.ark_tx, 0)).toEqual([me]);
        expect(submitFill).toHaveBeenCalledOnce();
        expect(submitFill.mock.calls[0]![0]).toMatchObject({
            operationId: "row",
            quoteId: "q-1",
            arkTx: graph.ark_tx,
            checkpoints: graph.checkpoints,
            taxiInputIndexes: [2],
            covenantOutputIndex: 0,
            assetUnits: 100n,
            validUntil: bound.binding!.expires_at,
        });
    }, 15_000);

    it("honours a caller's explicit contract restriction before it pins or posts", async () => {
        const { store, submitFill, pins, outcome } = await settleCase({
            contractVersion: DIRECTED_NONCE,
            over: { requiredContractVersion: DIRECTED_NONCE_V2 },
        });
        expect(String(outcome)).toContain(`fills ${DIRECTED_NONCE_V2} only`);
        expect(submitFill).not.toHaveBeenCalled();
        expect(pins.heldFor("row")).toHaveLength(0);
        expect(store.attempts.size).toBe(0);
        expect(store.refused.has("row")).toBe(true);
    });

    it("leaves the choice of offer contract to the host", async () => {
        const { outcome, submitFill } = await settleCase({ contractVersion: "custom-offer-v7" });
        expect(outcome).toEqual({ status: "submitted" });
        expect(submitFill).toHaveBeenCalledOnce();
    });

    it("refuses a signer that changes the plan before the submission latch", async () => {
        const { outcome, submitFill, pins } = await settleCase({
            over: {
                fill: {
                    rebuild: async () => directedFill(undefined, true),
                    sign: async () => directedFill(undefined, true, true),
                },
            },
        });
        expect(String(outcome)).toContain("changed during signing");
        expect(submitFill).not.toHaveBeenCalled();
        expect(pins.heldFor("row")).toHaveLength(0);
    });

    it.each([false, true])(
        "recovers a different planner's signed layout after restart (reordered %s)",
        async (reordered) => {
            const template = "alternate-planner/2";
            const plan = directedFill(undefined, true, reordered);
            const graph = { ...plan, graphId: digestJointGraph(plan, template) };
            const { row, store, submitFill, outcome } = await settleCase({
                over: {
                    fillTemplate: template,
                    fill: { rebuild: async () => graph, sign: carrierFillSigner(solver, template) },
                },
            });
            expect(outcome).toEqual({ status: "submitted" });
            const bound = (await store.readCarrierAttempt(row.id))!;
            const request = storedFillRequest(row, bound);
            const index = reordered ? 2 : 0;
            expect(request).toMatchObject({
                covenantOutputIndex: index,
                taxiInputIndexes: [reordered ? 0 : 2],
            });
            expect(submitFill).toHaveBeenCalledWith(request);
            expect(keysOn(request.arkTx, index)).toEqual([me]);
            expect(keysOn(request.arkTx, reordered ? 0 : 2)).toEqual([]);
            expect(keysOn(request.checkpoints[index]!, 0)).toEqual([me]);
            const final = txOf(request.arkTx);
            const checkpoint = txOf(request.checkpoints[index]!);
            const recover = observerFor(store, {
                chain: settlementChain(final, checkpoint, index),
            });
            expect(await recover(row)).toEqual({ status: "settled", txid: final.id });
            expect(submitFill).toHaveBeenCalledOnce();
        },
        15_000,
    );

    it("never latches a fill past the deadline the Taxi now grants, even when the covenant still verifies", async () => {
        const { store, submitFill, pins, wallet, outcome, unanswered } = await settleCase({
            over: {
                resolve: async () =>
                    ({
                        inputExpiryFloor: { kind: "height", value: 1_500n },
                        expiresAt: 1_500,
                    }) as never,
            },
        });
        expect(String(outcome)).toContain("is bound until 1530 and the Taxi now serves 1500");
        expect(submitFill).not.toHaveBeenCalled();
        expect(unanswered.size).toBe(0);
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("not_submitted");
        expect(pins.heldFor("row")).toHaveLength(0);
        expect(wallet.reserved()).toEqual(new Set());
    });

    it.each(["fill_submission_ambiguous", "swap_fill_submission_ambiguous"])(
        "keeps an attempt answered %s pinned and observable, and never replays it",
        async (code) => {
            const reply = new TaxiError(
                code,
                "fill submission is ambiguous (ambiguous: reconcile before retrying)",
            );
            const { store, pins, outcome, unanswered } = await settleCase({
                post: async () => {
                    throw reply;
                },
            });
            expect(outcome).toBe(reply);
            expect(unanswered.size).toBe(0);
            expect((await store.readCarrierAttempt("row"))?.phase).toBe("submitting");
            expect(pins.heldFor("row")).toHaveLength(1);
        },
    );

    it("keeps a POST that timed out as submitted, pinned, for reconciliation rather than release", async () => {
        const timedOut = new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
        );
        const { store, pins, wallet, coin, outcome, unanswered } = await settleCase({
            post: async () => {
                throw timedOut;
            },
        });
        expect(unanswered).toEqual(new Set(["row"]));
        expect(outcome).toBe(timedOut);
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("submitting");
        expect(pins.heldFor("row")).toHaveLength(1);
        expect(wallet.reserved()).toEqual(new Set([`${coin.txid}:${coin.vout}`]));

        const replayed: unknown[] = [];
        const cancel = vi.fn(async () => ({ status: "pending" as const }));
        const reconcile = observerFor(store, {
            pins,
            cancel,
            resubmit: async (row, attempt) => void replayed.push(storedFillRequest(row, attempt)),
            unanswered,
        });
        const row = rowFor();
        expect(await reconcile(row)).toEqual({ status: "pending" });
        expect(await reconcile(row)).toEqual({ status: "pending" });
        expect(replayed).toEqual([
            storedFillRequest(row, (await store.readCarrierAttempt("row"))!),
        ]);
        expect(cancel).toHaveBeenCalledOnce();
    });

    it("still reports the rebuild failure when the cleanup read fails too, and keeps the pin", async () => {
        let reads = 0;
        const { store, submitFill, pins, outcome } = await settleCase({
            over: (opened) => {
                const read = opened.readCarrierAttempt.bind(opened);
                vi.spyOn(opened, "readCarrierAttempt").mockImplementation(async (id) => {
                    if (++reads > 1) throw new Error("cleanup read failed");
                    return read(id);
                });
                return {
                    fill: {
                        rebuild: async () => {
                            throw new Error("rebuild failed");
                        },
                        sign: async (graph) => graph,
                    },
                };
            },
        });
        expect(submitFill).not.toHaveBeenCalled();
        expect(String(outcome)).toContain("rebuild failed");
        expect((outcome as AggregateError).errors).toEqual([
            new Error("rebuild failed"),
            new Error("cleanup read failed"),
        ]);
        expect(pins.heldFor("row")).toHaveLength(1);
        expect(store.attempts.get("row")?.phase).toBe("prepared");
    });

    it("submits the latched graph without a second readCarrierAttempt call", async () => {
        const { store, submitFill, pins, unanswered, atPost, outcome } = await settleCase({
            over: (opened) => {
                const mark = opened.markCarrierAttemptSubmitting.bind(opened);
                vi.spyOn(opened, "markCarrierAttemptSubmitting").mockImplementation(
                    async (id, expected) => {
                        const marked = await mark(id, expected);
                        if (marked)
                            vi.spyOn(opened, "readCarrierAttempt").mockRejectedValue(
                                new Error("read failed"),
                            );
                        return marked;
                    },
                );
                return {};
            },
        });
        expect(outcome).toEqual({ status: "submitted" });
        expect(submitFill).toHaveBeenCalledOnce();
        expect(atPost.map((attempt) => attempt?.phase)).toEqual(["submitting"]);
        expect(unanswered.size).toBe(0);
        expect(pins.heldFor("row")).toHaveLength(1);
        await expect(store.readCarrierAttempt("row")).rejects.toThrow("read failed");
    });

    it("does not post a fill whose deadline passed while its durable writes were in flight", async () => {
        let late = false;
        const { store, submitFill, pins, outcome, unanswered } = await settleCase({
            over: (opened) => {
                const mark = opened.markCarrierAttemptSubmitting.bind(opened);
                vi.spyOn(opened, "markCarrierAttemptSubmitting").mockImplementation(
                    async (id, expected) => {
                        const marked = await mark(id, expected);
                        late = true;
                        return marked;
                    },
                );
                return { now: () => (late ? 9_000 : 1_000) };
            },
        });
        expect(String(outcome)).toContain("expired");
        expect(submitFill).not.toHaveBeenCalled();
        expect(unanswered.size).toBe(0);
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("not_submitted");
        expect(pins.heldFor("row")).toHaveLength(0);
        const cancel = vi.fn(async () => ({ status: "pending" as const }));
        const resubmit = vi.fn(async () => {});
        const reconcile = observerFor(store, { pins, cancel, resubmit, unanswered });
        expect(await reconcile(rowFor())).toEqual({ status: "pending" });
        expect(resubmit).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();
    });

    it("keeps an expired fill latched and pinned when its unsent resolution cannot commit", async () => {
        let late = false;
        const { store, submitFill, pins, unanswered, outcome } = await settleCase({
            over: (opened) => {
                const mark = opened.markCarrierAttemptSubmitting.bind(opened);
                vi.spyOn(opened, "markCarrierAttemptSubmitting").mockImplementation(
                    async (id, expected) => {
                        const marked = await mark(id, expected);
                        late = true;
                        return marked;
                    },
                );
                vi.spyOn(opened, "refuseExpiredCarrierAttempt").mockRejectedValue(
                    new Error("refusal write failed"),
                );
                return { now: () => (late ? 9_000 : 1_000) };
            },
        });
        expect(String(outcome)).toContain("expired");
        expect(submitFill).not.toHaveBeenCalled();
        expect((await store.readCarrierAttempt("row"))?.phase).toBe("submitting");
        expect(pins.heldFor("row")).toHaveLength(1);
        expect(unanswered.size).toBe(0);
    });
});
