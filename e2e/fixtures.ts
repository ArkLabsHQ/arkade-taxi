import type { CovenantSpendConfig, CovenantTransfer } from "@arkade-taxi/client";
import { mineBlocks } from "../scripts/e2e-mine.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "vitest";
import {
    ArkAddress,
    Extension,
    RestArkProvider,
    RestIndexerProvider,
    Transaction,
    VtxoScript,
    asset,
    assertValidServerUnrollScript,
    networks,
    scriptFromTapLeafScript,
    type ExtendedVirtualCoin,
    type Identity,
    type SingleKey,
    type VirtualCoin,
    type Wallet,
} from "@arkade-os/sdk";
import { TaxiClient, verifyQuote, type VerifyQuoteArgs } from "@arkade-taxi/client";
import { hexToBytes, type FundingInputValue } from "@arkade-taxi/protocol";
import { base64, hex } from "@scure/base";
import { settleWithin } from "../scripts/e2e-settle.mjs";
import { createActorWallets, disposeActorWallets, expiryOf } from "../scripts/e2e-wallets.mjs";
import { captureOwnedTaxiLogs, routeProviderFetch, taxiLogArgs } from "../scripts/lib/harness.mjs";
import { preEffectRequest, submitWithReadiness, type AdmissionWindow } from "./admission";
import {
    assertScenarioBoundary,
    ownCleanup,
    unwindAll,
    ownedPayoutOutpoints,
} from "../scripts/lib/scenario-cleanup.mjs";

export const artifactPath = (name: string) =>
    join(process.env.TAXI_E2E_ARTIFACTS || "e2e-artifacts", name);

export const admissionTiming = (operation: "quote" | "lockup"): AdmissionWindow["timing"] => ({
    operation,
    observe: (entry) =>
        appendFileSync(artifactPath("admission-timing.jsonl"), `${JSON.stringify(entry)}\n`),
});

export const admissionFailure =
    (endpoint: "/v1/transfers" | "/v1/transfers/:id/lockup") =>
    (phase: Parameters<NonNullable<AdmissionWindow["onFailure"]>>[0]) => {
        try {
            appendFileSync(
                artifactPath("boundary-diagnostics.jsonl"),
                `${JSON.stringify({
                    at: Date.now(),
                    method: phase === "attempt" ? "POST" : "GET",
                    endpoint: phase === "attempt" ? endpoint : "/ready",
                    phase,
                })}\n`,
            );
        } catch {}
    };

