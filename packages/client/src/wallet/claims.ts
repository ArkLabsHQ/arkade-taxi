import { ArkAddress, VtxoScript, type ExtendedVirtualCoin, type Identity } from "@arkade-os/sdk";
import {
    ClientErrorCode,
    CovenantSpendAmbiguousError,
    CovenantSpendBusyError,
    fundingInputsFromVtxos,
    sdkAssetId,
    type CovenantSpendConfig,
    type CovenantTransfer,
    type IncomingClaimExpectation,
    type IncomingClaimTrust,
    type ReceiverWalletInput,
    type TaxiClient,
} from "../index";
import { hex } from "@scure/base";
import type { HeldWire } from "@arkade-taxi/protocol";
import { FIRST_RETRY_MS, MAX_RECEIVER_BATCH, MAX_RETRY_MS, feedClosed } from "../client";
import { taxiClient, boundedFetch, type ArkadeContext } from "./context";
import type { RememberedTaxi, TaxiActivity } from "./activity";

export type ReceiverClaim = Parameters<TaxiClient["verifyIncomingClaim"]>[0];
export type ClaimClient = Pick<
    TaxiClient,
    "info" | "subscribeClaims" | "verifyIncomingClaim" | "recycle" | "purchase"
>;

type PlanCoin = Pick<ExtendedVirtualCoin, "txid" | "vout" | "value" | "script">;

export type RecyclePlan<C extends PlanCoin = ExtendedVirtualCoin> = {
    kind: "recycle";
    coin: C;
    mergedSats: bigint;
} & ({ feeSats: bigint } | { feeUnits: bigint; deliveredUnits: bigint });

export type ClaimPlan<C extends PlanCoin = ExtendedVirtualCoin> =
    | RecyclePlan<C>
    | { kind: "purchase"; receivedSats: bigint }
    | { kind: "wait-for-reclaim"; reason: "no-coin-covers-the-fare"; neededSats: bigint }
    | { kind: "wait-for-reclaim"; reason: "fare-exceeds-delivery" };

/** What the recycle leaf charges the receiver, or undefined when he is not the one paying. */
export const receiverFareOf = (
    claim: ReceiverClaim,
): { currency: "sats" | "asset"; units: bigint } | undefined => {
    const fare = claim.claim?.params.receiverFare;
    return fare && { currency: fare.currency, units: BigInt(fare.units) };
};

const receiverScript = (claim: ReceiverClaim): Uint8Array =>
    new Uint8Array([0x51, 0x20, ...hex.decode(claim.claim!.params.receiverKey)]);

const lockupOf = (params: { dust: string; paymentSats?: string }): bigint =>
    BigInt(params.dust) + BigInt(params.paymentSats ?? 0);

/** The wallet's display id for the delivered asset; the wire carries the genesis txid in internal byte order. */
export const deliveredAssetId = (claim: ReceiverClaim): string | undefined => {
    const id = claim.claim?.params.assetId;
    return id && sdkAssetId({ txid: hex.decode(id.txid), groupIndex: id.groupIndex });
};

export const planReceiverClaim = <C extends PlanCoin>(
    claim: ReceiverClaim,
    coins: readonly C[],
): ClaimPlan<C> => {
    const fare = receiverFareOf(claim);
    if (!claim.claim) throw new Error(`Taxi transfer ${claim.transferId} has no claim`);
    const dust = BigInt(claim.claim.params.dust);
    const lockup = lockupOf(claim.claim.params);
    const topup = BigInt(claim.claim.params.topup);
    const mode = claim.claim.params.claimMode;
    if (!fare && mode === "purchase") return { kind: "purchase", receivedSats: lockup };
    const delivered = BigInt(claim.claim.assetUnits ?? 0);
    if (fare?.currency === "asset" && fare.units >= delivered)
        return { kind: "wait-for-reclaim", reason: "fare-exceeds-delivery" };
    // Recycle repays the topup and any receiver fare, retaining at least dust.
    const feeSats = fare?.currency === "sats" ? fare.units : 0n;
    const neededSats = dust + topup + feeSats - lockup;
    const script = hex.encode(receiverScript(claim));
    const coin = coins
        .filter((candidate) => candidate.script === script && BigInt(candidate.value) >= neededSats)
        .reduce<C | undefined>(
            (smallest, candidate) =>
                smallest && smallest.value <= candidate.value ? smallest : candidate,
            undefined,
        );
    if (!coin)
        return !fare && mode === undefined
            ? { kind: "purchase", receivedSats: lockup }
            : { kind: "wait-for-reclaim", reason: "no-coin-covers-the-fare", neededSats };
    const mergedSats = lockup + BigInt(coin.value) - topup - feeSats;
    return fare?.currency === "asset"
        ? {
              kind: "recycle",
              coin,
              mergedSats,
              feeUnits: fare.units,
              deliveredUnits: delivered - fare.units,
          }
        : { kind: "recycle", coin, mergedSats, feeSats };
};

