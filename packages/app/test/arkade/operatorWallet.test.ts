import { afterEach, describe, expect, it, vi } from "vitest";
import { AdvanceRepository, PolicyRepository, ProceedsRepository } from "@arkade-taxi/db";
import { openTestStore, type Database } from "@arkade-taxi/db/testing";
import { createHash } from "node:crypto";
import {
    Wallet,
    collectBatchRegistrations,
    ArkAddress,
    VtxoScript,
    CSVMultisigTapscript,
    networks,
    Transaction,
    Proof,
    ArkError,
    type WalletConfig,
    type ExtendedVirtualCoin,
    type ContractManager,
    type BatchRegistration,
    type OnchainProvider,
    type ArkProvider,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { bytesToHex } from "@arkade-taxi/protocol";
import {
    config,
    strangerKey,
    intentProof,
    operatorKey,
    fundingCoin,
    serverKey,
    policy,
} from "../fixtures";
import { arkInfo } from "./fixtures";
import {
    createOperatorRuntime,
    type OperatorRuntimeOptions,
} from "../../src/arkade/operatorWallet";
import { resolveRuntimeConfig } from "../../src/config";
import { createSpendWatcher } from "../../src/watcher";
import { reconcileProceeds } from "../../src/proceeds";

const proofOf = (inputs: { txid: string; vout: number }[]) =>
    ({
        proof: intentProof(inputs),
        message: {
            type: "register",
            valid_at: 0,
            expire_at: 0,
            onchain_output_indexes: [],
            cosigners_public_keys: [],
        },
    }) satisfies Parameters<ArkProvider["registerIntent"]>[0];

/** A batch output (or, preconfirmed, an offchain receipt) whose expiry is `seconds` after birth. */
const livingFor = (seconds: number, isPreconfirmed = false): Partial<ExtendedVirtualCoin> => {
    const born = Math.floor(Date.now() / 1000);
    return {
        isPreconfirmed,
        createdAt: new Date(born * 1000),
        expiresAtHeight: undefined,
        expiresAt: new Date((born + seconds) * 1000),
    };
};

const databases: Database[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const db of databases.splice(0)) db.close();
});

function setup({
    withoutHeld = false,
    reconcileIntervalMs,
    vtxoReadMaxAgeMs,
    phaseLogger,
    heldReader,
}: {
    withoutHeld?: boolean;
    reconcileIntervalMs?: number;
    vtxoReadMaxAgeMs?: number;
    phaseLogger?: OperatorRuntimeOptions["phaseLogger"];
    heldReader?: OperatorRuntimeOptions["heldOutpoints"];
} = {}) {
    const { db, sdkExecutor } = openTestStore(":memory:");
    databases.push(db);
    let now = 1000;
    let info = arkInfo();
    let online = true;
    let height = 100;
    let time = 1789132000;
    let expiryTime: Date | undefined;
    let expiry: number | undefined = 400;
    let release: (() => void) | undefined;
    let pause: Promise<void> | undefined;
    let created = 0;
    let disposed = 0;
    let providerReads = 0;
    let inventoryReads = 0;
    let inventorySyncs = 0;
    let syncedAt: number | undefined;
    const inventoryFilters: unknown[] = [];
    let coins: Partial<ExtendedVirtualCoin>[] = [{}];
    let taxiReserved: { txid: string; vout: number }[] = [];
    let held: { txid: string; vout: number }[] = [];
    let reservationReadFails = false;
    let address = new ArkAddress(serverKey, operatorKey, "tark").encode();
    let walletConfig: WalletConfig;
    const events: string[] = [];
    let settleGate: Promise<void> | undefined;
    let startBackground!: () => void;
    const backgroundStart = new Promise<void>((resolve) => (startBackground = resolve));
    let backgroundPoll: Promise<string> | undefined;
    let creationGate: Promise<void> | undefined;
    let creationEntered: (() => void) | undefined;
    const onchainProvider = {
        getChainTip: async () => ({ height, hash: "aa".repeat(32), time }),
    } as OnchainProvider;
    type FakeWallet = ReturnType<typeof makeWallet>;
    // What the first wallet's poll does: board a deposit plus whatever renewal selects.
    let backgroundWork = async (self: FakeWallet): Promise<string> =>
        self.settle({
            inputs: [{ txid: "bd".repeat(32), vout: 0 }, ...(await self.getSpendableVtxos())],
            outputs: [],
        });
    // A fresh wallet, manager and provider per creation, as Wallet.create gives.
    const makeWallet = (cfg: WalletConfig) => {
        const self = {
            settle: async (params: {
                inputs: { txid: string; vout: number }[];
                outputs: unknown[];
            }) => {
                events.push(`settle:${params.inputs.map(({ txid }) => txid.slice(0, 2)).join()}`);
                const request = proofOf(params.inputs);
                const record: BatchRegistration = {
                    proofTxId: Transaction.fromPSBT(base64.decode(request.proof)).id,
                    state: "waiting_to_submit",
                    createdAt: now,
                    updatedAt: now,
                    registerProof: request.proof,
                    registerProofMessage: Proof.encodeMessage(request.message),
                    deleteProof: request.proof,
                    deleteProofMessage: JSON.stringify({ type: "delete", expire_at: 0 }),
                    partialForfeits: [],
                    proofInputs: params.inputs,
                };
                await cfg.storage!.intentRepository!.saveBatchRegistration(record).catch(() => {});
                const id = await cfg.arkProvider!.registerIntent(request);
                await settleGate;
                await cfg.storage!.intentRepository!.saveBatchRegistration({
                    ...record,
                    state: "batch_succeeded",
                });
                events.push("settle:end");
                return id;
            },
            getVtxoManager: async () => {
                // Born with a lazily created manager, like the SDK's poll timer.
                backgroundPoll ??= backgroundStart.then(() => backgroundWork(self));
                return manager;
            },
            getAddress: async () => address,
            getSpendableVtxos: async (filter?: { maxSyncAgeMs?: number }) => {
                inventoryReads++;
                inventoryFilters.push(filter);
                // ContractManager.syncedWithin: 0 or less always syncs.
                const window2 = filter?.maxSyncAgeMs ?? 0;
                if (window2 <= 0 || syncedAt === undefined || now - syncedAt >= window2) {
                    inventorySyncs++;
                    syncedAt = now;
                }
                await pause;
                return coins.map((overrides) => ({
                    txid: "aa".repeat(32),
                    vout: 0,
                    value: 20000,
                    expiresAtHeight: expiry,
                    expiresAt: expiryTime,
                    ...overrides,
                }));
            },
            getContractManager: async () => ({
                getSyncState: () => ({ mode: online ? "online" : "degraded", lastSyncedAt: now }),
            }),
            getProviderConnectionState: () => ({ mode: online ? "online" : "degraded" }),
            onchainProvider: cfg.onchainProvider!,
            dispose: async () => {
                disposed++;
            },
        };
        const manager = {
            renewVtxos: async () =>
                self.settle({ inputs: await self.getSpendableVtxos(), outputs: [] }),
        };
        return self;
    };
    const cfg = config({
        addressHrp: "tark",
        ...(reconcileIntervalMs && { reconcileIntervalMs }),
        ...(vtxoReadMaxAgeMs !== undefined && { vtxoReadMaxAgeMs }),
    });
    const runtime = createOperatorRuntime(cfg, sdkExecutor, {
        phaseLogger,
        now: () => now,
        providers: {
            arkProvider: {
                getInfo: async () => {
                    providerReads++;
                    return info;
                },
            },
        },
        walletFactory: async (cfg: WalletConfig) => {
            walletConfig = cfg;
            created++;
            creationEntered?.();
            await creationGate;
            return makeWallet(cfg) as unknown as Wallet;
        },
        onchainProvider,
        reservedOutpoints: () => {
            if (reservationReadFails) throw new Error("reservation read failed");
            return taxiReserved;
        },
        // The e2e suite is not typechecked: a caller there could leave it out.
        heldOutpoints: withoutHeld ? (undefined as never) : (heldReader ?? (() => held)),
    });
    return {
        runtime,
        db,
        config: cfg,
        events,
        holdCreation: () => {
            let entered!: () => void;
            let release!: () => void;
            const pending = new Promise<void>((resolve) => (entered = resolve));
            creationGate = new Promise<void>((resolve) => (release = resolve));
            creationEntered = entered;
            return { entered: pending, release };
        },
        get walletConfig() {
            return walletConfig;
        },
        get backgroundPoll() {
            return backgroundPoll!;
        },
        startBackground: () => startBackground(),
        setBackgroundWork: (work: () => Promise<string>) => {
            backgroundWork = work;
        },
        renew: async () => (await runtime.wallet!.getVtxoManager()).renewVtxos(),
        holdSettle: () => {
            let open!: () => void;
            settleGate = new Promise<void>((resolve) => (open = resolve));
            return () => {
                settleGate = undefined;
                open();
            };
        },
        setHeld: (value: { txid: string; vout: number }[]) => {
            held = value;
        },
        setAddress: (value: string) => {
            address = value;
        },
        setCoin: (v: Partial<ExtendedVirtualCoin>) => {
            coins = [v];
        },
        setCoins: (values: Partial<ExtendedVirtualCoin>[]) => {
            coins = values;
        },
        setExpiry: (v: number | undefined) => {
            expiry = v;
        },
        setTime: (v: number) => {
            time = v;
        },
        setExpiryTime: (v: Date) => {
            expiry = undefined;
            expiryTime = v;
        },
        setOnline: (v: boolean) => {
            online = v;
        },
        setHeight: (v: number) => {
            height = v;
        },
        setNow: (v: number) => {
            now = v;
        },
        setInfo: (v: typeof info) => {
            info = v;
        },
        setTaxiReserved: (value: { txid: string; vout: number }[]) => {
            taxiReserved = value;
        },
        failReservationRead: () => {
            reservationReadFails = true;
        },
        counts: () => ({ created, disposed }),
        ioCounts: () => ({ providerReads, inventoryReads }),
        syncCount: () => inventorySyncs,
        inventoryFilters: () => inventoryFilters,
        pause: () => {
            pause = new Promise<void>((resolve) => {
                release = resolve;
            });
        },
        release: () => release?.(),
    };
}

