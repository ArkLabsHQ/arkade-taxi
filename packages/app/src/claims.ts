import { ArkAddress } from "@arkade-os/sdk";
import { advanceKind, type Advance } from "@arkade-taxi/core";
import type { AdvanceRepository, CustodyRecord, CustodyRepository } from "@arkade-taxi/db";
import {
    assetIdToWire,
    bytesToHex,
    fareToWire,
    hexToBytes,
    quoteParamsToWire,
    type HeldWire,
    type ReceiverClaimState,
    type ReceiverClaimWire,
} from "@arkade-taxi/protocol";
import type { RuntimeConfig } from "./config";
import { ServiceError } from "./errors";
import type { RouteDeps } from "./routes";
import { validatePersistedLockupGraph } from "./arkade/submit";
import { readFundingSource } from "./arkade/fundingSource";
import { custodyTerms } from "./custody";

export const ACTIVE_CLAIM_STATES = ["locking", "locked", "recovering"] as const;

interface ParsedReceivers {
    addresses: string[];
    receiverKeys: Uint8Array[];
}

const invalidBatch = (message: string): never => {
    throw new ServiceError("invalid_receiver_batch", 400, message);
};

export function parseReceiverAddresses(
    values: readonly string[],
    config: Pick<RuntimeConfig, "addressHrp" | "serverPubkey">,
): ParsedReceivers {
    const addresses = [...new Set(values)];
    if (addresses.length === 0 || addresses.length > 64)
        invalidBatch("receiver batch must contain between 1 and 64 unique addresses");
    const receiverKeys = addresses.map((value) => {
        let decoded: ArkAddress;
        try {
            decoded = ArkAddress.decode(value);
        } catch {
            return invalidBatch("receiver address is invalid");
        }
        if (decoded.encode() !== value) invalidBatch("receiver address is not canonical");
        if (decoded.hrp !== config.addressHrp)
            invalidBatch("receiver address uses the wrong network");
        if (
            decoded.serverPubKey.length !== config.serverPubkey.length ||
            !decoded.serverPubKey.every((byte, index) => byte === config.serverPubkey[index])
        )
            invalidBatch("receiver address names the wrong Arkade server key");
        return decoded.vtxoTaprootKey;
    });
    return { addresses, receiverKeys };
}

export interface ClaimOwners extends ParsedReceivers {
    /** Present only when the request named a sender: that opts in to held entries. */
    senderKeys?: Uint8Array[];
}

/** 1 to 64 unique values across `receiver` addresses and `sender` x-only keys. */
export function parseClaimOwners(
    query: URLSearchParams,
    config: Pick<RuntimeConfig, "addressHrp" | "serverPubkey">,
): ClaimOwners {
    const receivers = query.getAll("receiver");
    const senders = [...new Set(query.getAll("sender"))];
    if (!senders.length) return parseReceiverAddresses(receivers, config);
    if (new Set(receivers).size + senders.length > 64)
        invalidBatch("claim batch must contain between 1 and 64 unique values");
    const senderKeys = senders.map((value) =>
        /^[0-9a-f]{64}$/.test(value)
            ? hexToBytes(value, "sender")
            : invalidBatch("sender must be a lowercase x-only key"),
    );
    return {
        ...(receivers.length
            ? parseReceiverAddresses(receivers, config)
            : { addresses: [], receiverKeys: [] }),
        senderKeys,
    };
}

export function toHeldWire(
    row: CustodyRecord,
    config: Pick<RuntimeConfig, "addressHrp" | "serverPubkey" | "dust" | "vtxoMinAmount">,
): HeldWire {
    const terms = custodyTerms(row, config);
    return {
        transferId: row.advanceId,
        owner: row.owner,
        ...(row.owner === "receiver"
            ? {
                  receiverAddress: new ArkAddress(
                      config.serverPubkey,
                      row.ownerKey,
                      config.addressHrp,
                  ).encode(),
              }
            : { ownerKey: bytesToHex(row.ownerKey) }),
        state: row.state,
        owedSats: row.owedSats.toString(),
        fareSats: terms.satsFare.toString(),
        neededSats: terms.neededSats.toString(),
        ...(row.assetId
            ? {
                  asset: {
                      assetId: assetIdToWire(row.assetId),
                      owedUnits: row.assetUnits!.toString(),
                      fareUnits: terms.assetFare.toString(),
                  },
              }
            : {}),
        collectable: row.state === "held" && terms.payable,
        expiresAt: row.expiresAt,
        ...(row.releaseTxid ? { releaseTxid: row.releaseTxid } : {}),
        updatedAt: row.updatedAt,
    };
}

