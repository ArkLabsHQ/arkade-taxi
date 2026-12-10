import { afterEach, describe, expect, it } from "vitest";
import type { Database } from "better-sqlite3";
import { createSqlExecutor } from "../src/sdkExecutor";
import { openDatabase } from "../src/store";

const databases: Database[] = [];
const open = () => {
    const db = openDatabase(":memory:");
    databases.push(db);
    return db;
};
afterEach(() => databases.forEach((db) => db.close()));

describe("SQLite SDK boundary", () => {
    it("returns void, preserves large bigint values, and rejects constraints asynchronously", async () => {
        const sql = createSqlExecutor(open());
        await sql.run("CREATE TABLE sample (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)");
        await expect(
            sql.run("INSERT INTO sample VALUES (?, ?)", [1, 9007199254740993n]),
        ).resolves.toBeUndefined();
        expect(await sql.get("SELECT * FROM sample")).toEqual({ id: 1, amount: 9007199254740993n });
        expect(await sql.all("SELECT amount FROM sample")).toEqual([{ amount: 9007199254740993n }]);
        expect(await sql.get("SELECT * FROM sample WHERE id = 2")).toBeUndefined();
        await expect(sql.run("INSERT INTO sample VALUES (1, 2)")).rejects.toThrow(/UNIQUE/);
    });

    it("keeps Taxi bigint mode while returning SDK numeric flags and sharing transactions", async () => {
        const db = open();
        const sql = createSqlExecutor(db);
        expect(createSqlExecutor(db)).toBe(sql);
        await sql.run("CREATE TABLE sample (value INTEGER NOT NULL)");
        expect((await sql.all<{ notnull: number }>("PRAGMA table_info(sample)"))[0].notnull).toBe(
            1,
        );
        expect(db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1n });
    });
});