export async function control(action: string, rule?: unknown) {
    const response = await fetch(required("TAXI_E2E_CONTROL_URL"), {
        method: "POST",
        body: JSON.stringify({ action, rule }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`harness ${action}: ${JSON.stringify(body)}`);
    return body;
}

export const health = async () =>
    fetch(`${required("TAXI_E2E_BASE_URL")}/health`).then((r) => r.json());

export async function ready(sweepAtOrAfter?: number) {
    return poll(
        "production readiness",
        async () => {
            try {
                const response = await fetch(`${required("TAXI_E2E_BASE_URL")}/ready`);
                return { status: response.status, body: await response.json() };
            } catch {
                return { status: 0, body: null };
            }
        },
        (value) =>
            value.status === 200 &&
            value.body.blockers.length === 0 &&
            (sweepAtOrAfter === undefined ||
                (Number.isSafeInteger(value.body.sweeper?.lastTickAt) &&
                    value.body.sweeper.lastTickAt >= sweepAtOrAfter)),
        120_000,
    );
}

export async function boundary(label: string) {
    const snapshot = {
        label,
        project: required("TAXI_E2E_PROJECT"),
        at: Date.now(),
        health: await health(),
    };
    appendFileSync(artifactPath("boundary-diagnostics.jsonl"), `${JSON.stringify(snapshot)}\n`);
    return snapshot.health;
}

export const required = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required by the isolated stack harness`);
    return value;
};

export async function poll<T>(
    label: string,
    read: () => Promise<T>,
    ready: (value: T) => boolean,
    timeout = 90_000,
): Promise<T> {
    const until = Date.now() + timeout;
    let latest: T | undefined;
    do {
        latest = await read();
        if (ready(latest)) return latest;
        await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < until);
    throw new Error(
        `${label} timed out: ${JSON.stringify(latest, (_, value) => (typeof value === "bigint" ? value.toString() : value))}`,
    );
}

export const admin = async (path: string, patch?: unknown) => {
    const response = await fetch(`${required("TAXI_E2E_ADMIN_URL")}/admin/api/${path}`, {
        ...(patch === undefined ? {} : { method: "PATCH", body: JSON.stringify(patch) }),
        headers: { "content-type": "application/json", "x-taxi-operator": "task13-e2e" },
    });
    const body = await response.json();
    if (!response.ok)
        throw new Error(`admin ${path}: HTTP ${response.status} ${JSON.stringify(body)}`);
    return body;
};

export const holdings = (coin: ExtendedVirtualCoin): Uint8Array | undefined => {
    const groups = [...(coin.assets ?? [])]
        .sort((a, b) => a.assetId.localeCompare(b.assetId))
        .map(({ assetId, amount }) =>
            asset.AssetGroup.create(
                asset.AssetId.fromString(assetId),
                null,
                [],
                [asset.AssetOutput.create(coin.vout, amount)],
                [],
            ),
        );
    return groups.length ? asset.Packet.create(groups).serialize() : undefined;
};

export const fundingOf = (coin: ExtendedVirtualCoin): FundingInputValue => {
    const expiry = expiryOf(coin);
    if (expiry.kind !== "time" && expiry.kind !== "height")
        throw new Error("unsupported expiry domain");
    const assetPacket = holdings(coin);
    return {
        txid: coin.txid,
        vout: coin.vout,
        value: BigInt(coin.value),
        tapTree: coin.tapTree,
        spendLeaf: scriptFromTapLeafScript(coin.forfeitTapLeafScript),
        expiry: { kind: expiry.kind, value: BigInt(expiry.value) },
        ...(assetPacket ? { assetPacket } : {}),
    };
};

/** The second input leaf 2 needs: a coin the signing identity still owns. */
export const walletInputOf = (coin: ExtendedVirtualCoin, identity: Identity) => ({
    input: {
        txid: coin.txid,
        vout: coin.vout,
        value: BigInt(coin.value),
        tapTree: coin.tapTree,
        tapLeafScript: coin.forfeitTapLeafScript,
    },
    expiry: fundingOf(coin).expiry,
    identity,
});

export const walletBalance = async (actor: any, assetId: string) => {
    const coins = await actor.wallet.getSpendableVtxos({ withRecoverable: false });
    return {
        sats: coins.reduce(
            (sum: bigint, coin: ExtendedVirtualCoin) => sum + BigInt(coin.value),
            0n,
        ),
        units: coins.reduce(
            (sum: bigint, coin: ExtendedVirtualCoin) =>
                sum +
                (coin.assets ?? [])
                    .filter((item) => item.assetId === assetId)
                    .reduce((n, item) => n + item.amount, 0n),
            0n,
        ),
    };
};

export const walletAssetBalances = async (actor: { wallet: Wallet }, operatorKey: string) => {
    const balances = new Map<string, bigint>();
    for (const coin of await actor.wallet.getSpendableVtxos({ withRecoverable: false })) {
        expect(coin.script).toBe(`5120${operatorKey}`);
        expect(hex.encode(VtxoScript.decode(coin.tapTree).tweakedPublicKey)).toBe(operatorKey);
        for (const { assetId, amount } of coin.assets ?? []) {
            expect(amount).toBeGreaterThan(0n);
            balances.set(assetId, (balances.get(assetId) ?? 0n) + amount);
        }
    }
    return new Map([...balances].sort(([a], [b]) => a.localeCompare(b)));
};

export async function openLive() {
    assertScenarioBoundary((await admin("advances")).advances);
    const fixture = JSON.parse(readFileSync(required("TAXI_E2E_FIXTURE_FILE"), "utf8"));
    const secrets = JSON.parse(readFileSync(required("TAXI_E2E_SECRET_FILE"), "utf8"));
    const arkdUrl = required("TAXI_E2E_ARKD_URL");
    const actors = (await createActorWallets(secrets, {
        arkdUrl,
        esploraUrl: required("ARKADE_ESPLORA_URL"),
    })) as Record<string, { identity: SingleKey; wallet: Wallet }>;
    const client = new TaxiClient({ baseUrl: required("TAXI_E2E_BASE_URL") });
    const [info, arkInfo] = await Promise.all([
        client.info(),
        new RestArkProvider(arkdUrl).getInfo(),
    ]);
    const xOnly = (key: string) =>
        key.length === 66 ? key.slice(2).toLowerCase() : key.toLowerCase();
    expect(xOnly(arkInfo.signerPubkey)).toBe(info.serverKey);
    expect(Object.keys(info).filter((key) => /emulator/i.test(key))).toEqual([]);
    const network = networks[arkInfo.network as keyof typeof networks];
    const unroll = assertValidServerUnrollScript(
        arkInfo.checkpointTapscript,
        network,
        hex.decode(xOnly(arkInfo.forfeitPubkey)),
    );
    const sdkAssetId = asset.AssetId.fromString(fixture.asset.assetId);
    const assetId = {
        txid: Uint8Array.from(sdkAssetId.txid).reverse(),
        groupIndex: sdkAssetId.groupIndex,
    };
    const originalFetch = globalThis.fetch;
    const owned = new Map<string, { offered?: any; locked?: any }>();
    const renewedCovenant = async (
        id: string,
        request: { receiverKey: Uint8Array; assetId?: typeof assetId },
        config: CovenantSpendConfig,
    ) => {
        const receiverAddress = new ArkAddress(
            hex.decode(info.serverKey),
            request.receiverKey,
            "tark",
        ).encode();
        const claim = (
            await client.listClaims({ receiverAddresses: [receiverAddress] })
        ).claims.find((item) => item.transferId === id && item.state === "locked");
        if (!claim?.claim) throw new Error(`owned refund ${id}: no claim at the renewed covenant`);
        const units = claim.claim.assetUnits;
        return client.verifyIncomingClaim(
            claim,
            {
                receiverAddress,
                ...(units === undefined
                    ? {}
                    : { assetId: request.assetId!, assetUnits: BigInt(units) }),
            },
            {
                serverKey: hex.decode(info.serverKey),
                operatorKey: hex.decode(info.operatorKey),
                vtxoMinAmount: BigInt(info.vtxoMinAmount),
                hrp: "tark",
            },
            config,
        );
    };
    const live = {
        fixture,
        actors,
        client,
        info,
        arkInfo,
        assetId,
        unroll,
        // An offer's script cosigner: arkd's own key, as swap 0.1.23 defaults it.
        operatorPin: arkInfo.signerPubkey,
        owned,
        indexer: new RestIndexerProvider(arkdUrl),
        config: {
            arkdUrl: info.arkdUrl,
            network: arkInfo.network,
            serverUnrollScript: hex.encode(unroll.script),
        },
        close: ownCleanup(async () => {
            try {
                await control("reset");
                await unwindAll(
                    owned,
                    async ([id, item]: [string, { offered?: any; locked?: any }]) => {
                        let state = await client.status(id);
                        if (state.state === "quoted") {
                            const row = (await admin("advances")).advances.find(
                                (value: any) => value.id === id,
                            );
                            state = await poll(
                                `owned quote ${id} expires`,
                                () => client.status(id),
                                (value) => value.state !== "quoted",
                                Math.max(90_000, row.expiresAt * 1000 - Date.now() + 10_000),
                            );
                        }
                        if (state.state === "locking") {
                            state = await poll(
                                `owned submission ${id} reconciles`,
                                () => client.status(id),
                                (value) => value.state !== "locking",
                            );
                        }
                        if (state.state === "locked" && item.offered) {
                            const tip = await actors.sender.wallet.onchainProvider.getChainTip();
                            if (BigInt(tip.time) >= BigInt(item.offered.quote.params.locktime)) {
                                await poll(
                                    `owned eligible recovery ${id}`,
                                    () => client.status(id),
                                    (value) => value.state === "recovered",
                                    120_000,
                                );
                                return;
                            }
                            const spendConfig = {
                                arkdUrl: info.arkdUrl,
                                network: arkInfo.network,
                                serverUnrollScript: hex.encode(unroll.script),
                            };
                            const lockup = item.locked?.lockup.outpoint;
                            const renewed =
                                lockup !== undefined &&
                                (state.outpoint!.txid !== lockup.txid ||
                                    state.outpoint!.vout !== lockup.vout);
                            // A renewed covenant is refunded where the feed places it, not through
                            // the client's re-bind a scenario may be testing.
                            const transfer = renewed
                                ? await renewedCovenant(id, item.offered.request, spendConfig)
                                : (item.locked?.transfer ??
                                  (await client.verifyTransfer(
                                      item.offered.verified,
                                      { txid: state.outpoint!.txid, outpoint: state.outpoint! },
                                      spendConfig,
                                  )));
                            const spare = (
                                await actors.sender.wallet.getSpendableVtxos({
                                    withRecoverable: false,
                                })
                            ).find(
                                (candidate: ExtendedVirtualCoin) =>
                                    candidate.value > 0 && !candidate.assets?.length,
                            );
                            if (!spare)
                                throw new Error(`owned refund ${id}: no sats-only sender coin`);
                            const txid = await client.refund(
                                transfer,
                                actors.sender.identity,
                                walletInputOf(spare, actors.sender.identity),
                            );
                            const final = await poll(
                                `owned refund ${id}`,
                                () => client.status(id),
                                (value) => value.state === "refunded",
                            );
                            expect(final.spentTxid).toBe(txid);
                        } else if (state.state === "recovering") {
                            await poll(
                                `owned recovery ${id} completes`,
                                () => client.status(id),
                                (value) => value.state === "recovered",
                            );
                        }
                    },
                );
                const rows = (await admin("advances")).advances.filter((item: any) =>
                    owned.has(item.id),
                );
                expect(
                    rows.filter((item: any) =>
                        ["quoted", "locking", "locked", "recovering"].includes(item.state),
                    ),
                ).toEqual([]);
                const payouts = ownedPayoutOutpoints(rows);
                if (payouts.length)
                    await poll(
                        "owned payout receipts collected before scenario release",
                        async () => {
                            const result = await live.indexer.getVtxos({ outpoints: payouts });
                            const status = await admin("status");
                            return { coins: result.vtxos, proceeds: status.readiness.proceeds };
                        },
                        ({ coins, proceeds }) =>
                            coins.length === payouts.length &&
                            coins.every(
                                (coin) =>
                                    coin.script === `5120${info.operatorKey}` &&
                                    (BigInt(coin.value) >= BigInt(info.dust) ||
                                        (coin.isSpent &&
                                            /^[a-f0-9]{64}$/.test(coin.settledBy ?? ""))),
                            ) &&
                            proceeds.state === "idle" &&
                            proceeds.blocker === null,
                        120_000,
                    );
            } finally {
                try {
                    await disposeActorWallets(actors);
                } finally {
                    globalThis.fetch = originalFetch;
                }
            }
        }),
    };
    await admin("policy", {
        paused: false,
        locktimeMarginSeconds: 86400,
        maxOutstandingSats: "10000000",
        maxConcurrentAdvances: 20,
        // A bitcoin transfer's payment is its sender sats, so a positive sats
        // fare has nothing to come out of and the operator refuses the quote.
        assetRules: [null, { txid: hex.encode(assetId.txid), groupIndex: assetId.groupIndex }].map(
            (id) => ({
                assetId: id,
                enabled: true,
                fares: [
                    {
                        id: "sats",
                        currency: { kind: "sats" },
                        pricing: { kind: "flat", units: id ? "330" : "0" },
                    },
                ],
                claim: "either",
                maxTopupSats: null,
            }),
        ),
    });
    globalThis.fetch = routeProviderFetch(originalFetch, [[info.arkdUrl, arkdUrl]]);
    await ready();
    return live;
}
export type Live = Awaited<ReturnType<typeof openLive>>;

export async function sizedSender(live: Live, withAsset = false) {
    const sender = live.actors.sender;
    const txid = await sender.wallet.send({
        address: await sender.wallet.getAddress(),
        amount: 1000,
        ...(withAsset ? { assets: [{ assetId: live.fixture.asset.assetId, amount: 100n }] } : {}),
    });
    return poll(
        "exact 1000-sat sender funding",
        async () => {
            const coins = await sender.wallet.getSpendableVtxos({ withRecoverable: false });
            return coins.filter(
                (coin: ExtendedVirtualCoin) =>
                    coin.txid === txid &&
                    coin.value === 1000 &&
                    (withAsset
                        ? coin.assets?.some(
                              (item) =>
                                  item.assetId === live.fixture.asset.assetId &&
                                  item.amount === 100n,
                          )
                        : !coin.assets?.length),
            );
        },
        (coins) => coins.length === 1,
    ).then((coins) => coins[0] as ExtendedVirtualCoin);
}

export const SDK_REGTEST_FLOOR = 6000n;

const treeExpiry = async (update?: string): Promise<string> => {
    const response = await fetch(
        `${required("TAXI_E2E_ARKD_ADMIN_URL")}/v1/admin/settings`,
        update === undefined
            ? undefined
            : {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ settings: { vtxoTreeExpiry: update } }),
              },
    );
    const body = await response.json().catch(() => null);
    if (!response.ok)
        throw new Error(`arkd settings: HTTP ${response.status} ${JSON.stringify(body)}`);
    return update ?? String(body?.settings?.vtxoTreeExpiry ?? body?.settings?.vtxo_tree_expiry);
};

export const lifeOf = (coin: VirtualCoin) => {
    const createdAt = BigInt(Math.floor(coin.createdAt.getTime() / 1000));
    const expiresAt = BigInt(coin.expiresAt!.getTime() / 1000);
    // renewalDue's own arithmetic: due once the expiry is half the coin's life away.
    return { createdAt, expiresAt, dueAt: expiresAt - (expiresAt - createdAt) / 2n };
};

const collectorIdle = (proceeds: { state: string; jobId: unknown; blocker: unknown }) =>
    proceeds.state === "idle" && proceeds.jobId === null && proceeds.blocker === null;

/** The Taxi's own SDK refuses a batch under its regtest floor, and a proceeds job that meets one
 * keeps working at it — retrying the plan, or dropping it and planning again — so the short tree
 * waits for a whole reconcile interval without a job. */
async function collectorSettled(evidence: Record<string, any>) {
    const { config } = await admin("config");
    const interval = Number(
        config.find((entry: { key: string }) => entry.key === "reconcileIntervalMs")?.value,
    );
    expect(interval, "the Taxi's reconcile interval").toBeGreaterThan(0);
    const started = Date.now();
    const jobs = new Set<string>();
    let since: number | undefined;
    await poll(
        "the Taxi's proceeds collector goes a reconcile interval without a job",
        async () => (await admin("status")).readiness.proceeds,
        (proceeds) => {
            if (proceeds.jobId) jobs.add(proceeds.jobId);
            since = collectorIdle(proceeds) ? (since ?? Date.now()) : undefined;
            return since !== undefined && Date.now() - since > interval;
        },
        120_000,
    );
    evidence.collectorSettled = { waitedMs: Date.now() - started, jobs: [...jobs] };
}

export async function settleOnShortTree(
    live: Live,
    coin: ExtendedVirtualCoin,
    evidence: Record<string, any>,
    tree: string,
) {
    const original = await treeExpiry();
    expect(original).toMatch(/^\d+$/);
    await collectorSettled(evidence);
    const seed = JSON.parse(readFileSync(required("TAXI_E2E_SECRET_FILE"), "utf8")).sender;
    const attempts: Record<string, unknown>[] = [];
    evidence.shortBatches = attempts;
    let short: Record<string, any> | undefined;
    let minted: ExtendedVirtualCoin | undefined;
    try {
        await treeExpiry(tree);
        expect(await treeExpiry()).toBe(tree);
        // Created on the short tree: a wallet pins any tree arkd advertises when it is made.
        short = await createActorWallets(
            { sender: seed },
            {
                arkdUrl: required("TAXI_E2E_ARKD_URL"),
                esploraUrl: required("ARKADE_ESPLORA_URL"),
                minBatchExpirySeconds: 512n,
            },
        );
        const { wallet } = short!.sender;
        const address = await wallet.getAddress();
        let input: ExtendedVirtualCoin = (await poll(
            "the short-tree wallet sees the sender coin",
            async () =>
                (await wallet.getSpendableVtxos()).find(
                    (c: ExtendedVirtualCoin) => c.txid === coin.txid && c.vout === coin.vout,
                ),
            (found) => found !== undefined,
        ))!;
        // arkd fixes a round's tree when its registration opens, so a settlement can land in a
        // round opened before the switch; the round after that settlement cannot have been.
        for (let attempt = 1; attempt <= 3 && !minted; attempt++) {
            const commitment: string = await settleWithin(
                wallet,
                { inputs: [input], outputs: [{ address, amount: BigInt(coin.value) }] },
                120_000,
                `short-tree attempt ${attempt}`,
            );
            const next: ExtendedVirtualCoin = (await poll(
                `the coin settlement ${commitment} minted`,
                async () =>
                    (await wallet.getSpendableVtxos()).find((c: ExtendedVirtualCoin) =>
                        c.commitmentTxIds?.includes(commitment),
                    ),
                (found) => found?.expiresAt !== undefined,
            ))!;
            const life = lifeOf(next);
            attempts.push({ commitment, txid: next.txid, vout: next.vout, ...life });
            if (life.expiresAt - life.createdAt < SDK_REGTEST_FLOOR) minted = next;
            else input = next;
        }
    } finally {
        await treeExpiry(original);
        if (short) await disposeActorWallets(short);
    }
    evidence.tree = { original, short: tree, restored: await treeExpiry() };
    expect(evidence.tree.restored).toBe(original);
    expect(minted, "no settlement minted on the short tree; see shortBatches").toBeDefined();
    // A round keeps the tree it opened with; outlast any opened before the restore.
    const { sessionDuration } = await new RestArkProvider(required("TAXI_E2E_ARKD_URL")).getInfo();
    await sleep(Number(sessionDuration) * 1000);
    const proceeds = (await admin("status")).readiness.proceeds;
    expect(
        collectorIdle(proceeds),
        `the Taxi's collector met the short tree: ${JSON.stringify(proceeds)}`,
    ).toBe(true);
    const own = (await poll(
        "the sender's own wallet sees the short-tree coin",
        async () =>
            (await live.actors.sender.wallet.getSpendableVtxos({ withRecoverable: false })).find(
                (c) => c.txid === minted!.txid && c.vout === minted!.vout,
            ),
        (found) => found !== undefined,
    ))!;
    evidence.senderCoin = { txid: own.txid, vout: own.vout, ...lifeOf(own) };
    return own;
}