export const isFreeReceiverClaim = (claim: ReceiverClaim, plan: ClaimPlan): boolean => {
    if ((receiverFareOf(claim)?.units ?? 0n) !== 0n || plan.kind === "wait-for-reclaim")
        return false;
    if (plan.kind === "purchase") return true;
    return (
        plan.mergedSats >= BigInt(plan.coin.value) &&
        ("feeSats" in plan
            ? plan.feeSats === 0n
            : plan.feeUnits === 0n && plan.deliveredUnits === BigInt(claim.claim?.assetUnits ?? 0))
    );
};

type Skip =
    | "not-claimable"
    | "not-this-wallet"
    | "other-operator"
    | "unsupported-claim"
    | "unknown-unclaimed-mode";

/** The remembered Taxi a claim was made under, or why it is not one to offer. */
const triage = (
    claim: ReceiverClaim,
    taxis: readonly RememberedTaxi[],
    receiverAddresses: ReadonlySet<string>,
): Skip | RememberedTaxi => {
    const descriptor = claim.claim;
    if (claim.state !== "locked" || !claim.claimable || !descriptor) return "not-claimable";
    if (!receiverAddresses.has(claim.receiverAddress)) return "not-this-wallet";
    const taxi = taxis.find(({ operatorKey }) => operatorKey === descriptor.params.operatorKey);
    if (!taxi) return "other-operator";
    const { receiverFare, claimMode, recoveryRecipient } = descriptor.params;
    if (receiverFare) {
        if (claimMode !== "recycle" || recoveryRecipient !== "receiver") return "unsupported-claim";
        if (descriptor.unclaimedMode !== "reclaim") return "unknown-unclaimed-mode";
    } else {
        if (recoveryRecipient !== undefined && recoveryRecipient !== "sender")
            return "unsupported-claim";
        if (descriptor.unclaimedMode !== undefined) return "unknown-unclaimed-mode";
    }
    return taxi;
};

// The wallet remembers only the Taxi, so the asset and units come from the descriptor;
// verification then holds the covenant coin itself to them, and ClaimSheet shows them.
const expectationFor = (claim: ReceiverClaim): IncomingClaimExpectation => {
    const { params, assetUnits } = claim.claim!;
    return {
        receiverAddress: claim.receiverAddress,
        ...(params.assetId
            ? {
                  assetId: {
                      txid: hex.decode(params.assetId.txid),
                      groupIndex: params.assetId.groupIndex,
                  },
              }
            : {}),
        ...(assetUnits === undefined ? {} : { assetUnits: BigInt(assetUnits) }),
        recoveryRecipient: params.recoveryRecipient ?? "sender",
        ...(params.claimMode ? { claimMode: params.claimMode } : {}),
    };
};

export interface VerifiedClaim {
    taxi: RememberedTaxi;
    claim: ReceiverClaim;
    transfer: CovenantTransfer;
    client: ClaimClient;
}

// A transfer id is only unique within one Taxi, so nothing one Taxi says may touch another's offer.
export const claimKey = (url: string, transferId: string) => `${url} ${transferId}`;
export const offerKey = ({ taxi, claim }: Pick<VerifiedClaim, "taxi" | "claim">) =>
    claimKey(taxi.url, claim.transferId);

/** A verified delivery as history records it. */
export const taxiActivityFromOffer = ({
    taxi,
    claim,
}: Pick<VerifiedClaim, "taxi" | "claim">): TaxiActivity => {
    const { params, assetUnits, outpoint } = claim.claim!;
    const assetId = deliveredAssetId(claim);
    const fare = receiverFareOf(claim);
    return {
        role: "receiver",
        network: taxi.network,
        taxiUrl: taxi.url,
        transferId: claim.transferId,
        ...(params.claimMode ? { mode: params.claimMode } : {}),
        ...(assetId ? { assetId } : {}),
        units: assetId ? (assetUnits ?? "0") : (lockupOf(params) - BigInt(params.topup)).toString(),
        carrierSats: params.topup,
        ...(fare ? { fare: { currency: fare.currency, units: fare.units.toString() } } : {}),
        returnsTo: params.recoveryRecipient ?? "sender",
        lockupTxid: outpoint.txid,
        state: claim.state,
        updatedAt: claim.updatedAt,
        createdAt: claim.updatedAt,
    };
};

