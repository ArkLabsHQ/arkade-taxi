import {
    RestArkProvider,
    RestIndexerProvider,
    assertValidServerUnrollScript,
    isVtxoExpiringSoon,
    networks,
    type ExtendedVirtualCoin,
    type ArkProvider,
    type ArkadeInfo,
    type CSVMultisigTapscript,
    type Network,
    type NetworkName,
} from "@arkade-os/sdk";
import { exitDelayEncodable } from "@arkade-taxi/covenant";
import { bytesToHex, hexToBytes } from "@arkade-taxi/protocol";
import type { RuntimeConfig, TaxiConfig } from "../config";
import type { ExpiryDeadline } from "@arkade-taxi/core";

export function normalizeExpiry(coin: {
    expiresAt?: Date;
    expiresAtHeight?: number;
}): ExpiryDeadline {
    if ((coin.expiresAt !== undefined) === (coin.expiresAtHeight !== undefined))
        throw new Error("unknown or ambiguous VTXO expiry");
    const kind = coin.expiresAt !== undefined ? "time" : "height";
    const value = kind === "time" ? coin.expiresAt!.getTime() / 1000 : coin.expiresAtHeight!;
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("invalid VTXO expiry");
    return { kind, value: BigInt(value) };
}

/** arkd reports `vtxoMaxAmount` -1 when there is no ceiling. */
export function withinVtxoMaxAmount(amount: bigint, vtxoMaxAmount: bigint): boolean {
    return vtxoMaxAmount < 0n || amount <= vtxoMaxAmount;
}

/** The SDK VtxoManager's own renewal test, so a coin the Taxi commits can never
 * also be in a background renewal. */
export const renewing = (coin: ExtendedVirtualCoin, thresholdSeconds: bigint): boolean =>
    isVtxoExpiringSoon(coin, Number(thresholdSeconds) * 1000);

export function normalizeSigner(key: string): string {
    if (/^[0-9a-f]{64}$/i.test(key)) return key.toLowerCase();
    if (/^0[23][0-9a-f]{64}$/i.test(key)) return key.slice(2).toLowerCase();
    throw new Error("invalid provider signer encoding");
}

export function createProviders(config: TaxiConfig) {
    return {
        arkProvider: new RestArkProvider(config.arkdUrl),
        indexerProvider: new RestIndexerProvider(config.indexerUrl),
    };
}

/** arkd's own signer runs Arkade Script from 0.9.27 on. */
export const MIN_ARKD_VERSION = [0, 9, 27] as const;

/** False only for a version that parses and is older; mutinynet's arkd reports "". */
export function arkdVersionSupported(version: string | undefined): boolean {
    const parsed = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
    if (!parsed) return true;
    for (let i = 0; i < 3; i++) {
        const part = Number(parsed[i + 1]);
        if (part !== MIN_ARKD_VERSION[i]) return part > MIN_ARKD_VERSION[i]!;
    }
    return true;
}

interface VerifiedProviders {
    info?: ArkadeInfo;
    network?: Network;
    serverPubkey?: Uint8Array;
    serverUnrollScript?: CSVMultisigTapscript.Type;
    providerIdentityOk: boolean;
    blockers: string[];
}

export async function verifyProviders(
    config: TaxiConfig &
        Partial<
            Pick<
                RuntimeConfig,
                "networkName" | "serverPubkey" | "dust" | "vtxoMinAmount" | "addressHrp"
            >
        >,
    providers: { arkProvider: Pick<ArkProvider, "getInfo"> },
): Promise<VerifiedProviders> {
    const [ark] = await Promise.allSettled([providers.arkProvider.getInfo()]);
    const result: VerifiedProviders = { providerIdentityOk: true, blockers: [] };
    try {
        if (ark.status === "rejected") throw new Error();
        result.serverPubkey = hexToBytes(normalizeSigner(ark.value.signerPubkey), "server key");
        if (
            config.serverPubkey &&
            normalizeSigner(ark.value.signerPubkey) !== bytesToHex(config.serverPubkey)
        ) {
            result.blockers.push("server_identity_mismatch");
            result.providerIdentityOk = false;
        }
    } catch {
        result.blockers.push("server_unavailable");
        result.providerIdentityOk = false;
    }
    if (ark.status === "rejected") return result;
    result.info = ark.value;
    if (!arkdVersionSupported(ark.value.version)) {
        result.blockers.push("server_version_unsupported");
        result.providerIdentityOk = false;
    }
    const network = Object.hasOwn(networks, ark.value.network)
        ? networks[ark.value.network as NetworkName]
        : undefined;
    result.network = network;
    if (!network) result.blockers.push("network_unknown");
    else {
        if (
            (config.networkName && network.name !== config.networkName) ||
            (config.addressHrp && network.hrp !== config.addressHrp)
        )
            result.blockers.push("network_mismatch");
    }
    if (config.dust !== undefined && ark.value.dust !== config.dust)
        result.blockers.push("dust_mismatch");
    if (config.vtxoMinAmount !== undefined && ark.value.vtxoMinAmount !== config.vtxoMinAmount)
        result.blockers.push("vtxo_min_amount_mismatch");
    if (
        ark.value.dust <= 0n ||
        ark.value.vtxoMinAmount <= 0n ||
        ark.value.vtxoMinAmount > ark.value.dust
    )
        result.blockers.push("provider_limits_invalid");
    if (!exitDelayEncodable(ark.value.unilateralExitDelay))
        result.blockers.push("provider_exit_delay_invalid");
    try {
        if (!network) throw new Error();
        result.serverUnrollScript = assertValidServerUnrollScript(
            ark.value.checkpointTapscript,
            network,
            hexToBytes(normalizeSigner(ark.value.forfeitPubkey), "forfeit key"),
        );
    } catch {
        result.blockers.push("server_unroll_invalid");
    }
    return result;
}