export async function quoteFor(
    live: Live,
    receiverName: string,
    coin: ExtendedVirtualCoin,
    withAsset = false,
    omitAssetUnits = false,
    claimMode?: "recycle" | "purchase",
    paymentSats?: bigint,
) {
    const preparedAt = Math.floor(Date.now() / 1000);
    // Taxi always fronts one whole dust unit; a bitcoin payment rides beside it.
    const topup = 330n;
    if (!withAsset) paymentSats ??= 329n;
    const fareUnits = withAsset ? 330n : 0n;
    const senderInputs = [fundingOf(coin)];
    const receiver = live.actors[receiverName];
    const destination = ArkAddress.decode(await receiver.wallet.getAddress());
    const receiverKey = destination.vtxoTaprootKey;
    const senderKey = await live.actors.sender.identity.xOnlyPublicKey();
    const request = {
        senderInputs,
        senderKey,
        receiverKey,
        senderSats: 1000n,
        ...(withAsset ? { assetId: live.assetId } : {}),
        ...(withAsset && !omitAssetUnits ? { assetUnits: 100n } : {}),
        ...(claimMode ? { claimMode } : {}),
        ...(paymentSats !== undefined ? { paymentSats } : {}),
    };
    await ready(preparedAt);
    const quote = await preEffectRequest(() => live.client.requestQuote(request), {
        quote: true,
        readyUrl: `${required("TAXI_E2E_BASE_URL")}/ready`,
        expiresAt: Date.now() / 1000 + 10,
        onFailure: admissionFailure("/v1/transfers"),
        timing: admissionTiming("quote"),
    }).catch(async (error) => {
        await boundary("quote-refusal").catch(() => undefined);
        throw error;
    });
    live.owned.set(quote.transferId, {});
    const args: VerifyQuoteArgs = {
        quote,
        info: live.info,
        expect: {
            receiverKey,
            senderKey,
            ...(withAsset ? { assetId: live.assetId } : {}),
            maxTopupSats: topup,
            maxFare: { currency: "sats", units: fareUnits },
            minLocktime: 1n,
            ...(claimMode ? { claimMode } : {}),
            ...(paymentSats !== undefined ? { paymentSats } : {}),
        },
        trustedServerKey: hexToBytes(live.info.serverKey, "serverKey"),
        vtxoMinAmount: BigInt(live.info.vtxoMinAmount),
        hrp: "tark",
        senderInputs,
        senderSats: 1000n,
        trustedServerUnrollScript: live.unroll.script,
        ...(withAsset && !omitAssetUnits ? { assetUnits: 100n } : {}),
    };
    expect(quote.params.dust).toBe("330");
    expect(quote.params.topup).toBe(topup.toString());
    expect(quote.fare).toEqual({ currency: "sats", units: fareUnits.toString() });
    // The covenant disables the leaf its mode did not choose, and an unasked
    // `either` rule resolves to recycle, so the mode is chosen before signing.
    expect(quote.params.claimMode).toBe(claimMode ?? "recycle");
    const verified = verifyQuote(args);
    const offered = { quote, args, verified, destination: destination.pkScript, request };
    live.owned.get(quote.transferId)!.offered = offered;
    return offered;
}

