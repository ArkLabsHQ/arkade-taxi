import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import DatabaseCtor, { type Database } from "better-sqlite3";
import { MIGRATIONS, SchemaDriftError, type Migration } from "../src/index";
import { migrate } from "../src/migrate";
import { PRE_RUNNER_SCHEMA } from "./preRunnerSchema";

const BASELINE_CHECKSUM = "14d86c525134901b31905511fc68bbeca80345fea0d719a7d1330f86bc4c35f0";

const dir = mkdtempSync(join(tmpdir(), "taxi-migrate-"));
const handles: Database[] = [];
afterEach(() => {
    for (const db of handles.splice(0)) if (db.open) db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function open(path = ":memory:"): Database {
    const db = new DatabaseCtor(path);
    handles.push(db);
    return db;
}
const history = (db: Database) =>
    db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
const objects = (db: Database) =>
    db.prepare("SELECT name FROM sqlite_master ORDER BY name").pluck().all();
const userVersion = (db: Database) => db.pragma("user_version", { simple: true });

const one: Migration = {
    version: 1,
    name: "one",
    sql: "CREATE TABLE one (id INTEGER PRIMARY KEY)",
};
const failing: Migration = {
    version: 2,
    name: "two",
    sql: "CREATE TABLE two (id INTEGER); INSERT INTO missing VALUES (1)",
};

describe("migrate", () => {
    it("applies the baseline to an empty database and records its pinned checksum", () => {
        const db = open();
        migrate(db, MIGRATIONS, 1_000);
        expect(history(db)).toEqual([
            { version: 1, name: "baseline", checksum: BASELINE_CHECKSUM, applied_at: 1_000 },
        ]);
        expect(userVersion(db)).toBe(1);
    });

    it("changes nothing when run again, from an LF or a CRLF checkout", () => {
        const db = open();
        migrate(db, MIGRATIONS, 1_000);
        const before = db.serialize();
        migrate(db, MIGRATIONS, 2_000);
        migrate(
            db,
            MIGRATIONS.map((m) => ({ ...m, sql: m.sql.replace(/\n/g, "\r\n") })),
            3_000,
        );
        expect(db.serialize()).toEqual(before);
    });

    it.each([
        ["checksum", "0".repeat(64)],
        ["name", "renamed"],
    ])("refuses an applied migration whose %s differs from the build", (column, value) => {
        const db = open();
        migrate(db);
        db.prepare(`UPDATE schema_migrations SET ${column} = ?`).run(value);
        expect(() => migrate(db)).toThrow(SchemaDriftError);
    });

    it("refuses a database newer than this build", () => {
        const db = open();
        migrate(db);
        db.prepare("INSERT INTO schema_migrations VALUES (99, 'future', ?, 0)").run("0".repeat(64));
        expect(() => migrate(db)).toThrow(/newer than this build/);
    });

    it("refuses a database built before the runner and leaves it unchanged", () => {
        const db = open();
        db.exec(PRE_RUNNER_SCHEMA);
        db.pragma("user_version = 1");
        const before = db.serialize();
        expect(() => migrate(db)).toThrow(
            /user_version 1\).*before the schema runner.*no upgrade path/,
        );
        expect(db.serialize()).toEqual(before);
    });

    it("rolls a failing migration back whole", () => {
        const db = open();
        expect(() => migrate(db, [one, failing])).toThrow(/no such table: missing/);
        expect(objects(db)).toEqual([]);
        migrate(db, [one]);
        db.exec("INSERT INTO one VALUES (7)");
        expect(() => migrate(db, [one, failing])).toThrow(/no such table: missing/);
        expect(userVersion(db)).toBe(1);
        expect(history(db)).toMatchObject([{ version: 1, name: "one" }]);
        expect(objects(db)).toEqual(["one", "schema_migrations"]);
        expect(db.prepare("SELECT id FROM one").pluck().all()).toEqual([7]);
    });

    it.each([
        ["with a gap", [1, 3]],
        ["out of order", [2, 1]],
        ["not starting at 1", [2]],
    ])("refuses a list %s before touching the database", (_, versions) => {
        const db = open();
        db.close();
        expect(() =>
            migrate(
                db,
                versions.map((version) => ({ ...one, version })),
            ),
        ).toThrow(/numbered 1, 2, 3/);
    });

    it("lets two handles on one file migrate it once", () => {
        const path = join(dir, "two-handles.sqlite");
        const first = open(path);
        const second = open(path);
        second.pragma("busy_timeout = 0");
        migrate(first, MIGRATIONS, 1_000);
        first.exec("BEGIN IMMEDIATE");
        expect(() => migrate(second, MIGRATIONS, 2_000)).toThrow(/database is locked/);
        first.exec("COMMIT");
        migrate(second, MIGRATIONS, 2_000);
        for (const db of [first, second]) {
            expect(history(db)).toMatchObject([{ version: 1, applied_at: 1_000 }]);
            expect(userVersion(db)).toBe(1);
        }
    });

    it("refuses a table dropped by hand", () => {
        const db = open();
        migrate(db);
        db.exec("DROP TABLE proceeds_local_intents");
        expect(() => migrate(db)).toThrow(/incompatible database schema/i);
    });

    it("ignores the SDK's own tables", () => {
        const db = open();
        migrate(db);
        db.exec(
            "CREATE TABLE taxi_sdk_x (id TEXT PRIMARY KEY); CREATE INDEX taxi_sdk_x_id ON taxi_sdk_x (id)",
        );
        expect(() => migrate(db)).not.toThrow();
    });
});