export interface ClaimWatch {
    initialOffers?: readonly VerifiedClaim[];
    taxis: readonly RememberedTaxi[];
    receiverAddresses: readonly string[];
    clientFor: (url: string) => ClaimClient;
    /** The running context's keys; the operator key is the remembered Taxi's, never its feed's. */
    trust: Omit<IncomingClaimTrust, "operatorKey">;
    spendConfig: (client: ClaimClient) => Promise<CovenantSpendConfig>;
    onOffer: (offer: VerifiedClaim) => void;
    /** Called with the `offerKey` of an offer its own Taxi has withdrawn. */
    onGone: (key: string) => void;
    onError?: (error: unknown, message?: string) => void;
    /** This wallet's x-only identity key in lowercase hex: also watch what each Taxi holds for it as a sender. */
    senderKey?: string;
    /** Everything `url` holds for this wallet now, in full each time. */
    onHeld?: (url: string, held: HeldWire[]) => void;
}

/** A Taxi refuses a whole claim stream over one address that fails these checks. */
const servedBy = (value: string, { hrp, serverKey }: ClaimWatch["trust"]): boolean => {
    try {
        const address = ArkAddress.decode(value);
        return (
            address.encode() === value &&
            address.hrp === hrp &&
            hex.encode(address.serverPubKey) === hex.encode(serverKey)
        );
    } catch {
        return false;
    }
};

