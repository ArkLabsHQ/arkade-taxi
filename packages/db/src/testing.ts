import type { Database } from "better-sqlite3";
import type { AdvanceRepositoryOptions } from "./advances";
import { openDatabase, storeOn, type Store } from "./store";

export type { Database } from "better-sqlite3";
export type TestStore = Store & { db: Database };

export function openTestStore(
    path = ":memory:",
    options: AdvanceRepositoryOptions = {},
): TestStore {
    const db = openDatabase(path);
    return { ...storeOn(db, options), db };
}