describe("persistent operator runtime safety", () => {
    it("keeps canonical tip observation independent of a retired wallet while preserving a real tip failure pause", async () => {
        const s = setup();
        await s.runtime.refresh();
        const onchainProvider = s.walletConfig.onchainProvider as OnchainProvider;
        const getChainTip = vi.spyOn(onchainProvider, "getChainTip");
        const terms = new PolicyRepository(s.db);
        terms.update(policy(), "test");
        const watcher = createSpendWatcher({
            advances: new AdvanceRepository(s.db),
            policy: terms,
            indexer: s.runtime.providers.indexerProvider,
            config: s.config,
            now: () => 1,
            tip: s.runtime.getChainTip,
        });
        const creation = s.holdCreation();
        s.setInfo(arkInfo({ digest: "changed" }));
        const refresh = s.runtime.refresh();
        try {
            await creation.entered;
            expect(s.runtime.wallet).toBeUndefined();
            expect(s.counts()).toEqual({ created: 2, disposed: 1 });
            expect(s.walletConfig.onchainProvider).toBe(onchainProvider);
            expect(s.runtime.pendingCheck()).toBeDefined();
            await watcher.catchUp();
            expect(terms.get().paused).toBe(false);
            expect(watcher.status().blockers).toEqual([]);
            expect(getChainTip).toHaveBeenCalledTimes(1);

            getChainTip.mockRejectedValueOnce(new Error("Esplora unavailable"));
            await watcher.catchUp();
            expect(watcher.status().blockers).toContainEqual({
                code: "canonical_tip_unavailable",
                detail: "canonical chain tip hash, height, and time are unavailable",
            });
            expect(terms.get().paused).toBe(true);
            await watcher.catchUp();
            expect(watcher.status().blockers).toEqual([]);
            expect(terms.get().paused).toBe(true);
            expect(s.runtime.wallet).toBeUndefined();
            s.runtime.stop();
            await watcher.catchUp();
            expect(watcher.status().blockers).toEqual([]);
            expect(terms.get().paused).toBe(true);
        } finally {
            creation.release();
            await refresh;
            await watcher.stop();
            await s.runtime.dispose();
        }
    });

    it("records a pending runtime wait without changing parallel checks or publishing their values", async () => {
        const debug = vi.fn();
        const s = setup({ phaseLogger: { debug } });
        s.pause();
        const pending = s.runtime.refresh();
        try {
            await vi.waitFor(() =>
                expect(debug.mock.calls).toContainEqual([
                    expect.objectContaining({ phase: "runtime.spendableVtxos", outcome: "start" }),
                    "operational phase",
                ]),
            );
            expect(s.runtime.safety().blockers).toContain("runtime_checking");
            expect(debug.mock.calls).toContainEqual([
                expect.objectContaining({ phase: "runtime.chainTip", outcome: "ok" }),
                "operational phase",
            ]);
            expect(debug.mock.calls).not.toContainEqual([
                expect.objectContaining({ phase: "runtime.spendableVtxos", outcome: "ok" }),
                "operational phase",
            ]);
        } finally {
            s.release();
            await pending;
        }
        expect(s.runtime.safety().blockers).toEqual([]);
        for (const [fields, message] of debug.mock.calls) {
            expect(Object.keys(fields).sort()).toEqual(["elapsedMs", "outcome", "phase"]);
            expect(fields.elapsedMs).toBeGreaterThanOrEqual(0);
            expect(Number.isFinite(fields.elapsedMs)).toBe(true);
            expect(message).toBe("operational phase");
        }
    });

    it.each([false, true])(
        "records failure without exposing its cause or changing sync throw handling (%s)",
        async (synchronous) => {
            const debug = vi.fn();
            const s = setup({ phaseLogger: { debug } });
            await s.runtime.refresh();
            debug.mockClear();
            const failure = new Error("credentials=PRIVATE_PHASE_FAILURE");
            const inventory = vi.spyOn(s.runtime.wallet!, "getSpendableVtxos");
            const tip = vi.spyOn(s.runtime.wallet!.onchainProvider, "getChainTip");
            if (synchronous)
                tip.mockImplementation(() => {
                    throw failure;
                });
            else tip.mockRejectedValue(failure);
            const state = await s.runtime.refresh();
            expect(state.blockers).toContain(
                synchronous ? "wallet_unavailable" : "chain_tip_unavailable",
            );
            expect(debug.mock.calls).toContainEqual([
                expect.objectContaining({ phase: "runtime.chainTip", outcome: "error" }),
                "operational phase",
            ]);
            expect(JSON.stringify(debug.mock.calls)).not.toContain("PRIVATE_PHASE_FAILURE");
            expect(inventory).toHaveBeenCalledTimes(synchronous ? 0 : 1);
        },
    );

    it.each([
        { window: 5_000, at: 1_000 + 4_999, syncs: 1 },
        { window: 5_000, at: 1_000 + 5_000, syncs: 2 },
        { window: 0, at: 1_000, syncs: 2 },
    ])(
        "reuses a sync within a $window ms inventory window ($syncs sync(s))",
        async ({ window, at, syncs }) => {
            const s = setup({ vtxoReadMaxAgeMs: window });
            expect((await s.runtime.refresh()).blockers).toEqual([]);
            s.setNow(at);
            expect((await s.runtime.refresh()).blockers).toEqual([]);
            expect(s.ioCounts()).toEqual({ providerReads: 2, inventoryReads: 2 });
            expect(s.syncCount()).toBe(syncs);
            expect(s.inventoryFilters()).toEqual(
                Array(2).fill({
                    withRecoverable: true,
                    withUnrolled: false,
                    maxSyncAgeMs: window,
                }),
            );
        },
    );

    it("never lets the inventory window outlive the snapshot staleness bound", async () => {
        const s = setup({ reconcileIntervalMs: 1_000, vtxoReadMaxAgeMs: 60_000 });
        await s.runtime.refresh();
        expect(s.inventoryFilters()).toEqual([
            { withRecoverable: true, withUnrolled: false, maxSyncAgeMs: 1_000 },
        ]);
    });

    it("keeps runtime safety checks working when the diagnostic logger throws", async () => {
        const debug = vi.fn(() => {
            throw new Error("PRIVATE_LOGGER_FAILURE");
        });
        const s = setup({ phaseLogger: { debug } });
        const state = await s.runtime.refresh();
        expect(state.blockers).toEqual([]);
        expect(s.ioCounts()).toEqual({ providerReads: 1, inventoryReads: 1 });
        expect(debug).toHaveBeenCalled();
    });

    it("awaits the current settlement guard before registering an intent", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let checking = false;
        let yieldedAfterMarker = false;
        const boundary = vi.fn(() => {
            queueMicrotask(() => {
                yieldedAfterMarker = true;
            });
        });
        register.mockImplementation(async () => {
            expect(boundary).toHaveBeenCalledTimes(1);
            expect(yieldedAfterMarker).toBe(false);
            return "intent";
        });
        const work = s.runtime.withSettlement(
            async () => s.runtime.wallet!.settle({ inputs: [], outputs: [] }),
            async () => {
                checking = true;
                await gate;
                return boundary;
            },
        );
        try {
            await vi.waitFor(() => expect(checking).toBe(true));
            expect(register).not.toHaveBeenCalled();
        } finally {
            release();
            await work;
        }
        expect(register).toHaveBeenCalledTimes(1);
    });
    it.each(["ended", "replaced"] as const)(
        "refuses a suspended authorizer after its settlement context is %s",
        async (context) => {
            const s = setup();
            const register = vi
                .spyOn(s.runtime.providers.arkProvider, "registerIntent")
                .mockResolvedValue("intent");
            let release!: () => void;
            let entered!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const checking = new Promise<void>((resolve) => (entered = resolve));
            const boundary = vi.fn();
            let request!: Promise<string>;
            await s.runtime.withSettlement(
                async (wallet) => {
                    request = wallet.settle({ inputs: [], outputs: [] });
                    void request.catch(() => {});
                    await checking;
                },
                async () => {
                    entered();
                    await gate;
                    return boundary;
                },
            );
            let finishReplacement!: () => void;
            let replacement: Promise<void> | undefined;
            if (context === "replaced") {
                let replacementEntered!: () => void;
                const started = new Promise<void>((resolve) => (replacementEntered = resolve));
                const held = new Promise<void>((resolve) => (finishReplacement = resolve));
                replacement = s.runtime.withSettlement(
                    async () => {
                        replacementEntered();
                        await held;
                    },
                    async () => () => {},
                );
                await started;
            }
            try {
                release();
                await expect(request).rejects.toThrow("proceeds_submission_not_authorized");
                expect(boundary).not.toHaveBeenCalled();
                expect(register).not.toHaveBeenCalled();
            } finally {
                finishReplacement?.();
                await replacement;
                await s.runtime.dispose();
            }
        },
    );
    it.each(["acknowledged", "reply lost"] as const)(
        "re-enters submission when the SDK deletes and re-registers a duplicate intent (%s)",
        async (deletion) => {
            const debug = vi.fn();
            const s = setup({ phaseLogger: { debug } });
            await s.runtime.refresh();
            const inputs = [fundingCoin({ txid: "aa".repeat(32), vout: 0 })];
            const request = proofOf(inputs);
            const digest = createHash("sha256")
                .update(JSON.stringify([request.proof, Proof.encodeMessage(request.message)]))
                .digest("hex");
            const jobs = new ProceedsRepository(s.db);
            jobs.create("duplicate-input", { inputs }, 1000);
            expect(jobs.claim("duplicate-input", "worker", 1000, 61000)).toBe(true);
            const register = vi
                .spyOn(s.runtime.providers.arkProvider, "registerIntent")
                .mockRejectedValueOnce(new ArkError(0, "duplicated input", "FailedPrecondition"))
                .mockResolvedValue("second-registration");
            const remove = vi.spyOn(s.runtime.providers.arkProvider, "deleteIntent");
            const deleteError = new ArkError(0, "delete acknowledgement lost", "Unavailable");
            if (deletion === "acknowledged") remove.mockResolvedValue(undefined);
            else remove.mockRejectedValue(deleteError);
            const wrapped = vi.spyOn(s.walletConfig.arkProvider!, "registerIntent");
            const deleteProof = {
                proof: request.proof,
                message: { type: "delete" as const, expire_at: 0 },
            };
            const signDelete = vi.fn(async () => deleteProof);
            const sdk = Object.assign(Object.create(Wallet.prototype), {
                arkProvider: s.walletConfig.arkProvider,
                makeDeleteIntentSignature: signDelete,
            }) as Wallet;
            const proofTxId = Transaction.fromPSBT(base64.decode(request.proof)).id;
            await s.runtime.storage.intentRepository.saveBatchRegistration({
                proofTxId,
                state: "waiting_to_submit",
                createdAt: 1000,
                updatedAt: 1000,
                registerProof: request.proof,
                registerProofMessage: Proof.encodeMessage(request.message),
                deleteProof: deleteProof.proof,
                deleteProofMessage: JSON.stringify(deleteProof.message),
                partialForfeits: [],
                proofInputs: inputs,
            });
            const guard = vi.fn(async (intent) => {
                expect(intent).toEqual(request);
                jobs.rememberLocalIntent("duplicate-input", "worker", 1000, digest);
                return () => jobs.enterSubmission("duplicate-input", "worker", 1000, digest);
            });
            try {
                const attempt = s.runtime.withSettlement(
                    () => sdk.safeRegisterIntent(request, inputs),
                    guard,
                );
                if (deletion === "acknowledged")
                    await expect(attempt).resolves.toBe("second-registration");
                else await expect(attempt).rejects.toBe(deleteError);
                expect(register).toHaveBeenCalledTimes(deletion === "acknowledged" ? 2 : 1);
                expect(wrapped).toHaveBeenCalledTimes(deletion === "acknowledged" ? 2 : 1);
                expect(remove).toHaveBeenCalledExactlyOnceWith(deleteProof);
                expect(signDelete).toHaveBeenCalledExactlyOnceWith(inputs);
                expect(new ProceedsRepository(s.db).submissionEvidence("duplicate-input")).toEqual({
                    state: "entered",
                    localIntents: [digest],
                });
                expect(reconcileProceeds(inputs, [])).toEqual({ kind: "retry" });
                await expect(
                    s.runtime.withSettlement(() => sdk.safeRegisterIntent(request, inputs), guard),
                ).resolves.toBe("second-registration");
                expect(register).toHaveBeenCalledTimes(deletion === "acknowledged" ? 3 : 2);
                expect(remove).toHaveBeenCalledTimes(1);
                const logs = debug.mock.calls.filter(([fields]) =>
                    /runtime\.(?:proceeds\.(?:registrationGuard|registerIntent)|intent\.deleteIntent)$/.test(
                        fields.phase,
                    ),
                );
                expect(logs.map(([{ phase, outcome }]) => [phase, outcome])).toEqual([
                    ["runtime.proceeds.registrationGuard", "start"],
                    ["runtime.proceeds.registrationGuard", "ok"],
                    ["runtime.proceeds.registerIntent", "start"],
                    ["runtime.proceeds.registerIntent", "error"],
                    ["runtime.intent.deleteIntent", "start"],
                    ["runtime.intent.deleteIntent", deletion === "acknowledged" ? "ok" : "error"],
                    ...(deletion === "acknowledged"
                        ? [
                              ["runtime.proceeds.registrationGuard", "start"],
                              ["runtime.proceeds.registrationGuard", "ok"],
                              ["runtime.proceeds.registerIntent", "start"],
                              ["runtime.proceeds.registerIntent", "ok"],
                          ]
                        : []),
                    ["runtime.proceeds.registrationGuard", "start"],
                    ["runtime.proceeds.registrationGuard", "ok"],
                    ["runtime.proceeds.registerIntent", "start"],
                    ["runtime.proceeds.registerIntent", "ok"],
                ]);
                for (const [fields, message] of logs) {
                    expect(Object.keys(fields).sort()).toEqual(["elapsedMs", "outcome", "phase"]);
                    expect(Number.isFinite(fields.elapsedMs)).toBe(true);
                    expect(fields.elapsedMs).toBeGreaterThanOrEqual(0);
                    expect(message).toBe("operational phase");
                }
                expect(JSON.stringify(logs)).not.toContain(request.proof);
                expect(JSON.stringify(logs)).not.toMatch(
                    /duplicated input|delete acknowledgement lost/,
                );
            } finally {
                await s.runtime.dispose();
            }
        },
    );
    it("preserves the provider ArkError identity while recording registration phases", async () => {
        const debug = vi.fn();
        const s = setup({ phaseLogger: { debug } });
        const refusal = new ArkError(23, "PRIVATE registration refusal", "INVALID_INTENT_PROOF");
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockRejectedValue(refusal);
        try {
            await expect(
                s.runtime.withSettlement(
                    (wallet) => wallet.settle({ inputs: [], outputs: [] }),
                    async () => () => {},
                ),
            ).rejects.toBe(refusal);
            expect(debug).toHaveBeenCalledWith(
                {
                    phase: "runtime.proceeds.registerIntent",
                    outcome: "error",
                    elapsedMs: expect.any(Number),
                },
                "operational phase",
            );
            expect(JSON.stringify(debug.mock.calls)).not.toContain("PRIVATE registration refusal");
        } finally {
            await s.runtime.dispose();
        }
    });
    it("does not register when the synchronous durable boundary marker fails", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await expect(
            s.runtime.withSettlement(
                async () => s.runtime.wallet!.settle({ inputs: [], outputs: [] }),
                async () => () => {
                    throw new Error("SQLITE_FULL");
                },
            ),
        ).rejects.toThrow("SQLITE_FULL");
        expect(register).not.toHaveBeenCalled();
    });
    it("refuses provider submission when the SDK's initial registration journal write failed", async () => {
        const s = setup();
        await s.runtime.refresh();
        vi.spyOn(s.runtime.storage.intentRepository, "saveBatchRegistration").mockRejectedValue(
            new Error("SQLITE_FULL"),
        );
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await expect(
            s.runtime.withSettlement(
                async () => s.runtime.wallet!.settle({ inputs: [], outputs: [] }),
                async () => () => {},
            ),
        ).rejects.toThrow("operator_registration_not_persisted");
        expect(register).not.toHaveBeenCalled();
    });
    it.each(["reordered", "changed txid", "changed vout"] as const)(
        "checks persisted proof outpoints before registration (%s)",
        async (variant) => {
            const s = setup();
            await s.runtime.refresh();
            const inputs = [
                fundingCoin({
                    txid: bytesToHex(Uint8Array.from({ length: 32 }, (_, i) => i)),
                    vout: 0,
                }),
                fundingCoin({
                    txid: bytesToHex(Uint8Array.from({ length: 32 }, (_, i) => i + 32)),
                    vout: 513,
                }),
            ];
            const repository = s.runtime.storage.intentRepository;
            const save = repository.saveBatchRegistration.bind(repository);
            vi.spyOn(repository, "saveBatchRegistration").mockImplementation((record) => {
                const proofInputs = record.proofInputs
                    .map(({ txid, vout }) => ({ txid, vout }))
                    .reverse();
                if (variant === "changed txid") proofInputs[0].txid = "ff".repeat(32);
                if (variant === "changed vout") proofInputs[0].vout++;
                return save({ ...record, proofInputs });
            });
            const register = vi
                .spyOn(s.runtime.providers.arkProvider, "registerIntent")
                .mockResolvedValue("intent");
            const guard = vi.fn(async () => () => {});
            try {
                const work = s.runtime.withSettlement(
                    (wallet) => wallet.settle({ inputs, outputs: [] }),
                    guard,
                );
                if (variant === "reordered") {
                    await expect(work).resolves.toBe("intent");
                    expect(register).toHaveBeenCalledExactlyOnceWith(proofOf(inputs));
                    expect(guard).toHaveBeenCalledTimes(1);
                } else {
                    await expect(work).rejects.toThrow("operator_registration_not_persisted");
                    expect(register).not.toHaveBeenCalled();
                    expect(guard).not.toHaveBeenCalled();
                }
            } finally {
                await s.runtime.dispose();
            }
        },
    );
    it("pins an active settlement wallet across provider refresh and drains before disposal", async () => {
        const s = setup();
        await s.runtime.refresh();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let entered = false;
        const work = s.runtime.withSettlement(
            async () => {
                entered = true;
                await gate;
            },
            async () => () => {},
        );
        await vi.waitFor(() => expect(entered).toBe(true));
        s.setInfo(arkInfo({ digest: "changed" }));
        expect((await s.runtime.refresh()).blockers).toContain(
            "operator_settlement_provider_changed",
        );
        expect(s.counts().disposed).toBe(0);
        const dispose = s.runtime.dispose();
        await Promise.resolve();
        expect(s.counts().disposed).toBe(0);
        release();
        await Promise.all([work, dispose]);
        expect(s.counts().disposed).toBe(1);
    });
    it("counts spendable subdust repayment but excludes asset fare carriers from the sats funding reserve", async () => {
        const s = setup();
        s.setCoins([
            { vout: 0, value: 20000 },
            { vout: 1, value: 1, isPreconfirmed: true },
            { vout: 2, value: 1, assets: [{ assetId: "12".repeat(34), amount: 1000000n }] },
        ]);
        expect((await s.runtime.refresh()).inventory).toEqual({
            usableSats: 20001n,
            usableVtxos: 2,
            reservedSats: 0n,
            reservedVtxos: 0,
        });
    });
    it("closes admission before reading inventory when the wallet payout differs from configuration", async () => {
        const s = setup();
        s.setAddress(new ArkAddress(serverKey, strangerKey, "tark").encode());
        const snapshot = await s.runtime.refresh();
        expect(snapshot.blockers).toContain("operator_payout_mismatch");
        expect(s.ioCounts().inventoryReads).toBe(0);
        expect(s.runtime.wallet).toBeUndefined();
    });
    it("publishes cached provider identity and exact usable inventory without I/O on read", async () => {
        const s = setup();
        await s.runtime.refresh();
        const before = s.ioCounts();

        expect(s.runtime.safety()).toMatchObject({
            provider: {
                network: "regtest",
                identityOk: true,
                serverPubkey: bytesToHex(serverKey),
                version: "test",
            },
            inventory: {
                usableSats: 20000n,
                reservedSats: 0n,
                usableVtxos: 1,
                reservedVtxos: 0,
            },
        });
        s.runtime.safety();
        expect(s.ioCounts()).toEqual(before);
    });

    it("keeps admission blocked when the real Wallet rejects an intent read failure", async () => {
        const { db, sdkExecutor } = openTestStore(":memory:");
        databases.push(db);
        const info = arkInfo({
            forfeitAddress: new VtxoScript([
                CSVMultisigTapscript.encode({
                    pubkeys: [serverKey],
                    timelock: { type: "blocks", value: 5n },
                }).script,
            ]).onchainAddress(networks.regtest),
        });
        let coin: ExtendedVirtualCoin;
        const providers = {
            arkProvider: { getInfo: async () => info },
        };
        const resolved = await resolveRuntimeConfig(config({ addressHrp: "tark" }), providers);
        const create = Wallet.create;
        const created = vi.spyOn(Wallet, "create").mockImplementation(async function (
            this: typeof Wallet,
            cfg: WalletConfig,
        ) {
            expect(await cfg.arkProvider!.getInfo()).toEqual(info);
            const wallet = await create.call(this, cfg);
            expect(this).toBe(Wallet);
            const script = wallet.offchainTapscript;
            coin = {
                txid: "aa".repeat(32),
                vout: 0,
                value: 20000,
                expiresAtHeight: 400,
                status: { confirmed: false },
                createdAt: new Date(1789132000000),
                script: bytesToHex(script.pkScript),
                isUnrolled: false,
                isSwept: false,
                isSpent: false,
                isPreconfirmed: true,
                tapTree: script.encode(),
                forfeitTapLeafScript: script.forfeit(),
                proofTapLeafScript: script.forfeit(),
                intentTapLeafScript: script.forfeit(),
            };
            vi.spyOn(wallet, "getContractManager").mockResolvedValue({
                getSyncState: () => ({ mode: "online", lastSyncedAt: Date.now() }),
                getContractsWithVtxos: async () => [
                    {
                        contract: {
                            type: "default",
                            script: coin.script,
                            address: await wallet.getAddress(),
                            state: "active",
                            params: {},
                            createdAt: Date.now(),
                        },
                        vtxos: [coin],
                    },
                ],
            } as unknown as ContractManager);
            return wallet;
        });
        const runtime = createOperatorRuntime(resolved, sdkExecutor, {
            providers,
            heldOutpoints: () => [],
            onchainProvider: {
                getChainTip: async () => ({ height: 100, time: 1789132000, hash: "aa".repeat(32) }),
                getCoins: async () => [],
                watchAddresses: async () => () => {},
            } as unknown as OnchainProvider,
        });
        try {
            const snapshot = await runtime.refresh();
            await expect(created.mock.results[0].value).resolves.toBe(runtime.wallet);
            expect(snapshot.blockers).toEqual([]);
            vi.spyOn(runtime.storage.intentRepository, "getLockedVtxoOutpoints").mockRejectedValue(
                new Error("injected intent read failure"),
            );
            await expect(runtime.wallet!.getSpendableVtxos()).rejects.toThrow(
                "injected intent read failure",
            );
            await expect(runtime.assertAdmission()).rejects.toMatchObject({
                code: "runtime_unsafe",
                status: 503,
            });
            expect(runtime.safety().blockers).toContain("wallet_unsynced");
        } finally {
            await runtime.dispose();
        }
    });

    it("excludes explicit locked outpoints from the verified reserve", async () => {
        const s = setup();
        expect((await s.runtime.refresh()).blockers).toEqual([]);
        vi.spyOn(s.runtime.storage.intentRepository, "getLockedVtxoOutpoints").mockResolvedValue([
            { txid: "aa".repeat(32), vout: 0 },
        ]);
        await expect(s.runtime.assertAdmission()).rejects.toMatchObject({ status: 503 });
        expect(s.runtime.safety().blockers).toContain("operator_reserve_low");
        expect(s.runtime.safety().inventory).toEqual({
            usableSats: 0n,
            reservedSats: 20000n,
            usableVtxos: 0,
            reservedVtxos: 1,
        });
    });

    it("counts a reserved valid-value coin before low-expiry filtering", async () => {
        const s = setup();
        s.setExpiry(200);
        vi.spyOn(s.runtime.storage.intentRepository, "getLockedVtxoOutpoints").mockResolvedValue([
            { txid: "aa".repeat(32), vout: 0 },
        ]);

        const snapshot = await s.runtime.refresh();

        expect(snapshot.blockers).toContain("vtxo_expiry_headroom");
        expect(snapshot.inventory).toEqual({
            usableSats: 0n,
            reservedSats: 20000n,
            usableVtxos: 0,
            reservedVtxos: 1,
        });
    });

    it("keeps an unknown-expiry Taxi reservation visible in cached runtime status", async () => {
        const s = setup();
        s.setExpiry(undefined);
        s.setTaxiReserved([{ txid: "aa".repeat(32), vout: 0 }]);

        await s.runtime.refresh();

        expect(s.runtime.safety().blockers).toContain("vtxo_expiry_unknown");
        expect(s.runtime.safety().inventory).toEqual({
            usableSats: 0n,
            reservedSats: 20000n,
            usableVtxos: 0,
            reservedVtxos: 1,
        });
    });

    it("reserves Taxi-only outpoints and releases them from inventory when they disappear", async () => {
        const s = setup();
        s.setTaxiReserved([{ txid: "aa".repeat(32), vout: 0 }]);

        expect((await s.runtime.refresh()).inventory).toEqual({
            usableSats: 0n,
            reservedSats: 20000n,
            usableVtxos: 0,
            reservedVtxos: 1,
        });
        expect(s.runtime.safety().blockers).toContain("operator_reserve_low");

        s.setTaxiReserved([]);
        expect((await s.runtime.refresh()).inventory).toEqual({
            usableSats: 20000n,
            reservedSats: 0n,
            usableVtxos: 1,
            reservedVtxos: 0,
        });
        expect(s.runtime.safety().blockers).not.toContain("operator_reserve_low");
    });

    it("deduplicates overlap between SDK and Taxi reservation locks", async () => {
        const s = setup();
        const first = { txid: "aa".repeat(32), vout: 0 };
        const second = { txid: "bb".repeat(32), vout: 1 };
        s.setCoins([
            { ...first, value: 20000 },
            { ...second, value: 25000 },
        ]);
        vi.spyOn(s.runtime.storage.intentRepository, "getLockedVtxoOutpoints").mockResolvedValue([
            first,
        ]);
        s.setTaxiReserved([first, second]);

        expect((await s.runtime.refresh()).inventory).toEqual({
            usableSats: 0n,
            reservedSats: 45000n,
            usableVtxos: 0,
            reservedVtxos: 2,
        });
    });

    it("closes readiness and counts no uncertain coin usable when Taxi reservations cannot be read", async () => {
        const s = setup();
        s.failReservationRead();

        const snapshot = await s.runtime.refresh();

        expect(snapshot.blockers).toContain("reservation_locks_unavailable");
        expect(snapshot.inventory).toEqual({
            usableSats: 0n,
            reservedSats: 0n,
            usableVtxos: 0,
            reservedVtxos: 0,
        });
    });

    it.each([
        { isSpent: true },
        { isSwept: true },
        { isUnrolled: true },
        { spentBy: "tx" },
        { settledBy: "tx" },
    ])("does not count unspendable coins %s toward reserve", async (coin) => {
        const s = setup();
        s.setCoin(coin);
        await expect(s.runtime.assertAdmission()).rejects.toMatchObject({ status: 503 });
        expect(s.runtime.safety().blockers).toContain("operator_reserve_low");
    });
    it("does not count a coin the SDK is about to renew as usable inventory", async () => {
        const s = setup();
        s.setExpiryTime(new Date((Math.floor(Date.now() / 1000) + 2 * 86_400) * 1000));
        const state = await s.runtime.refresh();
        expect(state.inventory).toMatchObject({ usableSats: 0n, usableVtxos: 0 });
        expect(state.blockers).not.toContain("vtxo_expiry_headroom");
    });
    it("blocks on a coin born short only inside the critical window", async () => {
        const s = setup();
        const T = 1789132000;
        // A joint output inherits the sender coin's expiry, so it never had the headroom.
        const born = (life: number, isPreconfirmed = true) => ({
            isPreconfirmed,
            createdAt: new Date(T * 1000),
            expiresAtHeight: undefined,
            expiresAt: new Date((T + life) * 1000),
        });
        const healthy = { vout: 9, value: 20000, ...born(400_000, false) };
        const headroom = async (coin: Record<string, unknown>) => {
            s.setCoins([healthy, { vout: 1, value: 500, ...coin }]);
            return (await s.runtime.refresh()).blockers.includes("vtxo_expiry_headroom");
        };

        const aged = (ago: number, life: number) => ({
            isPreconfirmed: true,
            createdAt: new Date((T - ago) * 1000),
            expiresAtHeight: undefined,
            expiresAt: new Date((T - ago + life) * 1000),
        });

        expect(await headroom(born(21_600))).toBe(false);
        expect(await headroom(born(7_200))).toBe(true);
        // Half its life gone with no renewal: the SDK is late, whatever its birth.
        expect(await headroom(aged(5_000, 40_000))).toBe(false);
        expect(await headroom(aged(25_000, 40_000))).toBe(true);
        // Long-lived and merely late: the renewal fell behind, which still alarms.
        expect(
            await headroom({
                isPreconfirmed: false,
                createdAt: new Date((T - 172_800) * 1000),
                expiresAtHeight: undefined,
                expiresAt: new Date((T + 21_600) * 1000),
            }),
        ).toBe(true);
    });
    it.each([
        ["missing", {}],
        ["at the epoch", { createdAt: new Date(0) }],
        ["unreadable", { createdAt: new Date(NaN) }],
    ])("never spares a coin whose birth is %s", async (_, birth) => {
        const s = setup();
        const T = 1789132000;
        s.setCoins([
            {
                vout: 1,
                value: 500,
                isPreconfirmed: true,
                expiresAtHeight: undefined,
                expiresAt: new Date((T + 21_600) * 1000),
                ...birth,
            },
        ]);
        expect((await s.runtime.refresh()).blockers).toContain("vtxo_expiry_headroom");
    });
    it("closes admission, not recovery, unless batch coins outlive the renewal threshold by 12 h", async () => {
        const s = setup();
        const flagged = async () =>
            (await s.runtime.refresh()).blockers.includes(
                "renewal_threshold_exceeds_vtxo_lifetime",
            );

        s.setCoin(livingFor(259_200 + 43_200));
        expect(await flagged()).toBe(false);
        // Received offchain, a coin keeps its batch's expiry: its own span is not the lifetime.
        s.setCoin(livingFor(3_600, true));
        expect(await flagged()).toBe(false);
        s.setCoin(livingFor(259_200 + 43_199));
        expect(await flagged()).toBe(true);
        await expect(s.runtime.assertRecovery()).resolves.toBeDefined();
        await expect(s.runtime.assertAdmission()).rejects.toMatchObject({ status: 503 });

        s.setCoin({});
        s.setInfo(arkInfo({ vtxoTreeExpiry: 259_200n + 43_199n }));
        expect(await flagged()).toBe(true);
        s.setInfo(arkInfo({ vtxoTreeExpiry: 180n }));
        expect(await flagged()).toBe(false);
    });
    it("uses MTP and seconds budgets for timestamp expiry and rejects unknown MTP", async () => {
        const s = setup();
        s.setExpiryTime(new Date((1789132000 + 86401) * 1000));
        expect((await s.runtime.refresh()).blockers).toEqual([]);
        expect(s.runtime.safety().chainTime).toBe(1789132000n);
        s.setTime(1789132002);
        expect((await s.runtime.refresh()).blockers).toContain("vtxo_expiry_headroom");
        s.setTime(NaN);
        expect((await s.runtime.refresh()).chainTime).toBeNull();
        expect(s.runtime.safety().blockers).toContain("chain_tip_unavailable");
    });
    it("runs the SDK's background settlement at the configured threshold, without signer migration", async () => {
        const s = setup();
        await s.runtime.refresh();
        expect(s.walletConfig.settlementConfig).toEqual({
            vtxoThreshold: 259_200,
            deprecatedSignerMigration: false,
        });
    });
    it("starts closed, opens only after fresh provider/wallet/tip checks, and preserves DB ownership", async () => {
        const s = setup({ reconcileIntervalMs: 1234 });
        const { runtime, db } = s;
        expect(runtime.safety().blockers).toContain("runtime_unchecked");
        expect((await runtime.refresh()).blockers).toEqual([]);
        expect(s.walletConfig.watcherConfig).toEqual({ failsafePollIntervalMs: 1234 });
        await expect(runtime.assertAdmission()).resolves.toBeUndefined();
        await runtime.dispose();
        expect(db.open).toBe(true);
        expect(runtime.safety().blockers).toContain("runtime_stopped");
    });

    it.each([undefined, 0, 200, NaN, 1.5])(
        "blocks unknown or insufficient expiry %s",
        async (expiry) => {
            const { runtime, setExpiry } = setup();
            setExpiry(expiry);
            await expect(runtime.assertAdmission()).rejects.toMatchObject({ status: 503 });
            expect(runtime.safety().blockers.length).toBeGreaterThan(0);
        },
    );

    it("does not mistake a cached wallet result for successful synchronization", async () => {
        const { runtime, setOnline } = setup();
        await runtime.refresh();
        setOnline(false);
        await expect(runtime.assertAdmission()).rejects.toMatchObject({ code: "runtime_unsafe" });
        expect(runtime.safety().walletSynced).toBe(false);
    });

    it("invalidates readiness while a refresh is pending and when its snapshot expires", async () => {
        const s = setup();
        await s.runtime.refresh();
        s.setNow(32000);
        expect(s.runtime.safety().blockers).toContain("runtime_stale");
        s.pause();
        const refresh = s.runtime.refresh();
        expect(s.runtime.safety().blockers).toContain("runtime_checking");
        s.release();
        await refresh;
        expect(s.runtime.safety().blockers).toEqual([]);
    });

    it("keeps publishing a healthy snapshot while the next check is in flight", async () => {
        const s = setup();
        await s.runtime.refresh();
        const healthy = s.runtime.safety();
        expect(healthy.blockers).toEqual([]);
        s.pause();
        const refresh = s.runtime.refresh();
        expect(s.runtime.pendingCheck()).toBeDefined();
        expect(s.runtime.safety()).toEqual(healthy);
        s.release();
        await refresh;
        expect(s.runtime.safety().blockers).toEqual([]);
    });

    it("keeps readiness closed through a check that follows a failed one", async () => {
        const s = setup();
        s.setOnline(false);
        await s.runtime.refresh();
        expect(s.runtime.safety().blockers).toContain("wallet_unsynced");
        s.pause();
        const refresh = s.runtime.refresh();
        expect(s.runtime.safety().blockers).toEqual(["runtime_checking"]);
        expect(s.runtime.safety().chainHeight).toBeNull();
        s.release();
        await refresh;
        expect(s.runtime.safety().blockers).toContain("wallet_unsynced");
    });

    it("closes readiness when a check started from a healthy snapshot ends unhealthy", async () => {
        const s = setup();
        await s.runtime.refresh();
        s.pause();
        const refresh = s.runtime.refresh();
        s.setOnline(false);
        s.release();
        expect((await refresh).blockers).toContain("wallet_unsynced");
        expect(s.runtime.safety().blockers).toContain("wallet_unsynced");
    });

    it("rejects signer rotation and reopens with a new wallet only after revalidation", async () => {
        const s = setup();
        await s.runtime.refresh();
        s.setInfo(arkInfo({ signerPubkey: bytesToHex(strangerKey) }));
        await expect(s.runtime.assertAdmission()).rejects.toThrow();
        s.setInfo(arkInfo());
        await s.runtime.refresh();
        expect(s.counts()).toEqual({ created: 2, disposed: 1 });
    });

    it("rejects an invalid chain tip without falling back to a previous height", async () => {
        const s = setup();
        await s.runtime.refresh();
        s.setHeight(NaN);
        const snapshot = await s.runtime.refresh();
        expect(snapshot.chainHeight).toBeNull();
        expect(snapshot.blockers).toContain("chain_tip_unavailable");
    });
});