/** Subscribe to each Taxi's claims for these addresses, 64 a stream; returns the unsubscribe. */
export const watchReceiverClaims = (watch: ClaimWatch): (() => void) => {
    const reportError = watch.onError ?? console.error;
    const addresses = new Set<string>();
    for (const address of watch.receiverAddresses)
        if (servedBy(address, watch.trust)) addresses.add(address);
        else
            reportError(
                address,
                "not watching Taxi claims at an address this Arkade server does not serve",
            );
    const verified = new Map<string, VerifiedClaim>(
        (watch.initialOffers ?? [])
            .filter(
                (offer) =>
                    addresses.has(offer.claim.receiverAddress) &&
                    watch.taxis.some(
                        (taxi) =>
                            taxi.url === offer.taxi.url &&
                            taxi.operatorKey === offer.taxi.operatorKey &&
                            taxi.network === offer.taxi.network,
                    ),
            )
            .map((offer) => [offerKey(offer), offer]),
    );
    // Keyed like `verified`, to the claim's address: a snapshot sweeps only its own stream's.
    const verifying = new Map<string, string>();
    const withdrawnDuringVerification = new Set<string>();
    const heldByUrl = new Map<string, Set<Map<string, HeldWire>>>();
    const senderKeys = watch.senderKey ? [watch.senderKey] : [];
    let stopped = false;

    const mine = (entry: HeldWire) =>
        entry.owner === "sender"
            ? entry.ownerKey === watch.senderKey
            : addresses.has(entry.receiverAddress ?? "");
    // The sender rides every stream, so its rows arrive more than once: keep the latest.
    const emitHeld = (url: string) => {
        const merged = new Map<string, HeldWire>();
        for (const stream of heldByUrl.get(url) ?? [])
            for (const entry of stream.values()) {
                const known = merged.get(entry.transferId);
                if (!known || known.updatedAt < entry.updatedAt)
                    merged.set(entry.transferId, entry);
            }
        watch.onHeld?.(url, [...merged.values()]);
    };

    const consider = async (
        url: string,
        taxis: readonly RememberedTaxi[],
        client: ClaimClient,
        claim: ReceiverClaim,
    ) => {
        if (stopped) return;
        const id = claim.transferId;
        const key = claimKey(url, id);
        const taxi = triage(claim, taxis, addresses);
        if (taxi === "not-claimable") {
            if (verifying.has(key)) withdrawnDuringVerification.add(key);
            if (verified.delete(key)) watch.onGone(key);
            return;
        }
        if (taxi === "unknown-unclaimed-mode") {
            return reportError(
                claim.claim?.unclaimedMode,
                `not claiming Taxi transfer ${id}: unknown unclaimedMode`,
            );
        }
        if (typeof taxi === "string") return;
        // Re-offered as is: the receiver may have put it off, and it verified once already.
        const known = verified.get(key);
        if (known) return watch.onOffer(known);
        if (verifying.has(key)) return;
        withdrawnDuringVerification.delete(key);
        verifying.set(key, claim.receiverAddress);
        let transfer: CovenantTransfer;
        try {
            transfer = await client.verifyIncomingClaim(
                claim,
                expectationFor(claim),
                { ...watch.trust, operatorKey: hex.decode(taxi.operatorKey) },
                await watch.spendConfig(client),
            );
        } catch (error) {
            return reportError(error, `not claiming Taxi transfer ${id}: it failed verification`);
        } finally {
            verifying.delete(key);
        }
        if (stopped || withdrawnDuringVerification.delete(key)) return;
        const offer = { taxi, claim, transfer, client };
        verified.set(key, offer);
        watch.onOffer(offer);
    };

    const follow = (
        url: string,
        taxis: readonly RememberedTaxi[],
        receiverAddresses: readonly string[],
    ): (() => void) => {
        const client = watch.clientFor(url);
        const own = new Set(receiverAddresses);
        const held = new Map<string, HeldWire>();
        const streams = heldByUrl.get(url) ?? new Set();
        heldByUrl.set(url, streams.add(held));
        const onHeld = (entries: readonly HeldWire[] | undefined, snapshot: boolean) => {
            if (stopped || (!snapshot && !entries?.length)) return;
            if (snapshot) held.clear();
            for (const entry of entries ?? []) if (mine(entry)) held.set(entry.transferId, entry);
            emitHeld(url);
        };
        const onClaims = ({ claims }: { claims: ReceiverClaim[] }) => {
            if (stopped || own.size === 0) return;
            for (const claim of claims) consider(url, taxis, client, claim).catch(reportError);
        };
        let unsubscribe = () => {};
        let retry: ReturnType<typeof setTimeout> | undefined;
        let delay = FIRST_RETRY_MS;
        let outage = false;
        const subscribe = () => {
            try {
                unsubscribe = client.subscribeClaims({
                    receiverAddresses,
                    ...(senderKeys.length ? { senderKeys } : {}),
                    onSnapshot: (snapshot) => {
                        if (stopped) return;
                        outage = false;
                        delay = FIRST_RETRY_MS;
                        if (!own.size) return onHeld(snapshot.held, true);
                        // A snapshot is every active claim of its addresses, so a verified one it leaves out ended while the feed was down.
                        const listed = new Set(
                            snapshot.claims.map((claim) => claimKey(url, claim.transferId)),
                        );
                        for (const [key, address] of verifying)
                            if (own.has(address) && key.startsWith(`${url} `) && !listed.has(key))
                                withdrawnDuringVerification.add(key);
                        for (const [key, offer] of verified)
                            if (
                                offer.taxi.url === url &&
                                own.has(offer.claim.receiverAddress) &&
                                !listed.has(key) &&
                                verified.delete(key)
                            )
                                watch.onGone(key);
                        onClaims(snapshot);
                        onHeld(snapshot.held, true);
                    },
                    onChanged: (event) => {
                        onClaims(event);
                        onHeld(event.held, false);
                    },
                    onError: (error) => {
                        const transport = error.code === ClientErrorCode.Network;
                        if (!(transport && outage)) reportError(error, `Taxi ${url} claim feed`);
                        outage = transport;
                        if (!feedClosed(error) || retry !== undefined || stopped) return;
                        unsubscribe();
                        retry = setTimeout(() => {
                            retry = undefined;
                            if (!stopped) subscribe();
                        }, delay);
                        delay = Math.min(delay * 2, MAX_RETRY_MS);
                    },
                });
            } catch (error) {
                reportError(error, `could not watch Taxi ${url} for claims`);
            }
        };
        subscribe();
        return () => {
            clearTimeout(retry);
            unsubscribe();
        };
    };

    const byUrl = new Map<string, RememberedTaxi[]>();
    for (const taxi of watch.taxis) byUrl.set(taxi.url, [...(byUrl.get(taxi.url) ?? []), taxi]);
    const batched = [...addresses];
    const perStream = MAX_RECEIVER_BATCH - senderKeys.length;
    const stops: (() => void)[] = [];
    for (const [url, taxis] of byUrl)
        // A sender with no addresses still needs one stream.
        for (let i = 0; i < Math.max(batched.length, senderKeys.length); i += perStream)
            stops.push(follow(url, taxis, batched.slice(i, i + perStream)));

    return () => {
        stopped = true;
        for (const stopFeed of stops) stopFeed();
    };
};

/** A recycle that ran and failed: the client's capability is one-shot, so only a reload can retry. */
export class ClaimSpent extends Error {
    readonly mayHaveSubmitted: boolean;