/** Every state: a wallet that missed the payout learns its txid from the next snapshot. */
export function listHeld(
    deps: {
        config: Parameters<typeof toHeldWire>[1];
        custody?: Pick<CustodyRepository, "byOwners">;
    },
    owners: { receiverKeys: Uint8Array[]; senderKeys: Uint8Array[] },
): HeldWire[] {
    if (!deps.custody) return [];
    return [
        ...deps.custody.byOwners("receiver", owners.receiverKeys),
        ...deps.custody.byOwners("sender", owners.senderKeys),
    ]
        .sort((a, b) => a.updatedAt - b.updatedAt || a.advanceId.localeCompare(b.advanceId))
        .map((row) => toHeldWire(row, deps.config));
}

export function listReceiverClaims(
    deps: {
        config: RouteDeps["config"];
        advances: Pick<AdvanceRepository, "byReceiverKeys">;
    },
    receivers: ParsedReceivers,
    states: readonly ReceiverClaimState[] = ACTIVE_CLAIM_STATES,
): ReceiverClaimWire[] {
    const selected = new Set<string>(states);
    // Sponsored direct sends pay the receiver's own address: there is no
    // claim to discover, so they never enter the claim feed.
    const visible = (advance: Advance): boolean =>
        advanceKind(advance) === "covenant" &&
        advance.state !== "quoted" &&
        selected.has(advance.state);
    return deps.advances
        .byReceiverKeys(receivers.receiverKeys)
        .filter(visible)
        .sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id))
        .map((advance): ReceiverClaimWire => {
            const result: ReceiverClaimWire = {
                transferId: advance.id,
                receiverAddress: new ArkAddress(
                    deps.config.serverPubkey,
                    advance.receiverKey,
                    deps.config.addressHrp,
                ).encode(),
                state: advance.state as ReceiverClaimState,
                claimable: advance.state === "locked",
                updatedAt: advance.updatedAt,
            };
            if (advance.state === "locked") {
                try {
                    const source = readFundingSource(advance.unsignedLockupTx);
                    const covenantOutputIndex =
                        source.kind === "fill"
                            ? source.covenantOutpoint.vout
                            : validatePersistedLockupGraph(advance, deps.config)
                                  .covenantOutputIndex;
                    const { outpoint, recoveryLocktime } = advance;
                    // The watcher adopted a renewal only after checking its script, value and assets.
                    const renewed = (advance.renewals ?? 0) > 0;
                    const jointScriptMatches =
                        source.kind === "direct" ||
                        (() => {
                            const expected = ArkAddress.decode(advance.covenantAddress).pkScript;
                            return (
                                (renewed || source.covenantOutpoint.txid === outpoint?.txid) &&
                                source.covenantScript.length === expected.length &&
                                source.covenantScript.every(
                                    (byte, index) => byte === expected[index],
                                )
                            );
                        })();
                    if (
                        !outpoint ||
                        !jointScriptMatches ||
                        (!renewed && outpoint.vout !== covenantOutputIndex) ||
                        !recoveryLocktime ||
                        recoveryLocktime.kind !== "time" ||
                        recoveryLocktime.value !== advance.locktime ||
                        (source.kind === "fill"
                            ? source.assetUnits
                            : (() => {
                                  const envelope = validatePersistedLockupGraph(
                                      advance,
                                      deps.config,
                                  );
                                  return envelope.assetUnits === undefined
                                      ? undefined
                                      : BigInt(envelope.assetUnits);
                              })()) !== advance.assetUnits
                    )
                        throw new Error("persisted claim facts disagree with the lockup graph");
                    result.claim = {
                        params: quoteParamsToWire(advance),
                        covenantAddress: advance.covenantAddress,
                        outpoint: { ...outpoint },
                        ...(advance.assetUnits === undefined
                            ? {}
                            : { assetUnits: advance.assetUnits.toString() }),
                        fare: fareToWire(advance.fare),
                        batchExpiry: {
                            kind: advance.batchExpiry?.kind ?? recoveryLocktime.kind,
                            value: (
                                advance.batchExpiry?.value ?? recoveryLocktime.value
                            ).toString(),
                        },
                        recoveryLocktime: {
                            kind: recoveryLocktime.kind,
                            value: recoveryLocktime.value.toString(),
                        },
                        ...(advance.receiverFare ? { unclaimedMode: "reclaim" as const } : {}),
                    };
                } catch (cause) {
                    throw new ServiceError("internal_error", 500, "internal error", { cause });
                }
            } else if (advance.state !== "locking" && advance.state !== "recovering") {
                if (advance.spentTxid !== undefined) result.spentTxid = advance.spentTxid;
                if (advance.failureCode !== undefined) result.failureCode = advance.failureCode;
            }
            return result;
        });
}
