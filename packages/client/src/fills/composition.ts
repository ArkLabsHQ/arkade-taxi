import { hex } from "@scure/base";
import { ArkAddress, type CSVMultisigTapscript, type Identity } from "@arkade-os/sdk";
import { createCarrierConflictCanceller, type CarrierConflictStore } from "./cancel";
import {
    createTaxiReceiveCarrierReader,
    carrierTaxiFor,
    taxiClientCache,
    CARRIER_FILL_MARGIN_SECONDS,
    type TaxiBudget,
    type TaxiReceiveCarrierReader,
} from "./quote";
import { buildCarrierFill, TAXI_FILL_TEMPLATE } from "./rebuild";
import {
    carrierFillSigner,
    type CarrierFillSeams,
    CarrierReplayUnsentError,
    createTaxiReceiveCarrierSettler,
    storedFillRequest,
} from "./fill";
import {
    boundedChain,
    createTaxiReceiveCarrierObserver,
    type CarrierChainSource,
    type CarrierProofStore,
} from "./proof";
import { messageOf, startCarrierWrite } from "./util";
import { TaxiConnectError, TaxiLookupError, TaxiRateLimitedError } from "./fetch";
import type {
    CarrierOutpoint,
    CarrierPinLedger,
    TaxiAttempt,
    TaxiAttemptStore,
    TaxiCarrierClient,
    TaxiCarrierObserver,
    TaxiCarrierQuotes,
    TaxiCarrierTrust,
    TaxiBuildFill,
    TaxiChainReader,
    TaxiCoin,
    TaxiConflictArk,
    TaxiFillRow,
} from "./types";
import type { TaxiUrlPolicy } from "./fetch";

export const CARRIER_RECONCILE_CHAIN_TIMEOUT_MS = 30_000;

/** Serialize settle and reconcile for each row so a lost reply gets at most one replay. */
export interface TaxiCarrierComposition {
    taxiUrl?: string;
    policy: TaxiUrlPolicy;
    quoteValiditySeconds: number;
    tipHeight?: () => Promise<number>;
    store: TaxiAttemptStore;
    chain: CarrierChainSource;
    pins: CarrierPinLedger;
    trust: TaxiCarrierTrust;
    maxServiceFareSats: bigint;
    coins: () => Promise<readonly TaxiCoin[]>;
    reserved: () => ReadonlySet<string>;
    reserve: (outpoints: readonly CarrierOutpoint[]) => () => void;
    ark: () => TaxiConflictArk;
    serverUnrollScript: () => CSVMultisigTapscript.Type;
    identity: Identity;
    serverKey: () => Uint8Array;
    offerHex: (row: TaxiFillRow) => string;
    proceedsAddress: string;
    buildFill: TaxiBuildFill;
    signFill?: CarrierFillSeams["sign"];
    fillTemplate?: string;
    fillMarginSeconds?: number;
    now?: () => number;
    unanswered?: Iterable<string>;
    clientFor?: (url?: string, budget?: TaxiBudget) => TaxiCarrierClient;
    solverKeys?: readonly string[];
}

export interface TaxiCarrierObserverComposition {
    store: CarrierProofStore & CarrierConflictStore;
    chain: CarrierChainSource;
    pins: CarrierPinLedger;
    identity: Identity;
    coins: () => Promise<readonly TaxiCoin[]>;
    serverKey: () => Uint8Array;
    ark: () => TaxiConflictArk;
    serverUnrollScript: () => CSVMultisigTapscript.Type;
    now?: () => number;
    solverKeys?: readonly string[];
}

const refusedBeforeSending = (error: unknown): boolean => {
    for (
        let at: unknown = error, depth = 0;
        at instanceof Error && depth < 4;
        at = at.cause, depth += 1
    ) {
        if (
            at instanceof TaxiRateLimitedError ||
            at instanceof TaxiLookupError ||
            at instanceof TaxiConnectError
        )
            return true;
    }
    return false;
};

const cancellerFor = (options: {
    store: CarrierConflictStore;
    chain: TaxiChainReader;
    pins: CarrierPinLedger;
    ark: () => TaxiConflictArk;
    serverUnrollScript: () => CSVMultisigTapscript.Type;
    identity: Identity;
    coins: () => Promise<readonly TaxiCoin[]>;
    serverKey: () => Uint8Array;
    solverKeys: readonly string[];
    now: () => number;
}) =>
    createCarrierConflictCanceller({
        store: options.store,
        chain: options.chain,
        pins: options.pins,
        ark: options.ark,
        serverUnrollScript: options.serverUnrollScript,
        signer: options.identity,
        coins: options.coins,
        solverKeys: options.solverKeys,
        serverKey: options.serverKey,
        now: options.now,
    });