    constructor(readonly reason: unknown) {
        super(
            reason instanceof Error
                ? reason.message
                : typeof reason === "string"
                  ? reason
                  : JSON.stringify(reason),
            { cause: reason },
        );
        this.name = "ClaimSpent";
        this.mayHaveSubmitted = reason instanceof CovenantSpendAmbiguousError;
    }
}

export const guardedClaimIdentity = (identity: Identity, allowed: () => boolean): Identity => {
    const check = () => {
        if (!allowed()) throw new Error("Taxi claim is no longer authorized by this wallet");
    };
    return {
        xOnlyPublicKey: () => {
            check();
            return identity.xOnlyPublicKey();
        },
        compressedPublicKey: () => {
            check();
            return identity.compressedPublicKey();
        },
        sign: (...args) => {
            check();
            return identity.sign(...args);
        },
        signMessage: (...args) => {
            check();
            return identity.signMessage(...args);
        },
        signerSession: () => {
            check();
            const signer = identity.signerSession();
            return {
                getPublicKey: () => {
                    check();
                    return signer.getPublicKey();
                },
                init: (...args) => {
                    check();
                    return signer.init(...args);
                },
                getNonces: () => {
                    check();
                    return signer.getNonces();
                },
                aggregatedNonces: (...args) => {
                    check();
                    return signer.aggregatedNonces(...args);
                },
                sign: () => {
                    check();
                    return signer.sign();
                },
            };
        },
    };
};

/** Claim a verified transfer; recycle merges the planned coin, purchase needs none. */
export const claimVerified = async (
    offer: VerifiedClaim,
    plan: RecyclePlan | Extract<ClaimPlan, { kind: "purchase" }>,
    identity: Identity,
): Promise<string> => {
    if (plan.kind === "purchase") {
        try {
            return await offer.client.purchase(offer.transfer, receiverScript(offer.claim));
        } catch (error) {
            throw error instanceof CovenantSpendBusyError ? error : new ClaimSpent(error);
        }
    }
    const [funding] = fundingInputsFromVtxos([plan.coin]);
    const [control, leaf] = VtxoScript.decode(funding.tapTree).findLeaf(
        hex.encode(funding.spendLeaf),
    );
    const input: ReceiverWalletInput = {
        input: {
            txid: funding.txid,
            vout: funding.vout,
            value: funding.value,
            tapTree: funding.tapTree,
            tapLeafScript: [
                {
                    version: control.version,
                    internalKey: Uint8Array.from(control.internalKey),
                    merklePath: control.merklePath.map((path) => Uint8Array.from(path)),
                },
                Uint8Array.from(leaf),
            ],
            ...(funding.assetPacket ? { assetPacket: funding.assetPacket } : {}),
            ...(funding.operatorKeyTweaks?.length
                ? { operatorKeyTweaks: funding.operatorKeyTweaks }
                : {}),
        },
        expiry: funding.expiry,
        identity,
    };
    try {
        return await offer.client.recycle(offer.transfer, input, receiverScript(offer.claim));
    } catch (error) {
        throw error instanceof CovenantSpendBusyError ? error : new ClaimSpent(error);
    }
};

export const createClaimWatch = (args: {
    context: ArkadeContext;
    network: string;
    arkdUrl: string;
    serverUnrollScript: string;
    fetch?: typeof fetch;
    taxis: readonly RememberedTaxi[];
    receiverAddresses: readonly string[];
    initialOffers?: ClaimWatch["initialOffers"];
    onOffer: ClaimWatch["onOffer"];
    onGone: ClaimWatch["onGone"];
    onError?: ClaimWatch["onError"];
    senderKey?: ClaimWatch["senderKey"];
    onHeld?: ClaimWatch["onHeld"];
}): ClaimWatch => {
    const {
        context: ctx,
        network,
        arkdUrl,
        serverUnrollScript,
        fetch: fetchImpl = boundedFetch,
        ...rest
    } = args;
    return {
        ...rest,
        clientFor: (url) => taxiClient(url, fetchImpl),
        trust: {
            serverKey: ctx.serverKey,
            vtxoMinAmount: ctx.vtxoMinAmount,
            hrp: ctx.hrp,
        },
        spendConfig: async () => {
            const height = ctx.locktimeDomain === "height" ? await ctx.clock() : undefined;
            return {
                arkdUrl,
                network,
                serverUnrollScript,
                ...(height === undefined ? {} : { chainHeight: Number(height) }),
            };
        },
    };
};
