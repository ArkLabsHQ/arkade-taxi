import { afterEach, expect, it, vi } from "vitest";
import { AdvanceRepository } from "@arkade-taxi/db";
import type { Database } from "@arkade-taxi/db/testing";
import type { RuntimeConfig } from "../src/config";
import { advance, config } from "./fixtures";
import { insertReceiveQuote } from "./jointFillFixtures";

const current = vi.hoisted(() => ({
    config: undefined as RuntimeConfig | undefined,
    seed: undefined as ((db: Database) => void) | undefined,
}));
vi.mock("../src/config", async (original) => ({
    ...(await original<typeof import("../src/config")>()),
    loadConfig: () => current.config!,
    resolveRuntimeConfig: async () => current.config!,
}));
vi.mock("@arkade-taxi/db", async (original) => {
    const actual = await original<typeof import("@arkade-taxi/db")>();
    const { openTestStore } = await import("@arkade-taxi/db/testing");
    return {
        ...actual,
        openStore: (...args: Parameters<typeof actual.openStore>) => {
            const store = openTestStore(...args);
            current.seed?.(store.db);
            return store;
        },
    };
});
vi.mock("../src/arkade/operatorWallet", async (original) => ({
    ...(await original<typeof import("../src/arkade/operatorWallet")>()),
    createOperatorRuntime: () => {
        throw new Error("startup got past the exit params check");
    },
}));

afterEach(() => vi.restoreAllMocks());

it("refuses to start on a terminal advance written before the exit leaf", async () => {
    current.config = config();
    current.seed = (db) => {
        new AdvanceRepository(db).insert(advance({ state: "recycled" }));
        db.prepare(
            "UPDATE advances SET exit_signer_key = NULL, exit_delay_type = NULL, exit_delay_value = NULL",
        ).run();
    };
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const argv = process.argv;
    process.argv = [argv[0]!, "cli", "serve"];
    try {
        await import("../src/cli");
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    } finally {
        process.argv = argv;
    }
    expect(stderr).toHaveBeenCalledWith(
        expect.stringMatching(/written before the covenant exit leaf.*recreate the database/),
    );
}, 30_000);

it("refuses to start on a receive quote written before the exit leaf", async () => {
    vi.resetModules();
    current.config = config();
    current.seed = (db) => {
        insertReceiveQuote({ wantAmount: 5n, db });
        db.prepare(
            "UPDATE receive_quotes SET params_json = json_remove(params_json, '$.exitDelay')",
        ).run();
    };
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const argv = process.argv;
    process.argv = [argv[0]!, "cli", "serve"];
    try {
        await import("../src/cli");
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    } finally {
        process.argv = argv;
    }
    expect(stderr).toHaveBeenCalledWith(
        expect.stringMatching(
            /receive quotes were written before the covenant exit leaf.*recreate the database/,
        ),
    );
}, 30_000);
