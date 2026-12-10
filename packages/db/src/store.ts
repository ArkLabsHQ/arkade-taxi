import DatabaseCtor from "better-sqlite3";
import type { Database } from "better-sqlite3";
import { AdvanceRepository, type AdvanceRepositoryOptions } from "./advances";
import { CustodyRepository } from "./custody";
import { FillRepository } from "./fills";
import { migrate } from "./migrate";
import { PolicyRepository } from "./policy";
import { ProceedsRepository } from "./proceeds";
import { ReceiveQuoteRepository } from "./receiveQuotes";
import { ReservationRepository } from "./reservations";
import { createSqlExecutor } from "./sdkExecutor";

/** `path` may be `":memory:"`. Every INTEGER read on the returned handle is a
 * BigInt: sats above 2^53 do not survive the default number mode. */
export function openDatabase(path: string): Database {
    const db = new DatabaseCtor(path);
    try {
        db.pragma("synchronous = FULL");
        db.defaultSafeIntegers(true);
        migrate(db);
        db.pragma("journal_mode = WAL");
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

export function storeOn(db: Database, options: AdvanceRepositoryOptions = {}) {
    return {
        advances: new AdvanceRepository(db, options),
        policy: new PolicyRepository(db),
        reservations: new ReservationRepository(db),
        fills: new FillRepository(db),
        receiveQuotes: new ReceiveQuoteRepository(db),
        custody: new CustodyRepository(db),
        proceeds: new ProceedsRepository(db),
        sdkExecutor: createSqlExecutor(db),
        close(): void {
            db.close();
        },
    };
}

export type Store = ReturnType<typeof storeOn>;

export function openStore(path: string, options: AdvanceRepositoryOptions = {}): Store {
    return storeOn(openDatabase(path), options);
}
