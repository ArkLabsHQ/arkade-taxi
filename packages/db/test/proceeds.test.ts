import { afterEach, describe, expect, it } from "vitest";
import { ProceedsRepository, ReservationRepository } from "../src/index";
import { openDatabase } from "../src/store";

const db = openDatabase(":memory:");
afterEach(() =>
    db.exec(
        "DELETE FROM proceeds_local_intents; DELETE FROM proceeds_inputs; DELETE FROM proceeds_jobs",
    ),
);
const input = { txid: "aa".repeat(32), vout: 0 };
const plan = { inputs: [input], amount: "1001", assets: [], fee: "0", maxFee: "0" };

describe("proceeds reservations", () => {
    it("durably distinguishes local intent proofs and monotonically fences network entry", () => {
        const repo = new ProceedsRepository(db);
        const digest = "dd".repeat(32);
        repo.create("a", plan, 10);
        repo.claim("a", "one", 10, 20);
        expect(repo.submissionEvidence("a")).toEqual({ state: "unsubmitted", localIntents: [] });
        repo.rememberLocalIntent("a", "one", 11, digest);
        expect(new ProceedsRepository(db).submissionEvidence("a")).toEqual({
            state: "unsubmitted",
            localIntents: [digest],
        });
        repo.claim("a", "two", 21, 31);
        expect(() => repo.enterSubmission("a", "one", 21, digest)).toThrow(/lease_lost/);
        expect(repo.submissionEvidence("a").state).toBe("unsubmitted");
        repo.enterSubmission("a", "two", 21, digest);
        repo.update("a", "quarantined", "proceeds_collection_failed", null);
        expect(new ProceedsRepository(db).submissionEvidence("a").state).toBe("entered");
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([input]);
    });
    it("admits a retry of the same plan after an entered submission", () => {
        const repo = new ProceedsRepository(db);
        const digest = "dd".repeat(32);
        const retried = "ee".repeat(32);
        repo.create("a", plan, 10);
        repo.claim("a", "one", 10, 20);
        repo.rememberLocalIntent("a", "one", 11, digest);
        repo.enterSubmission("a", "one", 11, digest);
        repo.rememberLocalIntent("a", "one", 12, retried);
        expect(repo.submissionEvidence("a")).toEqual({
            state: "entered",
            localIntents: [digest, retried],
        });
        expect(() => repo.enterSubmission("a", "one", 12, "ff".repeat(32))).toThrow(
            /intent_unbound/,
        );
        repo.enterSubmission("a", "one", 12, retried);
        expect(repo.submissionEvidence("a").state).toBe("entered");
        expect(repo.cancel("a")).toBe(false);
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([input]);
    });
    it("cannot enter without a durably bound intent or after a marker write failure", () => {
        const repo = new ProceedsRepository(db);
        const digest = "dd".repeat(32);
        repo.create("a", plan, 10);
        repo.claim("a", "one", 10, 20);
        expect(() => repo.enterSubmission("a", "one", 11, digest)).toThrow(/intent_unbound/);
        repo.rememberLocalIntent("a", "one", 11, digest);
        db.exec(
            "CREATE TRIGGER deny_proceeds_entry BEFORE UPDATE OF submission_state ON proceeds_jobs BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL'); END",
        );
        try {
            expect(() => repo.enterSubmission("a", "one", 11, digest)).toThrow("SQLITE_FULL");
            expect(repo.submissionEvidence("a").state).toBe("unsubmitted");
        } finally {
            db.exec("DROP TRIGGER deny_proceeds_entry");
        }
    });
    it("cancels an unsubmitted job with remembered intents but never an entered one", () => {
        const repo = new ProceedsRepository(db);
        const digest = "dd".repeat(32);
        repo.create("a", plan, 10);
        repo.claim("a", "one", 10, 20);
        repo.rememberLocalIntent("a", "one", 11, digest);
        expect(repo.cancel("a")).toBe(true);
        expect(repo.get("a")).toBeUndefined();
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([]);
        expect(db.prepare("SELECT count(*) AS rows FROM proceeds_local_intents").get()).toEqual({
            rows: 0n,
        });

        repo.create("b", plan, 20);
        repo.claim("b", "one", 20, 30);
        repo.rememberLocalIntent("b", "one", 21, digest);
        repo.enterSubmission("b", "one", 21, digest);
        expect(repo.cancel("b")).toBe(false);
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([input]);
    });
    it("drops an entered job only under a held lease", () => {
        const repo = new ProceedsRepository(db);
        const digest = "dd".repeat(32);
        repo.create("a", plan, 10);
        repo.claim("a", "one", 10, 20);
        repo.rememberLocalIntent("a", "one", 11, digest);
        repo.enterSubmission("a", "one", 11, digest);
        expect(repo.cancel("a")).toBe(false);
        expect(() => repo.cancel("a", { owner: "two", now: 12 })).toThrow(/lease_lost/);
        expect(() => repo.cancel("a", { owner: "one", now: 21 })).toThrow(/lease_lost/);
        expect(repo.cancel("a", { owner: "one", now: 12 })).toBe(true);
        expect(repo.get("a")).toBeUndefined();
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([]);
        expect(db.prepare("SELECT count(*) AS rows FROM proceeds_local_intents").get()).toEqual({
            rows: 0n,
        });
    });
    it("rejects a changed reservation snapshot even when selected inputs do not overlap", () => {
        const repo = new ProceedsRepository(db);
        expect(() => repo.create("a", plan, 10, [{ txid: "bb".repeat(32), vout: 1 }])).toThrow(
            /reservation_changed/,
        );
        expect(repo.active()).toBeUndefined();
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([]);
    });
    it("fences competing workers and rejects the old owner after an expired lease is claimed", () => {
        const repo = new ProceedsRepository(db);
        repo.create("a", plan, 10);
        expect(repo.claim("a", "one", 10, 20)).toBe(true);
        expect(repo.claim("a", "two", 19, 29)).toBe(false);
        expect(repo.claim("a", "two", 21, 31)).toBe(true);
        expect(() => repo.assertLease("a", "one", 21)).toThrow(/lease_lost/);
        expect(() => repo.assertLease("a", "two", 21)).not.toThrow();
    });
    it("persists the exact immutable plan and reserves against quote inventory", () => {
        const repo = new ProceedsRepository(db);
        repo.create("a", plan, 10);
        expect(new ProceedsRepository(db).active()).toEqual({
            id: "a",
            plan,
            state: "pending",
            blocker: null,
            commitmentTxid: null,
        });
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([input]);
        expect(() => repo.create("b", plan, 11)).toThrow(/proceeds.*active/);
    });
    it("retains reservations on ambiguous or quarantined outcomes and releases only completion", () => {
        const repo = new ProceedsRepository(db);
        repo.create("a", plan, 10);
        repo.update("a", "quarantined", "proceeds_ambiguous", null);
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([input]);
        repo.complete("a", "bb".repeat(32));
        expect(new ReservationRepository(db).listReservedOutpoints()).toEqual([]);
        expect(repo.active()).toBeUndefined();
    });
    it("cannot overwrite the fee authorization or plan by recreating a completed id", () => {
        const repo = new ProceedsRepository(db);
        repo.create("a", plan, 10);
        repo.complete("a", "bb".repeat(32));
        expect(() => repo.create("a", { ...plan, maxFee: "100" }, 20)).toThrow();
        expect(repo.get("a")?.plan.maxFee).toBe("0");
    });
});