export async function lock(live: Live, offered: Awaited<ReturnType<typeof quoteFor>>) {
    const result = await submitWithReadiness(
        live.client,
        offered.verified,
        live.actors.sender.identity,
        {
            readyUrl: `${required("TAXI_E2E_BASE_URL")}/ready`,
            onFailure: admissionFailure("/v1/transfers/:id/lockup"),
            timing: admissionTiming("lockup"),
        },
    ).catch(async (error) => {
        await boundary("lockup-refusal").catch(() => undefined);
        throw error;
    });
    return observeLock(live, offered, result);
}

export async function observeLock(
    live: Live,
    offered: Awaited<ReturnType<typeof quoteFor>>,
    result?: { txid: string; outpoint: { txid: string; vout: number } },
) {
    const status = await poll(
        "observed locked covenant",
        () => live.client.status(offered.quote.transferId),
        (value) => value.state === "locked",
    );
    const lockup = result ?? { txid: status.outpoint!.txid, outpoint: status.outpoint! };
    expect(status.outpoint).toEqual(lockup.outpoint);
    const transfer = await live.client.verifyTransfer(offered.verified, lockup, live.config);
    const ledger = await admin("status");
    expect(BigInt(ledger.exposure.outstandingSats)).toBeGreaterThanOrEqual(1n);
    const locked = { ...offered, lockup, transfer };
    live.owned.get(offered.quote.transferId)!.locked = locked;
    return locked;
}
export type Locked = Awaited<ReturnType<typeof lock>>;