describe("the SDK's background settlement", () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

    it.each(["held outpoints", "persisted registration"] as const)(
        "refuses background registration revoked while awaiting %s",
        async (boundary) => {
            let entered!: () => void;
            let release!: () => void;
            const paused = new Promise<void>((resolve) => (entered = resolve));
            const gate = new Promise<void>((resolve) => (release = resolve));
            let armed = false;
            const s = setup({
                heldReader: async () => {
                    if (armed && boundary === "held outpoints") {
                        entered();
                        await gate;
                    }
                    return [];
                },
            });
            const register = vi
                .spyOn(s.runtime.providers.arkProvider, "registerIntent")
                .mockResolvedValue("intent");
            await s.runtime.refresh();
            if (boundary === "persisted registration") {
                const repository = s.runtime.storage.intentRepository;
                const read = repository.getBatchRegistrationsPage.bind(repository);
                vi.spyOn(repository, "getBatchRegistrationsPage").mockImplementation(
                    async (filter, page) => {
                        if (filter?.proofTxIds?.length) {
                            entered();
                            await gate;
                        }
                        return read(filter, page);
                    },
                );
            }
            s.setBackgroundWork(() => s.runtime.wallet!.settle({ inputs: [], outputs: [] }));
            armed = true;
            s.startBackground();
            const background = s.backgroundPoll;
            void background.catch(() => {});
            try {
                await paused;
                s.runtime.stop();
                release();
                await expect(background).rejects.toThrow("background_settlement_not_authorized");
                expect(register).not.toHaveBeenCalled();
            } finally {
                release();
                await s.runtime.dispose();
            }
        },
    );

    it("is the only intent source besides the proceeds worker", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await s.runtime.refresh();

        await expect(
            s.walletConfig.arkProvider!.registerIntent(
                proofOf([{ txid: "aa".repeat(32), vout: 0 }]),
            ),
        ).rejects.toThrow("proceeds_submission_not_authorized");
        await expect(s.runtime.wallet!.settle({ inputs: [], outputs: [] })).rejects.toThrow(
            "proceeds_submission_not_authorized",
        );
        expect(register).not.toHaveBeenCalled();

        s.startBackground();
        await expect(s.backgroundPoll).resolves.toBe("intent");
        await expect(s.renew()).resolves.toBe("intent");
        expect(register).toHaveBeenCalledTimes(2);
    });

    it("never runs alongside the proceeds worker's settlement, in either order", async () => {
        const s = setup();
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockResolvedValue("intent");
        await s.runtime.refresh();
        let finishProceeds!: () => void;
        const proceeds = s.runtime.withSettlement(
            async () => {
                s.events.push("proceeds");
                await new Promise<void>((resolve) => (finishProceeds = resolve));
                s.events.push("proceeds:end");
            },
            async () => () => {},
        );
        await vi.waitFor(() => expect(s.events).toEqual(["proceeds"]));
        const renewal = s.renew();
        await tick();
        expect(s.events).toEqual(["proceeds"]);
        finishProceeds();
        await Promise.all([proceeds, renewal]);
        expect(s.events).toEqual(["proceeds", "proceeds:end", "settle:aa", "settle:end"]);

        s.events.length = 0;
        const finishBackground = s.holdSettle();
        const background = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa"]));
        const next = s.runtime.withSettlement(
            async () => void s.events.push("proceeds"),
            async () => () => {},
        );
        await tick();
        expect(s.events).toEqual(["settle:aa"]);
        finishBackground();
        await Promise.all([background, next]);
        expect(s.events).toEqual(["settle:aa", "settle:end", "proceeds"]);
    });

    it("leaves the proceeds worker's own guard on its intents, and only on them", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await s.runtime.refresh();
        const refusing = vi.fn(async () => {
            throw new Error("proceeds_fee_authorization_changed");
        });
        await expect(
            s.runtime.withSettlement(
                (wallet) => wallet.settle({ inputs: [], outputs: [] }),
                refusing,
            ),
        ).rejects.toThrow("proceeds_fee_authorization_changed");
        expect(register).not.toHaveBeenCalled();
        s.events.length = 0;

        const guard = vi.fn(async () => () => {});
        let renewal: Promise<string> | undefined;
        await s.runtime.withSettlement(async (wallet) => {
            renewal = s.renew();
            return wallet.settle({
                inputs: [{ txid: "cc".repeat(32), vout: 1 }] as never,
                outputs: [],
            });
        }, guard);
        await renewal;
        expect(guard).toHaveBeenCalledTimes(1);
        expect(register).toHaveBeenCalledTimes(2);
        expect(s.events).toEqual(["settle:cc", "settle:end", "settle:aa", "settle:end"]);
    });

    it("never lets a hung settle stop recovery when the provider changes, nor register after", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await s.runtime.refresh();
        const retired = s.walletConfig;
        s.holdSettle();
        const hung = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa"]));

        s.setInfo(arkInfo({ digest: "changed" }));
        await expect(s.runtime.assertRecovery()).resolves.toBeDefined();
        await expect(hung).rejects.toThrow("background_settlement_not_authorized");
        await expect(
            s.runtime.withSettlement(
                async () => retired.arkProvider!.registerIntent(proofOf([])),
                async () => () => {},
            ),
        ).rejects.toThrow("proceeds_submission_not_authorized");
        expect(register).toHaveBeenCalledTimes(1);
    });

    it("disposes a retired wallet again once its cut-loose settle ends", async () => {
        const s = setup();
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockResolvedValue("intent");
        await s.runtime.refresh();
        const finish = s.holdSettle();
        const hung = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa"]));

        s.setInfo(arkInfo({ digest: "changed" }));
        await s.runtime.refresh();
        await expect(hung).rejects.toThrow("background_settlement_not_authorized");
        expect(s.counts().disposed).toBe(1);
        finish();
        await vi.waitFor(() => expect(s.counts().disposed).toBe(2));
    });

    it("never starts a retired wallet's queued settle, nor lets its background register", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await s.runtime.refresh();
        const retired = s.walletConfig;
        s.setBackgroundWork(() => retired.arkProvider!.registerIntent(proofOf([])));
        s.holdSettle();
        const first = s.renew();
        const queued = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa"]));

        s.setInfo(arkInfo({ digest: "changed" }));
        await s.runtime.refresh();
        await expect(first).rejects.toThrow("background_settlement_not_authorized");
        await expect(queued).rejects.toThrow("background_settlement_not_authorized");
        expect(s.events).toEqual(["settle:aa"]);

        // The new wallet's turn is under way, so only the token tells the old wallet apart.
        const active = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa", "settle:aa"]));
        s.startBackground();
        await expect(s.backgroundPoll).rejects.toThrow("background_settlement_not_authorized");
        expect(register).toHaveBeenCalledTimes(2);
        void active.catch(() => {});
    });

    it("lets an in-flight background batch finish when the runtime is disposed", async () => {
        const s = setup();
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockResolvedValue("intent");
        await s.runtime.refresh();
        const finish = s.holdSettle();
        const renewal = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa"]));

        const disposed = s.runtime.dispose();
        await new Promise((resolve) => setTimeout(resolve, 10));
        finish();
        await expect(renewal).resolves.toBe("intent");
        await disposed;
    });

    it("never lets a hung background batch hold shutdown past one reconcile interval", async () => {
        const s = setup({ reconcileIntervalMs: 50 });
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockResolvedValue("intent");
        await s.runtime.refresh();
        s.holdSettle();
        const hung = s.renew();
        await vi.waitFor(() => expect(s.events).toEqual(["settle:aa"]));
        const queued = s.runtime.withSettlement(
            async () => "collected",
            async () => () => {},
        );
        await new Promise((resolve) => setTimeout(resolve, 10));

        s.runtime.stop();
        const later = new Promise((resolve) => setTimeout(() => resolve("still queued"), 1_000));
        await expect(Promise.race([queued, later])).rejects.toThrow("proceeds_wallet_unavailable");
        await expect(hung).rejects.toThrow("background_settlement_not_authorized");
        await expect(s.runtime.dispose()).resolves.toBeUndefined();
    });

    it("stops renewal on an advertised short lifetime alone", async () => {
        const s = setup();
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockResolvedValue("intent");
        s.setInfo(arkInfo({ vtxoTreeExpiry: 259_200n + 43_199n }));
        await s.runtime.refresh();

        s.startBackground();
        await s.backgroundPoll;
        expect(s.events).toEqual(["settle:bd", "settle:end"]);
    });

    it("does no background work when it cannot tell which coins the Taxi holds", async () => {
        const s = setup({ withoutHeld: true });
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        await s.runtime.refresh();

        s.startBackground();
        await expect(s.backgroundPoll).rejects.toThrow();
        expect(register).not.toHaveBeenCalled();
    });

    it("stops renewing coins that cannot outlive the threshold, and keeps boarding", async () => {
        const s = setup();
        vi.spyOn(s.runtime.providers.arkProvider, "registerIntent").mockResolvedValue("intent");
        s.setCoin(livingFor(259_200));
        await s.runtime.refresh();

        s.startBackground();
        await s.backgroundPoll;
        expect(s.events).toEqual(["settle:bd", "settle:end"]);
    });

    it("never selects or registers a coin the Taxi holds, nor a subdust one", async () => {
        const s = setup();
        const register = vi
            .spyOn(s.runtime.providers.arkProvider, "registerIntent")
            .mockResolvedValue("intent");
        s.setCoins([{}, { txid: "cc".repeat(32), value: 1 }, { txid: "dd".repeat(32) }]);
        s.setHeld([{ txid: "dd".repeat(32), vout: 0 }]);
        await s.runtime.refresh();

        expect(await s.runtime.wallet!.getSpendableVtxos()).toHaveLength(3);
        await s.renew();
        expect(s.events).toEqual(["settle:aa", "settle:end"]);

        s.setHeld([{ txid: "bd".repeat(32), vout: 0 }]);
        s.startBackground();
        await expect(s.backgroundPoll).rejects.toThrow("background_settlement_spends_held_coin");
        expect(register).toHaveBeenCalledTimes(1);
    });
});