export const createTaxiCarrier = async (
    options: TaxiCarrierComposition,
): Promise<TaxiCarrierQuotes & TaxiCarrierObserver> => {
    const solverKeys = options.solverKeys ?? [hex.encode(await options.identity.xOnlyPublicKey())];
    const now = options.now ?? (() => Math.floor(Date.now() / 1000));
    const clientFor =
        options.clientFor ??
        taxiClientCache({
            configuredUrl: options.taxiUrl?.trim() || undefined,
            policy: options.policy,
        });
    const reader: TaxiReceiveCarrierReader = createTaxiReceiveCarrierReader({
        clientFor,
        trust: options.trust,
        maxServiceFareSats: options.maxServiceFareSats,
        coins: options.coins,
        reserved: options.reserved,
        solverKeys,
        serverKey: options.serverKey,
        quoteValiditySeconds: options.quoteValiditySeconds,
        tipHeight: options.tipHeight,
    });
    const taxiFor = carrierTaxiFor({ taxiUrl: options.taxiUrl, policy: options.policy, clientFor });
    const unanswered = new Set(options.unanswered);
    const chain = boundedChain(options.chain, CARRIER_RECONCILE_CHAIN_TIMEOUT_MS);
    const proceedsScript = ArkAddress.decode(options.proceedsAddress).pkScript;
    const template = options.fillTemplate ?? TAXI_FILL_TEMPLATE;
    const fillMarginSeconds = options.fillMarginSeconds ?? CARRIER_FILL_MARGIN_SECONDS;
    const fill = {
        rebuild: (request: import("./types").TaxiFillBuildRequest) =>
            buildCarrierFill(request, options.buildFill, template),
        sign: options.signFill ?? carrierFillSigner(options.identity, template),
    };
    const settler = createTaxiReceiveCarrierSettler({
        store: options.store,
        taxiFor,
        unanswered,
        resolve: reader.resolve,
        receiveQuote: reader.verified,
        coins: options.coins,
        reserved: options.reserved,
        reserve: options.reserve,
        pins: options.pins,
        dustSats: options.trust.dustSats,
        offerHex: options.offerHex,
        proceedsScript,
        solverKeys,
        serverKey: options.serverKey,
        fill,
        fillTemplate: template,
        now,
        fillMarginSeconds,
    });
    const canReplay = options.clientFor !== undefined || Boolean(options.taxiUrl?.trim());
    const cancel = cancellerFor({
        store: options.store,
        chain,
        pins: options.pins,
        ark: options.ark,
        serverUnrollScript: options.serverUnrollScript,
        identity: options.identity,
        coins: options.coins,
        serverKey: options.serverKey,
        solverKeys,
        now,
    });
    const observer = createTaxiReceiveCarrierObserver({
        store: options.store,
        chain,
        pins: options.pins,
        unanswered,
        cancel,
        ...(canReplay
            ? {
                  resubmit: async (row: TaxiFillRow, attempt: TaxiAttempt) => {
                      const request = storedFillRequest(row, attempt);
                      if (now() >= request.validUntil) return;
                      const taxi = taxiFor(row);
                      if (taxi.provider !== attempt.snapshot.provider) {
                          throw new CarrierReplayUnsentError(
                              `carrier fill ${row.id} is bound to ${String(attempt.snapshot.provider)}, not ${taxi.provider}`,
                          );
                      }
                      let started = false;
                      try {
                          await startCarrierWrite(options.store, row.id, attempt, async () => {
                              if (now() >= request.validUntil) return;
                              started = true;
                              await taxi.fills.submitFill(request);
                          });
                      } catch (error) {
                          if (started && !refusedBeforeSending(error)) throw error;
                          throw new CarrierReplayUnsentError(
                              `carrier fill ${row.id} was not replayed: ${messageOf(error)}`,
                          );
                      }
                  },
              }
            : {}),
    });
    return {
        available: reader.available,
        resolve: reader.resolve,
        settle: settler.settle,
        ...observer,
    };
};

export const createTaxiCarrierObserver = async (
    options: TaxiCarrierObserverComposition,
): Promise<TaxiCarrierObserver> => {
    const solverKeys = options.solverKeys ?? [hex.encode(await options.identity.xOnlyPublicKey())];
    const now = options.now ?? (() => Math.floor(Date.now() / 1000));
    const chain = boundedChain(options.chain, CARRIER_RECONCILE_CHAIN_TIMEOUT_MS);
    const cancel = cancellerFor({
        store: options.store,
        chain,
        pins: options.pins,
        ark: options.ark,
        serverUnrollScript: options.serverUnrollScript,
        identity: options.identity,
        coins: options.coins,
        serverKey: options.serverKey,
        solverKeys,
        now,
    });
    return createTaxiReceiveCarrierObserver({
        store: options.store,
        chain,
        pins: options.pins,
        cancel,
    });
};