export async function transaction(live: Live, txid: string) {
    return poll(
        "indexed transaction",
        async () => {
            const response = await live.indexer.getVirtualTxs([txid]);
            return response.txs.map((tx) => Transaction.fromPSBT(base64.decode(tx)));
        },
        (txs) => txs.length === 1 && txs[0].id === txid,
    ).then((txs) => txs[0]);
}

export async function terminal(live: Live, locked: Locked, state: string, txid: string) {
    const status = await poll(
        `observed ${state}`,
        () => live.client.status(locked.quote.transferId),
        (value) => value.state === state,
    );
    expect(status.spentTxid).toBe(txid);
    expect(status.outpoint).toEqual(locked.lockup.outpoint);
    const { vtxos } = await live.indexer.getVtxos({ outpoints: [locked.lockup.outpoint] });
    expect(vtxos).toHaveLength(1);
    expect(vtxos[0].isSpent).toBe(true);
    const tx = await transaction(live, txid);
    const checkpoint = await transaction(live, hex.encode(tx.getInput(0).txid!));
    expect(hex.encode(checkpoint.getInput(0).txid!)).toBe(locked.lockup.outpoint.txid);
    expect(checkpoint.getInput(0).index).toBe(locked.lockup.outpoint.vout);
    const ledger = await admin("advances");
    const row = ledger.advances.find((item: any) => item.id === locked.quote.transferId);
    expect(row.state).toBe(state);
    expect(row.spentTxid).toBe(txid);
    return { tx, checkpoint, row };
}

