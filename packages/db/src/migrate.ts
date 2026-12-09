import { createHash } from "node:crypto";
import DatabaseCtor, { type Database } from "better-sqlite3";
import { MIGRATIONS } from "./migrations";

export type Migration = { version: number; name: string; sql: string };

export class SchemaDriftError extends Error {
    override name = "SchemaDriftError";
}

const HISTORY = `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at INTEGER NOT NULL
) STRICT`;

const checksum = (sql: string): string =>
    createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string };

function schemaObjects(db: Database): SchemaObject[] {
    return db
        .prepare<[], SchemaObject>(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .all()
        .map((row) => ({ ...row, sql: row.sql.replace(/\s+/g, " ").trim() }));
}

const references = new WeakMap<readonly Migration[], SchemaObject[]>();

function reference(migrations: readonly Migration[]): SchemaObject[] {
    const cached = references.get(migrations);
    if (cached) return cached;
    const db = new DatabaseCtor(":memory:");
    try {
        db.exec(HISTORY);
        for (const { sql } of migrations) db.exec(sql);
        const objects = schemaObjects(db);
        references.set(migrations, objects);
        return objects;
    } finally {
        db.close();
    }
}

export function migrate(
    db: Database,
    migrations: readonly Migration[] = MIGRATIONS,
    now = Date.now(),
): void {
    for (const [index, { version, name }] of migrations.entries())
        if (version !== index + 1)
            throw new Error(
                `Migrations must be numbered 1, 2, 3… in order: "${name}" is version ${version} at position ${index + 1}`,
            );
    db.transaction(() => {
        const names = db.prepare<[], string>("SELECT name FROM sqlite_master").pluck().all();
        // Any object counts, sqlite_sequence included: a file used before is not ours to adopt.
        if (names.length > 0 && !names.includes("schema_migrations"))
            throw new Error(
                `Refusing a database that holds objects but no schema_migrations table (user_version ${String(db.pragma("user_version", { simple: true }))}). ` +
                    "A Taxi database from before the schema runner has user_version 1; anything else is not a Taxi database. " +
                    "There is no upgrade path: delete the file, or move it aside, and start on a new one.",
            );
        db.exec(HISTORY);
        const applied = db
            .prepare<[], { version: number | bigint; name: string; checksum: string }>(
                "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
            )
            .all();
        const newest = Number(applied.at(-1)?.version ?? 0);
        if (newest > migrations.length)
            throw new Error(
                `Database schema version ${newest} is newer than this build, which knows migrations up to ${migrations.length}`,
            );
        for (const [index, row] of applied.entries()) {
            const expected = migrations[index];
            if (
                Number(row.version) !== expected?.version ||
                row.name !== expected.name ||
                row.checksum !== checksum(expected.sql)
            )
                throw new SchemaDriftError(
                    `Applied migration ${row.version} "${row.name}" (sha256 ${row.checksum}) differs from this build's migration ${index + 1}. Never edit an applied migration; add a new one.`,
                );
        }
        const record = db.prepare(
            "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
        );
        for (const { version, name, sql } of migrations.slice(applied.length)) {
            db.exec(sql);
            record.run(version, name, checksum(sql), now);
            db.pragma(`user_version = ${version}`);
        }
        // Catches a hand-edited database whose history rows still match.
        const expected = reference(migrations);
        const owned = new Set(
            expected.filter(({ type }) => type === "table").map(({ name }) => name),
        );
        const actual = schemaObjects(db).filter(
            ({ name, tbl_name }) => owned.has(name) || owned.has(tbl_name),
        );
        if (JSON.stringify(actual) !== JSON.stringify(expected))
            throw new Error(
                `Incompatible database schema: Taxi tables, indexes or constraints differ from migrations 1 to ${migrations.length}`,
            );
    }).immediate();
}