describe("SDK intents left waiting", () => {
    const coin = (id: string) => ({ txid: id.repeat(32), vout: 0 });
    const intent = (id: string, over: Partial<BatchRegistration> = {}): BatchRegistration => ({
        proofTxId: id.repeat(32),
        state: "waiting_for_batch",
        createdAt: 500,
        updatedAt: 500,
        registerProof: "register",
        registerProofMessage: "{}",
        deleteProof: `delete-${id}`,
        deleteProofMessage: JSON.stringify({ type: "delete", expire_at: 0 }),
        partialForfeits: [],
        proofInputs: [coin(id)],
        ...over,
    });

    const states = async (s: ReturnType<typeof setup>) =>
        Object.fromEntries(
            (await collectBatchRegistrations(s.runtime.storage.intentRepository)).map((i) => [
                i.proofTxId.slice(0, 2),
                i.state,
            ]),
        );
    // The indexer knows VTXOs only: a boarding input is an on-chain outpoint it never returns.
    const indexer = (s: ReturnType<typeof setup>, spent: string[], boarding: string[] = []) =>
        vi
            .spyOn(s.runtime.providers.indexerProvider, "getVtxos")
            .mockImplementation(async (options) => ({
                vtxos: options!
                    .outpoints!.filter((o) => !boarding.includes(o.txid.slice(0, 2)))
                    .map((o) => ({ ...o, isSpent: spent.includes(o.txid.slice(0, 2)) }) as never),
            }));

    it("keeps earlier registrations locked when deletion fails and retries until acknowledged", async () => {
        const s = setup();
        for (const record of [
            intent("a1"),
            intent("a2"),
            intent("a3", { state: "batch_in_progress" }),
            intent("a4"),
            intent("a5", { createdAt: 1000 }),
            intent("a6"),
        ])
            await s.runtime.storage.intentRepository.saveBatchRegistration(record);
        s.setHeld([coin("a2")]);
        const remove = vi
            .spyOn(s.runtime.providers.arkProvider, "deleteIntent")
            .mockRejectedValue(new Error("arkd unreachable"));
        indexer(s, ["a4"], ["a6"]);
        s.setNow(Date.now() + 600_000);

        await s.runtime.refresh();
        expect(remove).toHaveBeenCalledTimes(3);
        expect(remove).toHaveBeenCalledWith({
            proof: "delete-a1",
            message: { type: "delete", expire_at: 0 },
        });
        expect(await states(s)).toEqual({
            a1: "waiting_for_batch",
            a2: "waiting_for_batch",
            a3: "batch_in_progress",
            a4: "batch_succeeded",
            a5: "waiting_for_batch",
            a6: "waiting_for_batch",
        });
        expect(await s.runtime.storage.intentRepository.getLockedVtxoOutpoints()).toContainEqual(
            coin("a1"),
        );
        remove.mockResolvedValue();
        await s.runtime.refresh();
        expect(await states(s)).toMatchObject({
            a1: "cancelled",
            a3: "cancelled",
            a6: "cancelled",
        });
    });

    it("reconciles later-page intents while retaining held and settled inputs and stale admission blockers", async () => {
        const s = setup();
        const repository = s.runtime.storage.intentRepository;
        const now = Date.now();
        for (let n = 0; n < 500; n++)
            await repository.saveBatchRegistration(
                intent("00", {
                    proofTxId: n.toString(16).padStart(64, "0"),
                    createdAt: now + 4_000_000,
                }),
            );
        for (const record of [intent("a1"), intent("a2"), intent("a3"), intent("a4")])
            await repository.saveBatchRegistration(record);
        s.setHeld([coin("a2")]);
        indexer(s, ["a3"], ["a4"]);
        const remove = vi
            .spyOn(s.runtime.providers.arkProvider, "deleteIntent")
            .mockResolvedValue();
        const pages = vi.spyOn(repository, "getBatchRegistrationsPage");
        s.setNow(now + 3_600_501);
        const safety = await s.runtime.refresh();
        expect(remove.mock.calls.map(([request]) => request.proof)).toEqual([
            "delete-a1",
            "delete-a4",
        ]);
        expect(safety.blockers).toContain("operator_intent_stale");
        expect(pages.mock.calls.filter(([, page]) => page.after !== undefined)).toHaveLength(2);
        expect(
            await collectBatchRegistrations(repository, {
                proofTxIds: ["a1", "a2", "a3", "a4"].map((id) => id.repeat(32)),
            }),
        ).toMatchObject([
            { state: "cancelled" },
            { state: "waiting_for_batch" },
            { state: "batch_succeeded" },
            { state: "cancelled" },
        ]);
        await expect(s.runtime.assertRecovery()).resolves.toBeDefined();
    });

    it.each([
        [
            new ArkError(23, "no matching intents found for intent proof", "INVALID_INTENT_PROOF"),
            "cancelled",
        ],
        [new ArkError(23, "proof signature invalid", "INVALID_INTENT_PROOF"), "waiting_for_batch"],
        [new Error("no matching intents found"), "waiting_for_batch"],
    ])(
        "requires explicit operator absence evidence before releasing a retried deletion (%s)",
        async (error, state) => {
            const s = setup();
            await s.runtime.storage.intentRepository.saveBatchRegistration(intent("d2"));
            vi.spyOn(s.runtime.providers.arkProvider, "deleteIntent").mockRejectedValue(error);
            indexer(s, []);
            s.setNow(Date.now() + 600_000);
            await s.runtime.refresh();
            expect(await states(s)).toEqual({ d2: state });
        },
    );

    it.each(["lookup", "deletion"])(
        "retains a registration whose input gains a live owner during %s",
        async (phase) => {
            const s = setup();
            await s.runtime.storage.intentRepository.saveBatchRegistration(intent("d3"));
            vi.spyOn(s.runtime.providers.indexerProvider, "getVtxos").mockImplementation(
                async () => {
                    if (phase === "lookup") s.setHeld([coin("d3")]);
                    return { vtxos: [] };
                },
            );
            const remove = vi
                .spyOn(s.runtime.providers.arkProvider, "deleteIntent")
                .mockImplementation(async () => {
                    if (phase === "deletion") s.setHeld([coin("d3")]);
                });
            s.setNow(Date.now() + 600_000);
            await s.runtime.refresh();
            expect(remove).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
            expect(await states(s)).toEqual({ d3: "waiting_for_batch" });
            expect(
                await s.runtime.storage.intentRepository.getLockedVtxoOutpoints(),
            ).toContainEqual(coin("d3"));
        },
    );

    it("leaves an earlier process's intent alone until it has been quiet for a few sessions", async () => {
        const s = setup();
        await s.runtime.storage.intentRepository.saveBatchRegistration(intent("d1"));
        const remove = vi
            .spyOn(s.runtime.providers.arkProvider, "deleteIntent")
            .mockResolvedValue();
        indexer(s, []);
        s.setNow(Date.now());

        await s.runtime.refresh();
        expect(remove).not.toHaveBeenCalled();
        s.setNow(Date.now() + 60_000);
        await s.runtime.refresh();
        expect(await states(s)).toEqual({ d1: "cancelled" });
    });

    it("stops reporting an earlier process's intents once startup has dealt with them", async () => {
        const s = setup();
        await s.runtime.storage.intentRepository.saveBatchRegistration(
            intent("e1", { state: "batch_in_progress" }),
        );
        vi.spyOn(s.runtime.providers.arkProvider, "deleteIntent").mockResolvedValue();
        indexer(s, ["e1"]);
        s.setNow(Date.now() + 2 * 3_600_000);

        const { blockers } = await s.runtime.refresh();
        expect(await states(s)).toEqual({ e1: "batch_succeeded" });
        expect(blockers).not.toContain("operator_intent_stale");
    });

    it("keeps recovery open when the intent records cannot be read", async () => {
        const s = setup();
        vi.spyOn(s.runtime.storage.intentRepository, "getBatchRegistrationsPage").mockRejectedValue(
            new Error("database is locked"),
        );
        await expect(s.runtime.assertRecovery()).resolves.toBeDefined();
    });

    it("reports an intent still waiting after an hour, without stopping recovery", async () => {
        const s = setup();
        await s.runtime.storage.intentRepository.saveBatchRegistration(
            intent("b1", { createdAt: 1000 }),
        );
        const stale = async () =>
            (await s.runtime.refresh()).blockers.includes("operator_intent_stale");

        s.setNow(1000 + 3_600_000);
        expect(await stale()).toBe(false);
        s.setNow(1000 + 3_600_001);
        expect(await stale()).toBe(true);
        await expect(s.runtime.assertRecovery()).resolves.toBeDefined();
    });
});