export const expectReceipt = (tx: Transaction, index: number, sats: bigint, ownerKey: string) => {
    const output = tx.getOutput(index);
    expect(output.amount).toBe(sats);
    expect(hex.encode(output.script!)).toBe(`${sats < 330n ? "6a20" : "5120"}${ownerKey}`);
};

export const assetOutputs = (tx: Transaction, assetId: string) => {
    const packet = Extension.fromTx(tx).getAssetPacket()!;
    expect(packet.groups).toHaveLength(1);
    expect(packet.groups[0]!.assetId!.toString()).toBe(assetId);
    return packet.groups[0]!.outputs.map((output) => [output.vout, output.amount]);
};

/** A clean sats coin for `name`, sent from the asset holder's wallet. */
export async function freshCoin(live: Live, name: string, amount: number) {
    const actor = live.actors[name];
    const txid = await live.actors.receiverWithAsset.wallet.send({
        address: await actor.wallet.getAddress(),
        amount,
    });
    return poll(
        `fresh ${amount}-sat coin for ${name}`,
        async () =>
            (await actor.wallet.getSpendableVtxos({ withRecoverable: false })).find(
                (coin) => coin.txid === txid && coin.value === amount && !coin.assets?.length,
            ),
        (coin) => coin !== undefined,
        120_000,
    ).then((coin) => coin!);
}

