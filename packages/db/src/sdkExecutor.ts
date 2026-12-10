import type { Database } from "better-sqlite3";
import { withSdkAccess } from "./coordination";

/** The SDK's `SQLExecutor`, restated so db does not import the SDK. */
export type SqlExecutor = {
    run(sql: string, params?: unknown[]): Promise<void>;
    get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
    all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
};

const executors = new WeakMap<Database, SqlExecutor>();

function sdkRow<T>(row: unknown): T {
    if (!row) return row as T;
    return Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
            key,
            typeof value === "bigint" &&
            value >= BigInt(Number.MIN_SAFE_INTEGER) &&
            value <= BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(value)
                : value,
        ]),
    ) as T;
}

export function createSqlExecutor(db: Database): SqlExecutor {
    const existing = executors.get(db);
    if (existing) return existing;
    const executor: SqlExecutor = {
        async run(sql, params = []) {
            withSdkAccess(db, sql, () => db.prepare(sql).run(...params));
        },
        async get<T>(sql: string, params: unknown[] = []) {
            return withSdkAccess(db, sql, () =>
                sdkRow<T | undefined>(
                    db
                        .prepare(sql)
                        .safeIntegers(true)
                        .get(...params),
                ),
            );
        },
        async all<T>(sql: string, params: unknown[] = []) {
            return withSdkAccess(db, sql, () =>
                db
                    .prepare(sql)
                    .safeIntegers(true)
                    .all(...params)
                    .map((row) => sdkRow<T>(row)),
            );
        },
    };
    executors.set(db, executor);
    return executor;
}
