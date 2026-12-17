import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";

class LiveSequencer extends BaseSequencer {
    async sort(files: Parameters<BaseSequencer["sort"]>[0]) {
        const order = [
            "provider-contract",
            "claim",
            "sponsored",
            // After the scenarios that pin fixture inventory, before the ones
            // that jump chain time past every wallet's expiry headroom.
            "joint-fill",
            "receiver-paid",
            "receiver-paid-fill",
            "direct-fill",
            "exposure",
            "verify-quote",
            // Its own operator key and ledger, but it settles a batch, so it
            // stays ahead of the scenarios that move chain time.
            "renewal",
            "refund-recovery",
            "resilience",
            "suite-integrity",
        ];
        return [...files].sort(
            (a, b) =>
                order.findIndex((name) => a.moduleId.endsWith(`/${name}.e2e.test.ts`)) -
                order.findIndex((name) => b.moduleId.endsWith(`/${name}.e2e.test.ts`)),
        );
    }
}

const src = (name: string) =>
    fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));
const clientEntry = process.env.TAXI_E2E_CLIENT_ENTRY || src("client");
const consumerRequire = createRequire(process.env.TAXI_E2E_CONSUMER_PACKAGE || import.meta.url);
const clientWalletEntry = process.env.TAXI_E2E_CLIENT_ENTRY
    ? consumerRequire.resolve("@arkade-taxi/client/wallet")
    : fileURLToPath(new URL("./packages/client/src/wallet/index.ts", import.meta.url));
const swapEntry = consumerRequire.resolve("@arkade-os/swap");
const swapProtocolEntry = consumerRequire.resolve("@arkade-os/swap/protocol");

export default defineConfig({
    test: {
        include: ["e2e/**/*.e2e.test.ts"],
        // An empty run is the failure mode this suite exists to prevent: a job
        // that goes green having collected nothing. Never flip this to true.
        passWithNoTests: false,
        // A regtest round trip waits on arkd registering outputs, not on CPU.
        testTimeout: 300_000,
        hookTimeout: 300_000,
        teardownTimeout: 60_000,
        // One shared regtest chain and one operator ledger; files are not
        // independent of each other.
        fileParallelism: false,
        sequence: { sequencer: LiveSequencer },
        reporters: ["verbose"],
    },
    resolve: {
        // Pure checks use workspace source. The stack harness overrides only
        // the public client entry with its temporary consumer installation.
        alias: {
            "@arkade-taxi/covenant": src("covenant"),
            "@arkade-taxi/core": src("core"),
            "@arkade-taxi/protocol": src("protocol"),
            "@arkade-taxi/db/testing": fileURLToPath(
                new URL("./packages/db/src/testing.ts", import.meta.url),
            ),
            "@arkade-taxi/db": src("db"),
            // Before the package alias, which would otherwise take the subpath as a file under it.
            "@arkade-taxi/client/wallet": clientWalletEntry,
            "@arkade-taxi/client": clientEntry,
            "@arkade-os/swap/protocol": swapProtocolEntry,
            "@arkade-os/swap": swapEntry,
        },
    },
});