export async function claimFromFeed(
    live: Live,
    transferId: string,
    receiverAddress: string,
    assetId: { txid: Uint8Array; groupIndex: number },
    assetUnits: bigint,
) {
    const claim = await poll(
        "claim feed serves the locked covenant",
        async () =>
            (await live.client.listClaims({ receiverAddresses: [receiverAddress] })).claims.find(
                (item) => item.transferId === transferId && item.state === "locked",
            ),
        (item) => item !== undefined,
    ).then((item) => item!);
    const transfer = await live.client.verifyIncomingClaim(
        claim,
        {
            receiverAddress,
            assetId,
            assetUnits,
            claimMode: "recycle",
            recoveryRecipient: "receiver",
        },
        {
            serverKey: hex.decode(live.info.serverKey),
            operatorKey: hex.decode(live.info.operatorKey),
            vtxoMinAmount: BigInt(live.info.vtxoMinAmount),
            hrp: "tark",
        },
        live.config,
    );
    return { claim, transfer };
}

export async function recycleWith(
    live: Live,
    transfer: CovenantTransfer,
    coin: ExtendedVirtualCoin,
    destination: Uint8Array,
) {
    return live.client.recycle(
        transfer,
        {
            input: {
                txid: coin.txid,
                vout: coin.vout,
                value: BigInt(coin.value),
                tapTree: coin.tapTree,
                tapLeafScript: coin.forfeitTapLeafScript,
            },
            expiry: fundingOf(coin).expiry,
            identity: live.actors.receiverSats.identity,
        },
        destination,
    );
}

