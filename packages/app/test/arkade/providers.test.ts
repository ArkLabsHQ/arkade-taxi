import { describe, expect, it } from "vitest";
import { bytesToHex } from "@arkade-taxi/protocol";
import { config, strangerKey } from "../fixtures";
import { verifyProviders, withinVtxoMaxAmount } from "../../src/arkade/providers";
import { arkInfo } from "./fixtures";
const providers = (info = arkInfo()) => ({
    arkProvider: { getInfo: async () => info },
});

describe("withinVtxoMaxAmount", () => {
    it("treats -1 as no ceiling and holds a finite ceiling inclusively", () => {
        for (const amount of [0n, 330n, 2n ** 62n])
            expect(withinVtxoMaxAmount(amount, -1n)).toBe(true);
        expect(withinVtxoMaxAmount(1000n, 1000n)).toBe(true);
        expect(withinVtxoMaxAmount(1001n, 1000n)).toBe(false);
        expect(withinVtxoMaxAmount(1n, 0n)).toBe(false);
    });
});

describe("provider verification", () => {
    it("normalizes compressed identities and decodes a public server unroll script", async () => {
        const result = await verifyProviders(config({ addressHrp: "tark" }), providers());
        expect(result.blockers).toEqual([]);
        expect(result.providerIdentityOk).toBe(true);
        expect(result.serverUnrollScript?.params.timelock).toEqual({ type: "blocks", value: 5n });
    });

    it.each([
        [{ signerPubkey: "11".repeat(32) }, "server_identity_mismatch"],
        [{ network: "bitcoin" }, "network_mismatch"],
        [{ network: "unknown" }, "network_unknown"],
        [{ checkpointTapscript: "" }, "server_unroll_invalid"],
        [{ forfeitPubkey: "02" + bytesToHex(strangerKey) }, "server_unroll_invalid"],
    ] as const)("fails closed for incompatible info %j", async (over, blocker) => {
        const result = await verifyProviders(
            config({ addressHrp: "tark" }),
            providers(arkInfo(over)),
        );
        expect(result.blockers).toContain(blocker);
    });

    it.each([0n, 86_400n])("blocks an exit delay the Taxi cannot use (%s)", async (delay) => {
        const result = await verifyProviders(
            config({ addressHrp: "tark" }),
            providers(arkInfo({ unilateralExitDelay: delay })),
        );
        expect(result.blockers).toContain("provider_exit_delay_invalid");
    });

    it("does not expose provider errors", async () => {
        const deps = providers();
        deps.arkProvider.getInfo = async () => {
            throw new Error("secret payload");
        };
        const result = await verifyProviders(config({ addressHrp: "tark" }), deps);
        expect(result.providerIdentityOk).toBe(false);
        expect(result.blockers).toEqual(["server_unavailable"]);
        expect(JSON.stringify(result.blockers)).not.toContain("secret payload");
    });

    it.each(["v0.9.26", "0.9.25", "v0.8.99"])(
        "blocks an arkd whose signer runs no Arkade Script (%s)",
        async (version) => {
            const result = await verifyProviders(
                config({ addressHrp: "tark" }),
                providers(arkInfo({ version })),
            );
            expect(result.providerIdentityOk).toBe(false);
            expect(result.blockers).toContain("server_version_unsupported");
        },
    );

    it.each(["v0.9.27", "0.9.27", " v0.9.27 ", "v0.9.27-rc.1", "v0.10.0", "v1.0.0", "", "dev"])(
        "accepts arkd %j: 0.9.27 or later, with or without a v, or a version it cannot read",
        async (version) => {
            const result = await verifyProviders(
                config({ addressHrp: "tark" }),
                providers(arkInfo({ version })),
            );
            expect(result.blockers).toEqual([]);
        },
    );
});
