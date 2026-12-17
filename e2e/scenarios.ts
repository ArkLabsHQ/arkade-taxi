import { it } from "vitest";
import { runWithCleanup } from "../scripts/lib/scenario-cleanup.mjs";
import { captureScenarioProceeds } from "../scripts/lib/proceeds-diagnostics.mjs";

export const SCENARIOS = [
    {
        id: "provider-contract",
        title: "live provider identities and persistent operator wallet contract",
    },
    {
        id: "onchain-boarding-topup",
        title: "the SDK boards a mined on-chain deposit by itself into usable inventory",
    },
    {
        id: "329-sat-bitcoin-recycle",
        title: "Alice sends Bob 329 sats with Taxi's whole-dust loan",
    },
    {
        id: "exact-sat-bitcoin-recycle",
        title: "Alice sends Bob exactly 100 sats with Taxi's whole-dust loan",
    },
    {
        id: "unfinalized-recycle-stays-locked",
        title: "a recycle arkd accepted but nobody finalized leaves the transfer locked and readiness open",
    },
    {
        id: "receiver-sse-recycle",
        title: "Alice sends Bob 200 USDT; Bob has sats and repays Taxi",
    },
    {
        id: "receiver-sse-asset-fare-purchase",
        title: "Alice sends Bob 200 USDT; Bob has no sats and Taxi takes a 1 USDT fare",
    },
    {
        id: "sponsored-direct-send",
        title: "sponsored direct send pays 200 USDT with a 1 USDT fare and no claim",
    },
    { id: "sender-refund-before-locktime", title: "sender-signed refund before locktime" },
    {
        id: "premature-recovery-rejected",
        title: "recovery rejected specifically by CLTV before locktime",
    },
    {
        id: "sweeper-recovery-after-locktime",
        title: "production sweeper recovers after locktime and before expiry",
    },
    {
        id: "dropped-recovery-submit-response",
        title: "a lost reclaim reply settles by observation, with one accepted submit and no finalize",
    },
    {
        id: "sender-collects-held-sats",
        title: "a reclaim leaves the sender's 329 sats with the Taxi, and the sender collects them beside a coin of its own",
    },
    {
        id: "exposure-cap-rejects-quote",
        title: "production HTTP exposure cap rejects another quote",
    },
    {
        id: "verify-quote-rejects-tampered-params",
        title: "packed client rejects tampered production quotes",
    },
    {
        id: "restart-quoted-reservation",
        title: "restart after quote preserves the exact reservation",
    },
    {
        id: "restart-submitted-reconciliation",
        title: "restart after submit catches up to the observed covenant",
    },
    {
        id: "dropped-submit-response",
        title: "lost submit response cannot double-spend operator funding",
    },
    {
        id: "restart-locked-recovery",
        title: "restart with a locked covenant recovers before expiry",
    },
    {
        id: "stale-provider-identity",
        title: "stale provider identity closes readiness and admission",
    },
    {
        id: "near-expiry-auto-pause",
        title: "warning and critical deadlines pause quotes and still recover",
    },
    {
        id: "duplicate-lockup-idempotent",
        title: "duplicate lockup POST preserves one spend and one advance",
    },
    {
        id: "joint-fill-two-owner",
        title: "two owners fill one offer and only the provider signs the covenant",
    },
    {
        id: "receiver-paid-sats-fare-claim",
        title: "receiver-paid joint fill through Taxi, claimed with a sats fare",
    },
    {
        id: "receiver-paid-asset-fare-claim",
        title: "receiver-paid joint fill through Taxi, claimed with a same-asset fare",
    },
    {
        id: "receiver-paid-mode1-reclaim",
        title: "unclaimed receiver-paid covenant reclaimed at its locktime without a fare",
    },
    {
        id: "receiver-paid-fill-claim",
        title: "a caller-built graph fills a receive quote through POST /v1/fills and is claimed",
    },
    {
        id: "receiver-paid-direct-fill-claim",
        title: "ordinary native multisig inputs fill a receive quote through arkd alone",
    },
    {
        id: "fill-pending-accepted-quarantine",
        title: "a lost accepted arkd reply quarantines its funding until original finalization is proven",
    },
    {
        id: "fill-undersigned-foreign-input",
        title: "an under-signed foreign input fails the whole fill and moves no Taxi coin",
    },
    {
        id: "v2-covenant-batch-renewal",
        title: "a funded v2 covenant is renewed into a new batch and the Taxi follows it",
        timeout: 600_000,
    },
    {
        id: "covenant-unilateral-exit-with-arkd-down",
        title: "sender and Taxi exit an unrolled covenant on-chain with arkd and its signer down",
        timeout: 600_000,
    },
    {
        id: "covenant-keeper-renewal-claim",
        title: "the Taxi's keeper renews a short-lived covenant once, and its receiver claims the renewed coin",
        timeout: 1_800_000,
    },
    {
        id: "covenant-executor-renewal-claim",
        title: "a live Executor renews an asset covenant with no emulator, and its receiver claims the renewed coin",
        timeout: 900_000,
    },
] as const;

export const EXPECTED_TOTAL = 34;

export function liveScenario(id: string, fn: () => void | Promise<void>): void {
    const scenario = SCENARIOS.find((item) => item.id === id);
    if (!scenario) throw new Error(`e2e: unknown scenario ${id}`);
    it(
        `[${id}] ${scenario.title}`,
        async () => {
            if (process.env.ARKADE_E2E !== "1" || !process.env.TAXI_E2E_CLIENT_ENTRY)
                throw new Error(
                    "e2e: run pnpm e2e:stack to provide the isolated production image and packed client",
                );
            await runWithCleanup(async () => {
                try {
                    await fn();
                } catch (error) {
                    await captureScenarioProceeds(`scenario-failed:${id}`);
                    throw error;
                }
            });
        },
        "timeout" in scenario ? scenario.timeout : undefined,
    );
}