export async function jumpPast(locktime: bigint) {
    execFileSync(
        process.execPath,
        [required("ARKADE_REGTEST_CLI"), "rpc", "setmocktime", String(locktime + 1n)],
        { stdio: "pipe", timeout: 30_000 },
    );
    await mineBlocks(11);
}

/** A failed scenario must not hand the next one an active advance: a bound fill
 * stays `locking` until it expires, past the fixture's 90s wait. */
export async function releaseBound(live: Live, id: string, unlock: () => Promise<unknown>) {
    let { state } = await live.client.status(id);
    if (state === "locking") {
        const row = (await admin("advances")).advances.find((item: any) => item.id === id);
        if (!row)
            throw new Error(
                `bound advance ${id} (receive quote ${id}) reports locking but is missing from /admin/api/advances`,
            );
        state = (
            await poll(
                `bound fill ${id} settles or expires`,
                () => live.client.status(id),
                (value) => value.state !== "locking",
                Math.max(90_000, row.expiresAt * 1000 - Date.now() + 30_000),
            )
        ).state;
    }
    if (state === "locked") await unlock();
    await poll(
        `bound advance ${id} leaves the active states`,
        () => live.client.status(id),
        (value) => !["locking", "locked", "recovering"].includes(value.state),
        120_000,
    );
}

const docker = (args: string[]) => {
    const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 << 20 });
    if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
    return { stdout: result.stdout, stderr: result.stderr };
};

/** What the run's own Taxi container logged about one advance's renewals. */
export const keeperLog = async (advanceId: string) => {
    const project = required("TAXI_E2E_PROJECT");
    const logs: string = await captureOwnedTaxiLogs({
        container: `${project}-taxi`,
        project,
        inspect: async (name: string) =>
            docker([
                "inspect",
                "--format",
                '{{index .Config.Labels "dev.arkade-taxi.e2e-project"}}',
                name,
            ]).stdout,
        readLogs: async (name: string) => docker(taxiLogArgs(name)),
    });
    const entries = logs.split("\n").flatMap((line) => {
        try {
            return [JSON.parse(line.slice(line.indexOf("{")))];
        } catch {
            return [];
        }
    });
    const of = (msg: string) => entries.filter((e) => e.msg === msg && e.advanceId === advanceId);
    return { renewed: of("covenant renewed"), failed: of("covenant renewal failed") };
};
