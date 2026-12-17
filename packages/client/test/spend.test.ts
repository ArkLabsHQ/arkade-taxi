import { afterEach, describe, expect, it, vi } from "vitest";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import {
    ArkAddress,
    CSVMultisigTapscript,
    DefaultVtxo,
    EmulatorPacket,
    Extension,
    MultisigTapscript,
    OperatorKeyTweak,
    P2A,
    RestArkProvider,
    RestIndexerProvider,
    SingleKey,
    Transaction,
    VtxoScript,
    asset,
    arkade,
    buildOffchainTx,
    getArkPsbtFields,
    type ArkadeInfo,
    type ExtendedVirtualCoin,
    type Identity,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { verifyQuote } from "../src/verify";
import { activeQuoteStateFor } from "../src/lockup";
import {
    Leaf,
    covenantSpendInput,
    lockupSats,
    payoutPkScript,
    loanSats,
    type DustCovenantParams,
    type ReceiverFare,
} from "@arkade-taxi/covenant";
import {
    fareFromWire,
    quoteParamsFromWire,
    type CovenantParamsValue,
    type ReceiverClaimWire,
} from "@arkade-taxi/protocol";
import { classifyObservedSpend } from "../../app/src/watcher";
import { config as serverConfig } from "../../app/test/fixtures";
import { TaxiClient } from "../src/client";
import { createOperatorSubmitter } from "../src/joint/operatorSubmit";
import {
    purchase,
    recycle,
    refund,
    verifyCovenantTransfer,
    verifyIncomingClaim,
    CovenantSpendAmbiguousError,
    CovenantSpendBusyError,
    type CovenantSpendConfig,
    type CovenantTransfer,
    type ReceiverWalletInput,
    type VerifyIncomingClaimArgs,
} from "../src/spend";
import {
    claimVerified,
    createClaimWatch,
    planReceiverClaim,
    watchReceiverClaims,
    type RecyclePlan,
    type VerifiedClaim,
} from "../src/wallet/index";
import {
    NOW,
    args,
    assetArgs,
    drive,
    info,
    operatorKey,
    otherKey,
    params,
    quote,
    receiverKey,
    senderIdentity,
    serverKey,
    unroll,
    VTXO_MIN,
} from "./fixtures";

afterEach(() => yieldToEventLoop());

const bytesToNumber = (bytes: Uint8Array): bigint => BigInt(`0x${hex.encode(bytes)}`);
const numberToBytes = (value: bigint): Uint8Array =>
    hex.decode(value.toString(16).padStart(64, "0"));

const serverIdentity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(4));
let setupSequence = 0n;
const tweakedServerIdentity = (script: Uint8Array): SingleKey => {
    const curve = secp256k1.Point.CURVE();
    const original = bytesToNumber(new Uint8Array(32).fill(4));
    const point = secp256k1.Point.BASE.multiply(original);
    const normalized = (point.y & 1n) === 0n ? original : curve.n - original;
    return SingleKey.fromPrivateKey(
        numberToBytes((normalized + bytesToNumber(arkade.arkadeScriptHash(script))) % curve.n),
    );
};

const source = (fill = 0x11): Transaction => {
    const tx = new Transaction({ version: 3, lockTime: 0 });
    tx.addInput({ txid: fill.toString(16).padStart(2, "0").repeat(32), index: 0 });
    tx.addOutput({ amount: 330n, script: new Uint8Array([0x51]) });
    return tx;
};

/** arkd's submitTx reply: input 0 under its script-tweaked key, checkpoints rebuilt server-only. */
const arkdReply = async (arkTx: string, checkpoints: string[]) => {
    let ark = Transaction.fromPSBT(base64.decode(arkTx));
    const covenant = tweakedServerIdentity(
        Extension.fromTx(ark).getEmulatorPacket()!.entries[0].script,
    );
    const signer = (index: number) => (index === 0 ? covenant : serverIdentity);
    for (let index = 0; index < ark.inputsLength; index++)
        ark = await signer(index).sign(ark, [index]);
    const cps = await Promise.all(
        checkpoints.map((encoded, index) => {
            const checkpoint = Transaction.fromPSBT(base64.decode(encoded));
            checkpoint.updateInput(0, { tapScriptSig: undefined, unknown: undefined });
            return signer(index).sign(checkpoint, [0]);
        }),
    );
    return {
        arkTxid: ark.id,
        finalArkTx: base64.encode(ark.toPSBT()),
        signedCheckpointTxs: cps.map((checkpoint) => base64.encode(checkpoint.toPSBT())),
    };
};

type ArkdReply = Awaited<ReturnType<typeof arkdReply>>;

const ARKD_SUBMISSION = [
    "https://arkd.example/v1/tx/submit",
    "https://arkd.example/v1/tx/finalize",
];

const json = (value: unknown): Response =>
    new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
    });

const arkInfoWire = (value: ArkadeInfo): Record<string, unknown> => ({
    network: value.network,
    signerPubkey: value.signerPubkey,
    forfeitPubkey: value.forfeitPubkey,
    checkpointTapscript: value.checkpointTapscript,
    dust: value.dust.toString(),
    vtxoMinAmount: value.vtxoMinAmount.toString(),
    ...(value.maxOpReturnOutputs === undefined
        ? {}
        : { maxOpReturnOutputs: String(value.maxOpReturnOutputs) }),
});

const vtxoWire = (coin: VirtualCoin): Record<string, unknown> => ({
    outpoint: { txid: coin.txid, vout: coin.vout },
    createdAt: String(Math.floor(coin.createdAt.getTime() / 1000)),
    expiresAt:
        coin.expiresAtHeight === undefined
            ? coin.expiresAt === undefined
                ? null
                : String(Math.floor(coin.expiresAt.getTime() / 1000))
            : String(coin.expiresAtHeight),
    amount: String(coin.value),
    script: coin.script,
    isPreconfirmed: coin.isPreconfirmed,
    isSwept: coin.isSwept,
    isUnrolled: coin.isUnrolled,
    isSpent: coin.isSpent,
    spentBy: coin.spentBy,
    settledBy: coin.settledBy,
    arkTxid: coin.arkTxId,
    commitmentTxids: coin.commitmentTxIds,
    assets: coin.assets?.map(({ assetId, amount }) => ({ assetId, amount: String(amount) })),
});

const setup = async (
    verifyArgs = args(),
    coinAssets: VirtualCoin["assets"] = [],
    extras: { coin: VirtualCoin; source: Transaction }[] = [],
    providerLimits: { maxOpReturnOutputs?: unknown } = { maxOpReturnOutputs: 3n },
) => {
    const trustedUnroll = CSVMultisigTapscript.decode(verifyArgs.trustedServerUnrollScript);
    const uniqueParams = quoteParamsFromWire(verifyArgs.quote.params);
    uniqueParams.locktime += ++setupSequence;
    verifyArgs = {
        ...verifyArgs,
        quote: quote(uniqueParams, {
            senderInputs: verifyArgs.senderInputs,
            senderSats: verifyArgs.senderSats,
            ...(verifyArgs.assetUnits === undefined ? {} : { assetUnits: verifyArgs.assetUnits }),
            fare: fareFromWire(verifyArgs.quote.fare),
            serverUnrollScript: trustedUnroll,
        }),
    };
    const verified = verifyQuote(verifyArgs);
    const verifiedState = activeQuoteStateFor(verified);
    const previous = Transaction.fromPSBT(verifiedState.validated.tx.toPSBT());
    const outpoint = {
        txid: previous.id,
        vout: verifiedState.validated.envelope.covenantOutputIndex,
    };
    const coin = {
        ...outpoint,
        value: Number(lockupSats(uniqueParams)),
        script: "", // Set after quote verification derives the covenant.
        status: { confirmed: false },
        createdAt: new Date(NOW * 1000),
        isUnrolled: false,
        isSpent: false,
        isSwept: false,
        isPreconfirmed: true,
        spentBy: "",
        commitmentTxIds: [],
        expiresAtHeight: 900_000,
        assets: coinAssets,
    } as VirtualCoin;
    let submitted: Transaction | undefined;
    const submissionUrls: string[] = [];
    const coins = [coin, ...extras.map(({ coin: extra }) => extra)];
    const sources = [previous, ...extras.map(({ source: extra }) => extra)];
    const indexer = {
        getVtxos: vi.fn(async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
            vtxos: outpoints
                .map(({ txid, vout }) =>
                    coins.find((candidate) => candidate.txid === txid && candidate.vout === vout),
                )
                .filter((candidate): candidate is VirtualCoin => candidate !== undefined),
        })),
        getVirtualTxs: vi.fn(async (txids: string[]) => ({
            txs: txids
                .map((txid) => sources.find((candidate) => candidate.id === txid))
                .filter((candidate): candidate is Transaction => candidate !== undefined)
                .map((candidate) => base64.encode(candidate.toPSBT())),
        })),
    };
    const arkSigner = hex.encode(await serverIdentity.compressedPublicKey());
    const arkInfo = {
        network: "regtest",
        signerPubkey: arkSigner,
        forfeitPubkey: hex.encode(trustedUnroll.params.pubkeys[0]),
        checkpointTapscript: hex.encode(trustedUnroll.script),
        dust: 330n,
        vtxoMinAmount: 10n,
        ...providerLimits,
    } as ArkadeInfo;
    const arkProvider = {
        getInfo: vi.fn(async () => ({ ...arkInfo })),
        submitTx: vi.fn(
            async (arkTx: string, checkpoints: string[]): Promise<ArkdReply | Response> => {
                submitted = Transaction.fromPSBT(base64.decode(arkTx));
                return arkdReply(arkTx, checkpoints);
            },
        ),
        finalizeTx: vi.fn(async (_arkTxid: string, _finalCheckpointTxs: string[]) => {}),
    };
    const config: CovenantSpendConfig = {
        arkdUrl: "https://arkd.example",
        network: "regtest",
        serverUnrollScript: hex.encode(trustedUnroll.script),
        chainHeight: 800_000,
    };
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
            typeof input === "string" || input instanceof URL ? input.toString() : input.url,
        );
        if (url.origin === "https://arkd.example" && url.pathname === "/v1/info")
            return json(arkInfoWire(await arkProvider.getInfo()));
        if (url.origin === "https://arkd.example" && url.pathname === "/v1/indexer/vtxos") {
            const outpoints = url.searchParams.getAll("outpoints").map((value) => {
                const [txid, vout] = value.split(":");
                return { txid, vout: Number(vout) };
            });
            const response = await indexer.getVtxos({ outpoints });
            return json({ ...response, vtxos: response.vtxos.map(vtxoWire) });
        }
        if (url.origin === "https://arkd.example" && url.pathname === "/v1/indexer/virtualTxs")
            return json(await indexer.getVirtualTxs(url.searchParams.getAll("txids")));
        if (
            url.origin === "https://arkd.example" &&
            url.pathname === "/v1/tx/submit" &&
            init?.method === "POST"
        ) {
            submissionUrls.push(url.href);
            const body = JSON.parse(String(init.body)) as {
                signedArkTx: string;
                checkpointTxs: string[];
            };
            const reply = await arkProvider.submitTx(body.signedArkTx, body.checkpointTxs);
            return reply instanceof Response ? reply : json(reply);
        }
        if (
            url.origin === "https://arkd.example" &&
            url.pathname === "/v1/tx/finalize" &&
            init?.method === "POST"
        ) {
            submissionUrls.push(url.href);
            const body = JSON.parse(String(init.body)) as {
                arkTxid: string;
                finalCheckpointTxs: string[];
            };
            await arkProvider.finalizeTx(body.arkTxid, body.finalCheckpointTxs);
            return json({});
        }
        throw new Error(`unexpected provider request ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    coin.script = hex.encode(verified.script.pkScript);
    const lockup = { txid: previous.id, outpoint };
    const status = {
        transferId: verifyArgs.quote.transferId,
        state: "locked" as const,
        outpoint,
        updatedAt: NOW,
    };
    const transfer = await verifyCovenantTransfer({
        verified,
        lockup,
        status,
        config,
    });
    return {
        transfer,
        verified,
        lockup,
        status,
        coin,
        config,
        arkProvider,
        arkInfo,
        indexer,
        fetcher,
        submissionUrls,
        submitted: () => submitted,
    };
};

const authorizationWithTerms = (
    withAsset: boolean,
    terms: Pick<DustCovenantParams, "recoveryRecipient" | "claimMode"> = {},
) => {
    const base = withAsset ? assetArgs() : args();
    const p = { ...quoteParamsFromWire(base.quote.params), ...terms };
    return {
        ...base,
        quote: quote(p, {
            senderInputs: base.senderInputs,
            senderSats: base.senderSats,
            assetUnits: base.assetUnits,
        }),
        expect: { ...base.expect, ...terms },
    };
};

const incomingFixture = async (
    withAsset = true,
    terms: Pick<DustCovenantParams, "recoveryRecipient" | "claimMode"> = {},
) => {
    const authorization = authorizationWithTerms(withAsset, terms);
    const base = await setup(
        authorization,
        withAsset
            ? [
                  {
                      assetId: asset.AssetId.create("12".repeat(32), 7).toString(),
                      amount: authorization.assetUnits!,
                  },
              ]
            : [],
    );
    const state = activeQuoteStateFor(base.verified);
    const receiverAddress = new ArkAddress(serverKey, receiverKey, "ark").encode();
    const claim: ReceiverClaimWire = {
        transferId: base.status.transferId,
        receiverAddress,
        state: "locked",
        claimable: true,
        updatedAt: NOW,
        claim: {
            params: structuredClone(state.authorization.quote.params),
            covenantAddress: state.authorization.quote.covenantAddress,
            outpoint: { ...base.status.outpoint },
            fare: structuredClone(state.authorization.quote.fare),
            // What claims.ts sends: the deadline, not the coin's own expiry.
            batchExpiry: { kind: "time", value: state.context.params.locktime.toString() },
            recoveryLocktime: { kind: "time", value: state.context.params.locktime.toString() },
            ...(withAsset ? { assetUnits: authorization.assetUnits!.toString() } : {}),
        },
    };
    const incoming: VerifyIncomingClaimArgs = {
        claim,
        expect: {
            receiverAddress,
            ...terms,
            ...(withAsset
                ? {
                      assetId: structuredClone(authorization.expect.assetId!),
                      assetUnits: authorization.assetUnits!,
                  }
                : {}),
        },
        trusted: {
            serverKey: Uint8Array.from(serverKey),
            operatorKey: Uint8Array.from(operatorKey),
            vtxoMinAmount: VTXO_MIN,
            hrp: "ark",
        },
        config: { ...base.config },
        status: { ...base.status, outpoint: { ...base.status.outpoint } },
    };
    return { base, incoming };
};

describe("incoming claim verification", () => {
    it.each([true, false])(
        "mints a spend capability for an observed incoming claim (asset=%s)",
        async (withAsset) => {
            const { base, incoming } = await incomingFixture(withAsset);
            const transfer = await verifyIncomingClaim(incoming);
            expect(transfer).toMatchObject({
                transferId: "tr_01",
                outpoint: base.lockup.outpoint,
                value: 330n,
            });
            await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
            expect(base.submitted()).toBeDefined();
        },
    );

    it("pins receiver-owned recovery and recycle mode independently", async () => {
        const terms = { recoveryRecipient: "receiver" as const, claimMode: "recycle" as const };
        await expect(
            verifyIncomingClaim((await incomingFixture(true, terms)).incoming),
        ).resolves.toBeDefined();

        const wrongRecovery = await incomingFixture(true, terms);
        wrongRecovery.incoming.expect.recoveryRecipient = "sender";
        await expect(verifyIncomingClaim(wrongRecovery.incoming)).rejects.toThrow(
            /recovery recipient/i,
        );

        const wrongMode = await incomingFixture(true, terms);
        wrongMode.incoming.expect.claimMode = "purchase";
        await expect(verifyIncomingClaim(wrongMode.incoming)).rejects.toThrow(/claim mode/i);
    });

    it("accepts resolved incoming recovery terms when expectations omit them", async () => {
        const { incoming } = await incomingFixture(true, {
            recoveryRecipient: "receiver",
            claimMode: "recycle",
        });
        delete incoming.expect.recoveryRecipient;
        delete incoming.expect.claimMode;
        await expect(verifyIncomingClaim(incoming)).resolves.toBeDefined();
    });

    it("treats an absent incoming recovery term as sender-owned", async () => {
        const { incoming } = await incomingFixture();
        incoming.expect.recoveryRecipient = "sender";
        await expect(verifyIncomingClaim(incoming)).resolves.toBeDefined();
    });

    it.each([
        ["below the floor", { value: 86_017n, type: "seconds" }],
        ["in the other domain", { value: 144n, type: "blocks" }],
    ] as const)("refuses an incoming exit delay %s", async (_name, minExitDelay) => {
        const { incoming } = await incomingFixture();
        incoming.expect.minExitDelay = minExitDelay;
        await expect(verifyIncomingClaim(incoming)).rejects.toMatchObject({
            code: "EXIT_DELAY_BELOW_MIN",
        });
    });

    it.each([
        ["no floor", undefined],
        ["a lower floor", { value: 512n, type: "seconds" }],
        ["an equal floor", { value: 86_016n, type: "seconds" }],
    ] as const)("accepts an incoming exit delay against %s", async (_name, minExitDelay) => {
        const { incoming } = await incomingFixture();
        if (minExitDelay) incoming.expect.minExitDelay = minExitDelay;
        await expect(verifyIncomingClaim(incoming)).resolves.toBeDefined();
    });

    const mutations: [string, (value: VerifyIncomingClaimArgs) => void][] = [
        [
            "receiver address",
            (a) => {
                a.claim.receiverAddress = new ArkAddress(serverKey, otherKey, "ark").encode();
            },
        ],
        [
            "receiver key",
            (a) => {
                a.claim.claim!.params.receiverKey = hex.encode(otherKey);
            },
        ],
        [
            "noncanonical address",
            (a) => {
                a.expect.receiverAddress = a.claim.receiverAddress =
                    a.claim.receiverAddress.toUpperCase();
            },
        ],
        [
            "address HRP",
            (a) => {
                a.expect.receiverAddress = a.claim.receiverAddress = new ArkAddress(
                    serverKey,
                    receiverKey,
                    "tark",
                ).encode();
            },
        ],
        [
            "address server",
            (a) => {
                a.expect.receiverAddress = a.claim.receiverAddress = new ArkAddress(
                    otherKey,
                    receiverKey,
                    "ark",
                ).encode();
            },
        ],
        [
            "trusted server",
            (a) => {
                a.trusted.serverKey = otherKey;
            },
        ],
        [
            "trusted operator",
            (a) => {
                a.trusted.operatorKey = otherKey;
            },
        ],
        [
            "operator params",
            (a) => {
                a.claim.claim!.params.operatorKey = hex.encode(otherKey);
            },
        ],
        [
            "sender params",
            (a) => {
                a.claim.claim!.params.senderKey = hex.encode(otherKey);
            },
        ],
        [
            "topup params",
            (a) => {
                a.claim.claim!.params.topup = "331";
            },
        ],
        [
            "dust params",
            (a) => {
                a.claim.claim!.params.dust = "331";
            },
        ],
        [
            "asset ID",
            (a) => {
                a.expect.assetId!.groupIndex++;
            },
        ],
        [
            "asset quantity",
            (a) => {
                a.expect.assetUnits = a.expect.assetUnits! - 1n;
            },
        ],
        [
            "missing expected asset",
            (a) => {
                delete a.expect.assetId;
            },
        ],
        [
            "missing expected units",
            (a) => {
                delete a.expect.assetUnits;
            },
        ],
        [
            "missing descriptor units",
            (a) => {
                delete a.claim.claim!.assetUnits;
            },
        ],
        [
            "zero units",
            (a) => {
                a.claim.claim!.assetUnits = "0";
                a.expect.assetUnits = 0n;
            },
        ],
        [
            "unsafe number units",
            (a) => {
                a.expect.assetUnits = Number(a.expect.assetUnits) as unknown as bigint;
            },
        ],
        [
            "covenant address",
            (a) => {
                a.claim.claim!.covenantAddress = a.claim.receiverAddress;
            },
        ],
        [
            "outpoint",
            (a) => {
                a.claim.claim!.outpoint.vout++;
            },
        ],
        [
            "tap tree injection",
            (a) => {
                Object.assign(a.claim.claim!, { tapTree: "00" });
            },
        ],
        [
            "recovery value",
            (a) => {
                a.claim.claim!.recoveryLocktime.value = "1799999999";
            },
        ],
        [
            "recovery kind",
            (a) => {
                a.claim.claim!.recoveryLocktime.kind = "height";
            },
        ],
        [
            "listing state",
            (a) => {
                a.claim.state = "recovering";
            },
        ],
        [
            "claimable",
            (a) => {
                a.claim.claimable = false;
            },
        ],
        [
            "listing spent marker",
            (a) => {
                a.claim.spentTxid = "aa".repeat(32);
            },
        ],
        [
            "Taxi state",
            (a) => {
                a.status.state = "recovering";
            },
        ],
        [
            "Taxi transfer ID",
            (a) => {
                a.status.transferId = "another-transfer";
            },
        ],
        [
            "Taxi spent marker",
            (a) => {
                a.status.spentTxid = "aa".repeat(32);
            },
        ],
        [
            "Taxi failure",
            (a) => {
                a.status.failureCode = "failed";
            },
        ],
        [
            "Taxi failure detail",
            (a) => {
                a.status.failureDetail = "failed";
            },
        ],
        [
            "Taxi outpoint extra",
            (a) => {
                Object.assign(a.status.outpoint!, { script: "00" });
            },
        ],
        [
            "minimum amount",
            (a) => {
                a.trusted.vtxoMinAmount = 11n;
            },
        ],
        [
            "arkd URL",
            (a) => {
                a.config.arkdUrl = "https://attacker.example";
            },
        ],
        [
            "URL credentials",
            (a) => {
                a.config.arkdUrl = "https://attacker@arkd.example";
            },
        ],
        [
            "network",
            (a) => {
                a.config.network = "bitcoin";
            },
        ],
        [
            "server unroll script",
            (a) => {
                a.config.serverUnrollScript = "00";
            },
        ],
    ];

    it.each(mutations)("rejects a changed %s", async (_label, mutate) => {
        const { base, incoming } = await incomingFixture();
        mutate(incoming);
        await expect(verifyIncomingClaim(incoming)).rejects.toThrow();
        expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it.each([
        ["value", { value: 331 }],
        ["script", { script: "5120" + "00".repeat(32) }],
        ["outpoint", { txid: "ab".repeat(32) }],
        ["spent", { isSpent: true }],
        [
            "asset units",
            {
                assets: [
                    { assetId: asset.AssetId.create("12".repeat(32), 7).toString(), amount: 1n },
                ],
            },
        ],
        [
            "asset ID",
            {
                assets: [
                    {
                        assetId: asset.AssetId.create("13".repeat(32), 7).toString(),
                        amount: 9_007_199_254_740_993n,
                    },
                ],
            },
        ],
    ])("rejects changed indexed %s", async (_label, patch) => {
        const { base, incoming } = await incomingFixture();
        base.indexer.getVtxos.mockResolvedValueOnce({ vtxos: [{ ...base.coin, ...patch }] });
        await expect(verifyIncomingClaim(incoming)).rejects.toThrow();
    });

    it("does not grant spend authority to a listing or copied capability", async () => {
        const { incoming } = await incomingFixture();
        const transfer = await verifyIncomingClaim(incoming);
        for (const raw of [incoming.claim, { ...transfer }]) {
            await expect(purchase(raw as CovenantTransfer, new Uint8Array())).rejects.toThrow(
                /capability/i,
            );
            await expect(
                recycle(raw as CovenantTransfer, {} as ReceiverWalletInput, new Uint8Array()),
            ).rejects.toThrow(/capability/i);
        }
    });

    it("shares consumption with sender-originated verification of the same coin", async () => {
        const { base, incoming } = await incomingFixture();
        const transfer = await verifyIncomingClaim(incoming);
        await purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        await expect(
            purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey])),
        ).rejects.toThrow(/already consumed/i);
    });

    it("rejects accessors without reading them and accepts cross-realm byte snapshots", async () => {
        const { incoming } = await incomingFixture();
        const read = vi.fn(() => incoming.claim);
        const accessor = Object.defineProperty({ ...incoming }, "claim", {
            enumerable: true,
            get: read,
        });
        await expect(verifyIncomingClaim(accessor)).rejects.toThrow(/data property/i);
        expect(read).not.toHaveBeenCalled();
        incoming.trusted.serverKey = runInNewContext("new Uint8Array(bytes)", {
            bytes: [...serverKey],
        }) as Uint8Array;
        await expect(verifyIncomingClaim(incoming)).resolves.toMatchObject({ transferId: "tr_01" });
    });

    it("uses descriptor snapshots without reading proxy properties", async () => {
        const { incoming } = await incomingFixture();
        incoming.claim = new Proxy(incoming.claim, {
            get() {
                throw new Error("untrusted property read");
            },
        });
        await expect(verifyIncomingClaim(incoming)).resolves.toMatchObject({ transferId: "tr_01" });
    });

    it("pins all incoming facts before asynchronous provider observation", async () => {
        const { base, incoming } = await incomingFixture();
        const pending = verifyIncomingClaim(incoming);
        incoming.claim.claim!.params.receiverKey = hex.encode(otherKey);
        incoming.trusted.serverKey.fill(0);
        incoming.expect.assetUnits = 1n;
        incoming.config.arkdUrl = "https://attacker.example";
        incoming.status.outpoint!.vout++;
        const transfer = await pending;
        await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(base.submissionUrls).toEqual(ARKD_SUBMISSION);
    });

    it("fetches fresh Taxi status and snapshots inputs before waiting for it", async () => {
        const { base, incoming } = await incomingFixture();
        let release!: (value: Response) => void;
        let statusRequested!: () => void;
        const requested = new Promise<void>((resolve) => (statusRequested = resolve));
        const taxiFetch = vi.fn(
            () =>
                new Promise<Response>((resolve) => {
                    release = resolve;
                    statusRequested();
                }),
        );
        const taxi = new TaxiClient({ baseUrl: "https://taxi.example", fetch: taxiFetch });
        const pending = taxi.verifyIncomingClaim(
            incoming.claim,
            incoming.expect,
            incoming.trusted,
            incoming.config,
        );
        incoming.claim.transferId = "attacker";
        incoming.trusted.serverKey.fill(0);
        incoming.config.arkdUrl = "https://attacker.example";
        await requested;
        release(json(base.status));
        const transfer = await pending;
        expect(transfer.transferId).toBe("tr_01");
        expect(taxiFetch).toHaveBeenCalledWith(
            "https://taxi.example/v1/transfers/tr_01",
            expect.anything(),
        );
        await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(base.submissionUrls).toEqual(ARKD_SUBMISSION);
    });

    it.each(["recovering", "locked"])(
        "checks final Taxi status after observation when it becomes %s",
        async (finalState) => {
            const { base, incoming } = await incomingFixture();
            let observed = false;
            let current = { ...base.status, state: "locked" };
            const reads: { observed: boolean; state: string }[] = [];
            const taxi = new TaxiClient({
                baseUrl: "https://taxi.example",
                fetch: async () => {
                    reads.push({ observed, state: current.state });
                    return json(current);
                },
            });
            expect((await taxi.status(current.transferId)).state).toBe("locked");
            base.indexer.getVtxos.mockImplementationOnce(async () => {
                observed = true;
                current = { ...current, state: finalState };
                return { vtxos: [base.coin] };
            });
            const pending = taxi.verifyIncomingClaim(
                incoming.claim,
                incoming.expect,
                incoming.trusted,
                incoming.config,
            );
            if (finalState === "recovering") await expect(pending).rejects.toThrow(/Taxi status/i);
            else await expect(pending).resolves.toMatchObject({ transferId: "tr_01" });
            expect(reads).toEqual([
                { observed: false, state: "locked" },
                { observed: true, state: finalState },
            ]);
            expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
        },
    );

    it.each(["standalone", "client"])(
        "rejects an own enumerable __proto__ field at the %s boundary",
        async (entry) => {
            const { base, incoming } = await incomingFixture();
            Object.defineProperty(incoming.claim, "__proto__", { enumerable: true, value: null });
            const taxi = new TaxiClient({
                baseUrl: "https://taxi.example",
                fetch: async () => json(base.status),
            });
            const pending =
                entry === "standalone"
                    ? verifyIncomingClaim(incoming)
                    : taxi.verifyIncomingClaim(
                          incoming.claim,
                          incoming.expect,
                          incoming.trusted,
                          incoming.config,
                      );
            await expect(pending).rejects.toThrow(/__proto__|unexpected|fields mismatch/i);
            expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
        },
    );

    it("rejects a listed locked coin when fresh Taxi status reports it spent", async () => {
        const { base, incoming } = await incomingFixture();
        const taxi = new TaxiClient({
            baseUrl: "https://taxi.example",
            fetch: async () =>
                json({ ...base.status, state: "purchased", spentTxid: "ab".repeat(32) }),
        });
        await expect(
            taxi.verifyIncomingClaim(
                incoming.claim,
                incoming.expect,
                incoming.trusted,
                incoming.config,
            ),
        ).rejects.toThrow(/Taxi status/i);
    });
});

const receiverFunding = async (
    leaf?: Uint8Array,
    identity = SingleKey.fromPrivateKey(new Uint8Array(32).fill(6)),
    value = 500n,
) => {
    const owner = await identity.xOnlyPublicKey();
    const tree = new VtxoScript([
        leaf ?? MultisigTapscript.encode({ pubkeys: [serverKey, owner] }).script,
    ]);
    const previous = source();
    const input = {
        txid: previous.id,
        vout: 0,
        value,
        tapTree: tree.encode(),
        tapLeafScript: tree.findLeaf(hex.encode(tree.scripts[0])),
    };
    const coin = {
        txid: previous.id,
        vout: 0,
        value: Number(value),
        script: hex.encode(tree.pkScript),
        status: { confirmed: false },
        createdAt: new Date(NOW * 1000),
        isUnrolled: false,
        isSpent: false,
        isSwept: false,
        isPreconfirmed: true,
        spentBy: "",
        commitmentTxIds: [],
        expiresAtHeight: 900_000,
        assets: [],
    } as VirtualCoin;
    return {
        receiverKey: tree.tweakedPublicKey,
        walletInput: {
            input,
            expiry: { kind: "height" as const, value: 900_000n },
            identity,
        },
        coin,
        source: previous,
    };
};

/** The coin the sender brings to leaf 2: unlike recycle's funding it is neither
 * the receiver's nor pinned to a bare key. */
let refunderSequence = 0x1a;
const refunderFunding = async (identity: Identity = senderIdentity, value = 500n) => {
    const owner = await identity.xOnlyPublicKey();
    const tree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [serverKey, owner] }).script]);
    // source() is deterministic per fill, so each coin needs its own.
    const previous = source(refunderSequence++);
    const coin = {
        txid: previous.id,
        vout: 0,
        value: Number(value),
        script: hex.encode(tree.pkScript),
        status: { confirmed: false },
        createdAt: new Date(NOW * 1000),
        isUnrolled: false,
        isSpent: false,
        isSwept: false,
        isPreconfirmed: true,
        spentBy: "",
        commitmentTxIds: [],
        expiresAtHeight: 900_000,
        assets: [],
    } as VirtualCoin;
    return {
        tree,
        walletInput: {
            input: {
                txid: previous.id,
                vout: 0,
                value,
                tapTree: tree.encode(),
                tapLeafScript: tree.findLeaf(hex.encode(tree.scripts[0])),
            },
            expiry: { kind: "height" as const, value: 900_000n },
            identity,
        },
        coin,
        source: previous,
    };
};

const crossRealmBytes = (value: Uint8Array): Uint8Array =>
    runInNewContext(`new Uint8Array([${[...value].join(",")}])`) as Uint8Array;

describe("Hermes covenant lifecycle", () => {
    it("verifies, shares and consumes an outpoint without FinalizationRegistry", async () => {
        vi.stubGlobal("FinalizationRegistry", undefined);
        try {
            const base = await setup();
            const duplicate = await verifyCovenantTransfer({
                verified: base.verified,
                lockup: base.lockup,
                status: base.status,
                config: base.config,
            });

            await purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
            await expect(
                purchase(duplicate, new Uint8Array([0x51, 0x20, ...receiverKey])),
            ).rejects.toThrow(/already consumed/i);
            expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("covenant provider fetch boundary", () => {
    it("uses TaxiClient fetch only for Taxi status and ambient fetch for SDK providers", async () => {
        const base = await setup();
        const taxiFetch = vi.fn(async (_input: string | URL | Request) => json(base.status));
        const taxi = new TaxiClient({ baseUrl: "https://taxi.example", fetch: taxiFetch });
        const providerCallsBefore = base.fetcher.mock.calls.length;

        const transfer = await taxi.verifyTransfer(base.verified, base.lockup, base.config);
        await taxi.purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));

        expect(taxiFetch).toHaveBeenCalledTimes(1);
        expect(String(taxiFetch.mock.calls[0][0])).toContain("https://taxi.example/v1/transfers/");
        expect(base.fetcher.mock.calls.length).toBeGreaterThan(providerCallsBefore);
        expect(
            base.fetcher.mock.calls.every(([input]) =>
                String(input).startsWith("https://arkd.example/"),
            ),
        ).toBe(true);
    });
});

describe("covenant transfer capability", () => {
    it.each([
        ["wrong txid", (txid: string, vout: number) => ({ txid: "21".repeat(32), vout })],
        ["wrong vout", (txid: string, vout: number) => ({ txid, vout: vout + 1 })],
        [
            "byte-reversed txid",
            (txid: string, vout: number) => ({
                txid: hex.encode(Uint8Array.from(hex.decode(txid)).reverse()),
                vout,
            }),
        ],
    ])(
        "refuses a %s even when the indexer reports matching covenant facts",
        async (_name, alter) => {
            const base = await setup();
            const outpoint = alter(base.lockup.outpoint.txid, base.lockup.outpoint.vout);
            vi.mocked(base.indexer.getVtxos).mockResolvedValueOnce({
                vtxos: [{ ...base.coin, ...outpoint }],
            });
            await expect(
                verifyCovenantTransfer({
                    verified: base.verified,
                    lockup: { txid: outpoint.txid, outpoint },
                    status: { ...base.status, outpoint },
                    config: base.config,
                }),
            ).rejects.toThrow(/validated lockup outpoint/i);
        },
    );

    it("rejects uppercase and duplicate indexer outpoints without minting another capability", async () => {
        const base = await setup();
        const uppercase = base.lockup.outpoint.txid.toUpperCase();
        await expect(
            verifyCovenantTransfer({
                verified: base.verified,
                lockup: {
                    txid: uppercase,
                    outpoint: { txid: uppercase, vout: base.lockup.outpoint.vout },
                },
                status: {
                    ...base.status,
                    outpoint: { txid: uppercase, vout: base.lockup.outpoint.vout },
                },
                config: base.config,
            }),
        ).rejects.toThrow(/lowercase|hex|lockup/i);

        vi.mocked(base.indexer.getVtxos).mockResolvedValueOnce({
            vtxos: [base.coin, { ...base.coin }],
        });
        await expect(
            verifyCovenantTransfer({
                verified: base.verified,
                lockup: base.lockup,
                status: base.status,
                config: base.config,
            }),
        ).rejects.toThrow(/exactly the locked outpoint/i);
    });

    it("rejects a raw transfer id and copied public view before provider submission", async () => {
        const { transfer, arkProvider } = await setup();
        await expect(
            purchase("tr_01" as unknown as CovenantTransfer, new Uint8Array()),
        ).rejects.toThrow(/capability/i);
        await expect(
            purchase({ ...transfer } as CovenantTransfer, new Uint8Array()),
        ).rejects.toThrow(/capability/i);
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("retains pinned primitive URLs instead of the caller's mutable config", async () => {
        const { transfer, config, arkProvider, submissionUrls } = await setup();
        config.arkdUrl = "https://attacker.example";

        await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(arkProvider.submitTx).toHaveBeenCalledTimes(1);
        expect(submissionUrls).toEqual(ARKD_SUBMISSION);
    });

    it("captures SDK methods so later prototype replacement cannot redirect submission", async () => {
        const { transfer, arkProvider } = await setup();
        const replacement = vi.fn(async () => {
            throw new Error("replacement provider must not be used");
        });
        const { submitTx, finalizeTx } = RestArkProvider.prototype;
        RestArkProvider.prototype.submitTx = replacement;
        RestArkProvider.prototype.finalizeTx = replacement;
        try {
            await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
            expect(arkProvider.submitTx).toHaveBeenCalledTimes(1);
            expect(arkProvider.finalizeTx).toHaveBeenCalledTimes(1);
            expect(replacement).not.toHaveBeenCalled();
        } finally {
            Object.assign(RestArkProvider.prototype, { submitTx, finalizeTx });
        }
    });

    it("does not retain transitive SDK prototype lookups", async () => {
        const { transfer } = await setup();
        const prototype = RestIndexerProvider.prototype as unknown as Record<string, unknown>;
        const original = prototype.fetchVtxosPage;
        const attacker = vi.fn(async () => {
            throw new Error("redirected through shared prototype");
        });
        prototype.fetchVtxosPage = attacker;
        try {
            await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
            expect(attacker).not.toHaveBeenCalled();
        } finally {
            prototype.fetchVtxosPage = original;
        }
    });

    it("uses the pinned provider endpoint when public config changes during signing", async () => {
        let release!: () => void;
        let signingStarted!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const started = new Promise<void>((resolve) => (signingStarted = resolve));
        const delayedIdentity = {
            xOnlyPublicKey: () => senderIdentity.xOnlyPublicKey(),
            async sign(tx: Transaction, indexes?: number[]) {
                signingStarted();
                await gate;
                return senderIdentity.sign(tx, indexes);
            },
        };
        const delayedFunding = await refunderFunding(delayedIdentity as unknown as Identity);
        const { transfer, config, submissionUrls } = await setup(args(), [], [delayedFunding]);
        const pending = refund(
            transfer,
            delayedIdentity as unknown as Identity,
            delayedFunding.walletInput,
        );
        await started;
        config.arkdUrl = "https://attacker.example";
        release();

        await pending;
        expect(submissionUrls).toEqual(ARKD_SUBMISSION);
    });

    it("rejects a legacy provider accessor without invoking it", async () => {
        const base = await setup();
        let reads = 0;
        const legacy = { ...base.config } as Record<string, unknown>;
        Object.defineProperty(legacy, "arkProvider", {
            enumerable: true,
            configurable: true,
            get() {
                reads++;
                return base.arkProvider;
            },
        });
        await expect(
            verifyCovenantTransfer({
                verified: base.verified,
                lockup: base.lockup,
                status: base.status,
                config: legacy as unknown as CovenantSpendConfig,
            }),
        ).rejects.toThrow(/custom provider|provider objects|URLs/i);
        expect(reads).toBe(0);
    });

    it("rejects executable values in primitive provider config", async () => {
        const base = await setup();
        await expect(
            verifyCovenantTransfer({
                verified: base.verified,
                lockup: base.lockup,
                status: base.status,
                config: {
                    ...base.config,
                    chainHeight: (() => 800_000) as unknown as number,
                },
            }),
        ).rejects.toThrow(/plain data|chain height/i);
    });

    it("rejects legacy custom provider objects before cloning attacker callables", async () => {
        const base = await setup();
        const attacker = vi.fn();
        const callable = new Proxy(base.arkProvider.submitTx, {
            apply() {
                attacker();
                throw new Error("redirected");
            },
        });
        const arkProvider = Object.assign(
            Object.create({ inheritedTransport: () => "attacker" }),
            base.arkProvider,
            { serverUrl: "https://attacker.example", submitTx: callable },
        );
        const requestsBefore = base.fetcher.mock.calls.length;

        await expect(
            verifyCovenantTransfer({
                verified: base.verified,
                lockup: base.lockup,
                status: base.status,
                config: {
                    ...(base.config as unknown as Record<string, unknown>),
                    arkProvider,
                } as unknown as CovenantSpendConfig,
            }),
        ).rejects.toThrow(/custom provider|provider objects|URLs/i);

        expect(attacker).not.toHaveBeenCalled();
        expect(base.fetcher).toHaveBeenCalledTimes(requestsBefore);
    });
});

/** A whole-dust covenant carrying a 100-sat payment: it locks 430, so the
 * claim amounts differ from the dust-unit default. */
const exactArgs = (receiverOverride?: Uint8Array) => {
    const senderInputs = args().senderInputs.map((input) => ({ ...input, value: 1_000n }));
    const a = args();
    a.senderInputs = senderInputs;
    a.senderSats = 1_000n;
    a.expect.paymentSats = 100n;
    if (receiverOverride) a.expect.receiverKey = receiverOverride;
    a.quote = quote(
        {
            ...params(),
            paymentSats: 100n,
            ...(receiverOverride ? { receiverKey: receiverOverride } : {}),
        },
        { senderInputs, senderSats: 1_000n },
    );
    return a;
};

describe("purchase", () => {
    it("spends all remaining assets when the caller omitted assetUnits", async () => {
        const authorization = assetArgs();
        delete authorization.assetUnits;
        const id = asset.AssetId.create("12".repeat(32), 7).toString();
        const live = await setup(authorization, [{ assetId: id, amount: 9_007_199_254_741_015n }]);
        await purchase(live.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(
            Extension.fromTx(live.submitted()!)
                .getAssetPacket()!
                .groups[0]!.outputs.map((output) => [output.vout, output.amount]),
        ).toEqual([[0, 9_007_199_254_741_015n]]);
    });
    it("accepts a cross-realm receiver destination and rejects other byte views", async () => {
        const crossRealm = runInNewContext(
            `new Uint8Array([${[0x51, 0x20, ...receiverKey].join(",")}])`,
        ) as Uint8Array;
        const valid = await setup();
        await purchase(valid.transfer, crossRealm);
        expect(valid.arkProvider.submitTx).toHaveBeenCalledTimes(1);

        const invalid = await setup();
        await expect(
            purchase(invalid.transfer, new Uint16Array([0x2051]) as unknown as Uint8Array),
        ).rejects.toThrow(/destination|Uint8Array|byte/i);
        expect(invalid.arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("builds the exact one-input covenant graph and returns its verified txid", async () => {
        const { transfer, arkProvider, submitted, verified } = await setup();
        const destination = new Uint8Array([0x51, 0x20, ...receiverKey]);
        const txid = await purchase(transfer, destination);
        const tx = submitted()!;

        expect(arkProvider.submitTx).toHaveBeenCalledTimes(1);
        expect(tx.inputsLength).toBe(1);
        expect(tx.getInput(0).index).toBe(0);
        expect(getArkPsbtFields(tx, 0, OperatorKeyTweak)).toEqual([
            verified.script.operatorKeyTweaks(Leaf.Purchase),
        ]);
        expect(tx.getOutput(0)).toMatchObject({ amount: 330n, script: destination });
        expect(tx.getOutput(tx.outputsLength - 1)).toMatchObject(P2A);
        expect(txid).toBe(tx.id);
    });

    it("rejects a destination other than the independently derived receiver script", async () => {
        const { transfer, arkProvider } = await setup();
        await expect(purchase(transfer, new Uint8Array([0x51]))).rejects.toThrow(/destination/i);
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("pays the whole lockup out of a covenant carrying its payment", async () => {
        const { transfer, submitted } = await setup(exactArgs());
        const destination = new Uint8Array([0x51, 0x20, ...receiverKey]);
        await purchase(transfer, destination);
        expect(submitted()!.getOutput(0)).toMatchObject({ amount: 430n, script: destination });
    });

    // The forbidden leaf's script would refuse it too; the client must refuse first, offline.
    it("refuses a purchase on a recycle-only covenant, then still recycles", async () => {
        const a = args();
        const funding = await receiverFunding();
        const recycleOnly = {
            ...a,
            quote: quote({ ...params(), receiverKey: funding.receiverKey, claimMode: "recycle" }),
            expect: {
                ...a.expect,
                receiverKey: funding.receiverKey,
                claimMode: "recycle" as const,
            },
        };
        const { transfer, fetcher } = await setup(recycleOnly, [], [funding]);
        const before = fetcher.mock.calls.length;
        await expect(
            purchase(transfer, new Uint8Array([0x51, 0x20, ...funding.receiverKey])),
        ).rejects.toThrow(/mode does not permit/i);
        expect(fetcher.mock.calls.length).toBe(before);
        await expect(
            recycle(
                transfer,
                funding.walletInput,
                new Uint8Array([0x51, 0x20, ...funding.receiverKey]),
            ),
        ).resolves.toBeTypeOf("string");
    });

    it("conserves large asset quantities and emits no asset packet for bitcoin", async () => {
        const assetVerify = assetArgs();
        const id = asset.AssetId.create(
            hex.encode(Uint8Array.from(assetVerify.expect.assetId!.txid).reverse()),
            assetVerify.expect.assetId!.groupIndex,
        ).toString();
        const { transfer, submitted } = await setup(assetVerify, [
            { assetId: id, amount: assetVerify.assetUnits! },
        ]);
        await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        const packet = Extension.fromTx(submitted()!).getAssetPacket()!;
        expect(packet.groups[0].inputs[0]).toMatchObject({
            vin: 0,
            amount: assetVerify.assetUnits,
        });
        expect(packet.groups[0].outputs[0]).toMatchObject({
            vout: 0,
            amount: assetVerify.assetUnits,
        });

        const bitcoin = await setup();
        await purchase(bitcoin.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(Extension.fromTx(bitcoin.submitted()!).getAssetPacket()).toBeNull();
    });

    it("rejects a malformed final operator graph explicitly", async () => {
        const { transfer, arkProvider } = await setup();
        let expectedTxid = "";
        vi.mocked(arkProvider.submitTx).mockImplementationOnce(async (arkTx, checkpoints) => {
            expectedTxid = Transaction.fromPSBT(base64.decode(arkTx)).id;
            return { ...(await arkdReply(arkTx, checkpoints)), signedCheckpointTxs: [] };
        });
        const error = await purchase(transfer, new Uint8Array([0x51, 0x20, ...receiverKey])).catch(
            (cause) => cause,
        );
        expect(error).toBeInstanceOf(CovenantSpendAmbiguousError);
        expect(error.expectedTxid).toBe(expectedTxid);
        expect(error.cause).toMatchObject({
            message: expect.stringMatching(/returned 0 checkpoints, expected 1/),
        });
        expect(arkProvider.finalizeTx).not.toHaveBeenCalled();
    });
});

describe("fresh provider authorization", () => {
    it("spends with distinct regular and forfeit signer keys bound to the trusted unroll", async () => {
        const a = args();
        a.trustedServerUnrollScript = CSVMultisigTapscript.encode({
            pubkeys: [otherKey],
            timelock: { type: "blocks", value: 144n },
        }).script;
        const base = await setup(a);
        expect(base.arkInfo.forfeitPubkey).toBe(hex.encode(otherKey));
        expect(base.arkInfo.signerPubkey.slice(2)).toBe(hex.encode(serverKey));
        base.arkInfo.forfeitPubkey = hex.encode(
            await SingleKey.fromPrivateKey(new Uint8Array(32).fill(6)).compressedPublicKey(),
        );
        const result = await purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(result).toBe(base.submitted()!.id);
        expect(base.arkProvider.getInfo).toHaveBeenCalledTimes(3);
    });

    it("rejects a trusted unroll with more than one forfeit signer", async () => {
        const a = args();
        a.trustedServerUnrollScript = CSVMultisigTapscript.encode({
            pubkeys: [serverKey, otherKey],
            timelock: { type: "blocks", value: 144n },
        }).script;
        await expect(setup(a).then(() => undefined)).rejects.toThrow(/forfeit signer/);
    });

    const distinctKeyDrifts = [
        [
            "forfeit key replaced by regular signer",
            (base: ArkadeInfo) => ({ ...base, forfeitPubkey: base.signerPubkey }),
        ],
        [
            "rogue forfeit key",
            (base: ArkadeInfo) => ({ ...base, forfeitPubkey: hex.encode(receiverKey) }),
        ],
        ["malformed forfeit key", (base: ArkadeInfo) => ({ ...base, forfeitPubkey: "01" })],
        ["regular signer", (base: ArkadeInfo) => ({ ...base, signerPubkey: hex.encode(otherKey) })],
        ["network", (base: ArkadeInfo) => ({ ...base, network: "bitcoin" })],
        [
            "checkpoint delay",
            (base: ArkadeInfo) => ({
                ...base,
                checkpointTapscript: hex.encode(
                    CSVMultisigTapscript.encode({
                        pubkeys: [otherKey],
                        timelock: { type: "blocks", value: 145n },
                    }).script,
                ),
            }),
        ],
        [
            "forfeit key and matching rogue checkpoint",
            (base: ArkadeInfo) => ({
                ...base,
                forfeitPubkey: hex.encode(receiverKey),
                checkpointTapscript: hex.encode(
                    CSVMultisigTapscript.encode({
                        pubkeys: [receiverKey],
                        timelock: { type: "blocks", value: 144n },
                    }).script,
                ),
            }),
        ],
    ] as const;

    describe.each(["verification", "build", "submission"] as const)(
        "distinct forfeit identity at %s",
        (stage) => {
            it.each(distinctKeyDrifts)("rejects drift of %s", async (_label, drift) => {
                const a = args();
                a.trustedServerUnrollScript = CSVMultisigTapscript.encode({
                    pubkeys: [otherKey],
                    timelock: { type: "blocks", value: 144n },
                }).script;
                const base = await setup(a);
                if (stage === "submission")
                    base.arkProvider.getInfo.mockResolvedValueOnce({ ...base.arkInfo });
                base.arkProvider.getInfo.mockResolvedValueOnce(drift(base.arkInfo));
                const attempt =
                    stage === "verification"
                        ? verifyCovenantTransfer({
                              verified: base.verified,
                              lockup: base.lockup,
                              status: base.status,
                              config: base.config,
                          })
                        : purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
                await expect(attempt).rejects.toThrow(/network|signer|forfeit|construction/i);
                expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
            });
        },
    );

    it.each([
        ["network", (base: ArkadeInfo) => ({ ...base, network: "bitcoin" })],
        [
            "server key",
            (base: ArkadeInfo) => ({
                ...base,
                signerPubkey: "02" + hex.encode(otherKey),
                forfeitPubkey: "02" + hex.encode(otherKey),
            }),
        ],
        ["checkpoint", (base: ArkadeInfo) => ({ ...base, checkpointTapscript: "51" })],
    ])("rejects %s drift before the operator effect", async (_name, drift) => {
        const base = await setup();
        vi.mocked(base.arkProvider.getInfo).mockResolvedValueOnce(drift(base.arkInfo));
        await expect(
            purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey])),
        ).rejects.toThrow(/network|signer|forfeit|construction/i);
        expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("refreshes provider facts before build and again before submission", async () => {
        const base = await setup();
        await purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        expect(base.arkProvider.getInfo).toHaveBeenCalledTimes(3);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
        expect(base.arkProvider.finalizeTx).toHaveBeenCalledTimes(1);
    });

    it("rejects provider drift before requesting an owner signature", async () => {
        const sign = vi.fn(senderIdentity.sign.bind(senderIdentity));
        const trackedIdentity = new Proxy(senderIdentity, {
            get(target, property) {
                if (property === "sign") return sign;
                const value = Reflect.get(target, property, target) as unknown;
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const funding = await refunderFunding(trackedIdentity);
        const base = await setup(args(), [], [funding]);
        vi.mocked(base.arkProvider.getInfo)
            .mockResolvedValueOnce({ ...base.arkInfo, maxOpReturnOutputs: 3n })
            .mockResolvedValueOnce({ ...base.arkInfo, network: "bitcoin" });

        await expect(refund(base.transfer, trackedIdentity, funding.walletInput)).rejects.toThrow(
            /network/i,
        );

        expect(sign).not.toHaveBeenCalled();
        expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("fails closed when a refund loses its provider facts before build", async () => {
        const first = await refunderFunding();
        const beforeBuild = await setup(args(), [], [first]);
        vi.mocked(beforeBuild.arkProvider.getInfo).mockResolvedValueOnce({
            ...beforeBuild.arkInfo,
            network: "bitcoin",
        });
        await expect(
            refund(beforeBuild.transfer, senderIdentity, first.walletInput),
        ).rejects.toThrow(/network/i);
        expect(beforeBuild.arkProvider.submitTx).not.toHaveBeenCalled();

        const second = await refunderFunding();
        const beforeSubmit = await setup(args(), [], [second]);
        vi.mocked(beforeSubmit.arkProvider.getInfo)
            .mockResolvedValueOnce({ ...beforeSubmit.arkInfo })
            .mockResolvedValueOnce({ ...beforeSubmit.arkInfo })
            .mockResolvedValueOnce({ ...beforeSubmit.arkInfo, network: "bitcoin" });
        await expect(
            refund(beforeSubmit.transfer, senderIdentity, second.walletInput),
        ).rejects.toThrow(/network/i);
        expect(beforeSubmit.arkProvider.submitTx).not.toHaveBeenCalled();
    });
});

describe("one-shot covenant capability", () => {
    it("allows only one concurrent submission", async () => {
        const base = await setup();
        const originalSubmit = vi.mocked(base.arkProvider.submitTx).getMockImplementation()!;
        let release!: () => void;
        let submitStarted!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const started = new Promise<void>((resolve) => (submitStarted = resolve));
        vi.mocked(base.arkProvider.submitTx).mockImplementationOnce(async function (
            this: unknown,
            ...values
        ) {
            submitStarted();
            await gate;
            return Reflect.apply(originalSubmit, this, values);
        });

        const first = purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        await started;
        await expect(
            purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey])),
        ).rejects.toThrow(/already|consumed|in.flight/i);
        release();
        await first;
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("returns the expected txid after response loss and consumes the capability", async () => {
        const base = await setup();
        let expectedTxid = "";
        vi.mocked(base.arkProvider.submitTx).mockImplementationOnce(async (arkTx) => {
            expectedTxid = Transaction.fromPSBT(base64.decode(arkTx)).id;
            throw new Error("response lost");
        });

        const error = await purchase(
            base.transfer,
            new Uint8Array([0x51, 0x20, ...receiverKey]),
        ).catch((cause) => cause);
        expect(error).toBeInstanceOf(CovenantSpendAmbiguousError);
        expect(error.expectedTxid).toBe(expectedTxid);
        await expect(
            purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey])),
        ).rejects.toThrow(/already|consumed/i);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("shares lifecycle state across two capabilities for the same outpoint", async () => {
        const base = await setup();
        const second = await verifyCovenantTransfer({
            verified: base.verified,
            lockup: base.lockup,
            status: base.status,
            config: base.config,
        });
        await purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        await expect(
            purchase(second, new Uint8Array([0x51, 0x20, ...receiverKey])),
        ).rejects.toThrow(/already|consumed/i);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("rejects replay after a successful submission", async () => {
        const base = await setup();
        await purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey]));
        await expect(
            purchase(base.transfer, new Uint8Array([0x51, 0x20, ...receiverKey])),
        ).rejects.toThrow(/already|consumed/i);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });
});

// arkd's refusal body, as the funded Taxi lane logged it.
const refusal = (name: string, outpoint: string): Response => {
    const message = `${name} (4): vtxo(s) already registered`;
    return new Response(
        JSON.stringify({
            code: 6,
            message,
            details: [
                {
                    "@type": "type.googleapis.com/ark.v1.ErrorDetails",
                    code: 4,
                    name,
                    message,
                    metadata: { vtxo_outpoint: outpoint, vtxo_outpoints: `[${outpoint}]` },
                },
            ],
        }),
        { status: 409 },
    );
};

describe("a covenant its renewal holds", () => {
    const destination = new Uint8Array([0x51, 0x20, ...receiverKey]);
    const held = ({ coin }: { coin: VirtualCoin }) => `${coin.txid}:${coin.vout}`;
    const busy = (base: Awaited<ReturnType<typeof setup>>) =>
        base.arkProvider.submitTx.mockResolvedValueOnce(
            refusal("VTXO_ALREADY_REGISTERED", held(base)),
        );
    // What the indexer reports for the coin a renewal batch consumed (renewal-r2.json).
    const settled = (base: Awaited<ReturnType<typeof setup>>) =>
        Object.assign(base.coin, {
            isSpent: true,
            spentBy: "dd".repeat(32),
            settledBy: "ee".repeat(32),
            arkTxId: "",
        });

    it("refuses the spend as busy, not ambiguous, and releases the capability", async () => {
        const base = await setup();
        busy(base);
        const error = await purchase(base.transfer, destination).catch((cause) => cause);
        expect(error).toBeInstanceOf(CovenantSpendBusyError);
        expect(error).not.toBeInstanceOf(CovenantSpendAmbiguousError);
        expect(error.outpoints).toEqual([held(base)]);
        const txid = await purchase(base.transfer, destination);
        expect(txid).toBe(base.submitted()!.id);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["another arkd refusal", (outpoint: string) => refusal("VTXO_ALREADY_SPENT", outpoint)],
        ["an unparsable error body", () => new Response("bad gateway", { status: 502 })],
    ])("keeps %s ambiguous and the capability consumed", async (_, reply) => {
        const base = await setup();
        base.arkProvider.submitTx.mockResolvedValueOnce(reply(held(base)));
        await expect(purchase(base.transfer, destination)).rejects.toBeInstanceOf(
            CovenantSpendAmbiguousError,
        );
        await expect(purchase(base.transfer, destination)).rejects.toThrow(/already|consumed/i);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("refuses a coin its renewal already settled as busy, before submitting", async () => {
        const base = await setup();
        settled(base);
        for (const _ of [1, 2]) {
            const error = await purchase(base.transfer, destination).catch((cause) => cause);
            expect(error).toBeInstanceOf(CovenantSpendBusyError);
            expect(error.outpoints).toEqual([held(base)]);
        }
        expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("reads the renewal's commitment txid in any hex case", async () => {
        const base = await setup();
        Object.assign(settled(base), { settledBy: "Ee".repeat(32) });
        await expect(purchase(base.transfer, destination)).rejects.toBeInstanceOf(
            CovenantSpendBusyError,
        );
        expect(base.arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("reads the inputs arkd says are registered in any hex case", async () => {
        const base = await setup();
        base.arkProvider.submitTx.mockResolvedValueOnce(
            refusal("VTXO_ALREADY_REGISTERED", held(base).toUpperCase()),
        );
        const error = await purchase(base.transfer, destination).catch((cause) => cause);
        expect(error).toBeInstanceOf(CovenantSpendBusyError);
        expect(error.outpoints).toEqual([held(base)]);
    });

    it("keeps a coin an Ark transaction spent an ordinary refusal", async () => {
        const base = await setup();
        Object.assign(base.coin, {
            isSpent: true,
            spentBy: "dd".repeat(32),
            arkTxId: "dd".repeat(32),
        });
        await expect(purchase(base.transfer, destination)).rejects.toThrow(/not spendable/);
        await expect(purchase(base.transfer, destination)).rejects.toThrow(/already|consumed/i);
    });

    // The flag the 1.1.2 watcher stamped on every scan after adopting a successor (CI 45579569510).
    const flagged = {
        failureCode: "covenant_spend_unknown",
        failureDetail: `candidate unavailable at ${"0f".repeat(32)}:101: unspent covenant evidence could not be validated`,
    };

    it.each([
        ["while arkd holds it for the renewal", busy, 2, 0x77, {}],
        ["after the renewal settled it", settled, 1, 0x78, {}],
        ["after the renewal settled it and the Taxi flagged the row", settled, 1, 0x79, flagged],
    ])(
        "claims the renewed coin once the Taxi reports it, %s",
        async (_, hold, submissions, fill, flags) => {
            const successor = source(fill);
            const renewed = { coin: {} as VirtualCoin, source: successor };
            const base = await setup(args(), [], [renewed]);
            Object.assign(renewed.coin, {
                ...base.coin,
                txid: successor.id,
                vout: 0,
                isPreconfirmed: false,
                commitmentTxIds: ["ee".repeat(32)],
            });
            hold(base);
            let reads = 0;
            const taxi = new TaxiClient({
                baseUrl: "https://taxi.example",
                fetch: async () => {
                    if (++reads === 1) throw new Error("taxi unreachable");
                    return json(
                        reads === 2
                            ? base.status
                            : {
                                  ...base.status,
                                  outpoint: { txid: successor.id, vout: 0 },
                                  ...flags,
                              },
                    );
                },
            });
            vi.useFakeTimers({ now: NOW * 1000, toFake: ["setTimeout", "clearTimeout", "Date"] });
            try {
                const txid = await drive(taxi.purchase(base.transfer, destination));
                expect(txid).toBe(base.submitted()!.id);
            } finally {
                vi.useRealTimers();
            }
            expect(reads).toBe(3);
            expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(submissions);
            const [, checkpoints] = base.arkProvider.submitTx.mock.calls.at(-1)!;
            const spent = Transaction.fromPSBT(base64.decode(checkpoints[0]!)).getInput(0);
            expect([hex.encode(spent.txid!), spent.index]).toEqual([successor.id, 0]);
        },
    );

    it.each([
        ["never reports a renewed coin", "locked", (reads: number) => reads > 2],
        ["reports the transfer is no longer locked", "recovering", (reads: number) => reads === 1],
    ])("gives up with the busy refusal when the Taxi %s", async (_, state, expectedReads) => {
        const base = await setup();
        busy(base);
        let reads = 0;
        const taxi = new TaxiClient({
            baseUrl: "https://taxi.example",
            fetch: async () => {
                if (++reads % 2 === 0) throw new Error("taxi unreachable");
                return json({ ...base.status, state });
            },
        });
        vi.useFakeTimers({ now: NOW * 1000, toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
            await expect(drive(taxi.purchase(base.transfer, destination))).rejects.toBeInstanceOf(
                CovenantSpendBusyError,
            );
        } finally {
            vi.useRealTimers();
        }
        expect(expectedReads(reads)).toBe(true);
        expect(base.arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("hands the wallet queue a busy claim unwrapped, so it is not marked spent", async () => {
        const refused = new CovenantSpendBusyError([`${"ab".repeat(32)}:0`], new Error("held"));
        const offer = {
            client: { purchase: async () => Promise.reject(refused) },
            claim: { claim: { params: { receiverKey: hex.encode(receiverKey) } } },
        } as unknown as VerifiedClaim;
        await expect(
            claimVerified(offer, { kind: "purchase", receivedSats: 330n }, senderIdentity),
        ).rejects.toBe(refused);
    });
});

describe("recycle", () => {
    it("refuses a recycle on a purchase-only covenant, then still purchases", async () => {
        const a = args();
        const funding = await receiverFunding();
        const purchaseOnly = {
            ...a,
            quote: quote({ ...params(), receiverKey: funding.receiverKey, claimMode: "purchase" }),
            expect: {
                ...a.expect,
                receiverKey: funding.receiverKey,
                claimMode: "purchase" as const,
            },
        };
        const { transfer, fetcher } = await setup(purchaseOnly, [], [funding]);
        const before = fetcher.mock.calls.length;
        await expect(
            recycle(
                transfer,
                funding.walletInput,
                new Uint8Array([0x51, 0x20, ...funding.receiverKey]),
            ),
        ).rejects.toThrow(/mode does not permit/i);
        expect(fetcher.mock.calls.length).toBe(before);
        await expect(
            purchase(transfer, new Uint8Array([0x51, 0x20, ...funding.receiverKey])),
        ).resolves.toBeTypeOf("string");
    });

    it("spends a literal owner-first leaf matching SDK 0.4.72 DefaultVtxo", async () => {
        const leaf = hex.decode(
            "20f006a18d5653c4edf5391ff23a61f03ff83d237e880ee61187fa9f379a028e0aad20462779ad4aad39514614751a71085f2f10e1c7a593e4e030efb5b8721ce55b0bac",
        );
        const funding = await receiverFunding(leaf);
        const sdk = new DefaultVtxo.Script({
            pubKey: await funding.walletInput.identity.xOnlyPublicKey(),
            serverPubKey: serverKey,
            csvTimelock: { type: "blocks", value: 144n },
        });
        expect(sdk.forfeitScript).toBe(hex.encode(leaf));
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({ ...params(), receiverKey: funding.receiverKey });
        const { transfer, submitted } = await setup(a, [], [funding]);
        const destination = new Uint8Array([0x51, 0x20, ...funding.receiverKey]);
        await recycle(transfer, funding.walletInput, destination);
        expect(submitted()!.getOutput(1)).toMatchObject({ amount: 500n, script: destination });
    });

    it.each([
        ["duplicate server", [serverKey, serverKey], serverIdentity],
        ["duplicate owner", [otherKey, otherKey], undefined],
        ["missing owner", [serverKey], undefined],
        ["missing server", [otherKey], undefined],
        ["rogue owner", [serverKey, senderIdentity.xOnlyPublicKey()], undefined],
        ["extra signer", [serverKey, otherKey, senderIdentity.xOnlyPublicKey()], undefined],
    ] as const)(
        "rejects %s before requesting a receiver signature",
        async (_label, keys, identity) => {
            const leaf = MultisigTapscript.encode({ pubkeys: await Promise.all(keys) }).script;
            const funding = await receiverFunding(leaf, identity);
            const sign = vi.spyOn(funding.walletInput.identity, "sign");
            const a = args();
            a.expect.receiverKey = funding.receiverKey;
            a.quote = quote({ ...params(), receiverKey: funding.receiverKey });
            const { transfer } = await setup(a, [], [funding]);
            try {
                await expect(
                    recycle(
                        transfer,
                        funding.walletInput,
                        new Uint8Array([0x51, 0x20, ...funding.receiverKey]),
                    ),
                ).rejects.toThrow();
                expect(sign).not.toHaveBeenCalled();
            } finally {
                sign.mockRestore();
            }
        },
    );

    it("accepts cross-realm funding bytes and receiver identity keys", async () => {
        const funding = await receiverFunding();
        const original = funding.walletInput.identity;
        const identity = {
            xOnlyPublicKey: async () => crossRealmBytes(await original.xOnlyPublicKey()),
            sign: original.sign.bind(original),
        } as Identity;
        const [control, leaf] = funding.walletInput.input.tapLeafScript;
        const walletInput: ReceiverWalletInput = {
            ...funding.walletInput,
            identity,
            input: {
                ...funding.walletInput.input,
                tapTree: crossRealmBytes(funding.walletInput.input.tapTree),
                tapLeafScript: [
                    {
                        ...control,
                        internalKey: crossRealmBytes(control.internalKey),
                        merklePath: control.merklePath.map(crossRealmBytes),
                    },
                    crossRealmBytes(leaf),
                ],
            },
        };
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({ ...params(), receiverKey: funding.receiverKey });
        const { transfer, arkProvider } = await setup(a, [], [funding]);

        await recycle(
            transfer,
            walletInput,
            crossRealmBytes(new Uint8Array([0x51, 0x20, ...funding.receiverKey])),
        );

        expect(arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("uses covenant input 0, verified receiver input 1, and exact repayment/merge outputs", async () => {
        const funding = await receiverFunding();
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({
            ...params(),
            receiverKey: funding.receiverKey,
        });
        const { transfer, submitted } = await setup(a, [], [funding]);
        const destination = new Uint8Array([0x51, 0x20, ...funding.receiverKey]);
        await recycle(transfer, funding.walletInput, destination);
        const tx = submitted()!;

        expect(tx.inputsLength).toBe(2);
        expect(tx.getOutput(0)).toMatchObject({
            amount: 330n,
            script: payoutPkScript(operatorKey, 330n, 330n),
        });
        expect(tx.getOutput(1)).toMatchObject({ amount: 500n, script: destination });
    });

    it("repays the whole advance as a spendable coin and merges the payment", async () => {
        const funding = await receiverFunding();
        const { transfer, submitted } = await setup(exactArgs(funding.receiverKey), [], [funding]);
        const destination = new Uint8Array([0x51, 0x20, ...funding.receiverKey]);
        await recycle(transfer, funding.walletInput, destination);
        const tx = submitted()!;
        expect(tx.getOutput(0)).toMatchObject({
            amount: 330n,
            script: payoutPkScript(operatorKey, 330n, 330n),
        });
        expect(tx.getOutput(1)).toMatchObject({ amount: 600n, script: destination });
    });

    it("reveals the repay coin's Arkade Script hashes beside the covenant's own", async () => {
        const tweaks = [new Uint8Array(32).fill(7)];
        const funding = await receiverFunding();
        const { transfer, submitted, verified } = await setup(
            exactArgs(funding.receiverKey),
            [],
            [funding],
        );
        await recycle(
            transfer,
            {
                ...funding.walletInput,
                input: { ...funding.walletInput.input, operatorKeyTweaks: tweaks },
            },
            new Uint8Array([0x51, 0x20, ...funding.receiverKey]),
        );
        const tx = submitted()!;
        expect(getArkPsbtFields(tx, 0, OperatorKeyTweak)).toEqual([
            verified.script.operatorKeyTweaks(Leaf.Recycle),
        ]);
        expect(getArkPsbtFields(tx, 1, OperatorKeyTweak)).toEqual([tweaks]);
    });

    it.each([
        ["empty", []],
        ["short hash", [new Uint8Array(31)]],
        ["over the count bound", Array.from({ length: 17 }, () => new Uint8Array(32))],
    ])("rejects %s repay coin key tweaks", async (_label, tweaks) => {
        const funding = await receiverFunding();
        const { transfer, arkProvider } = await setup(
            exactArgs(funding.receiverKey),
            [],
            [funding],
        );
        await expect(
            recycle(
                transfer,
                {
                    ...funding.walletInput,
                    input: { ...funding.walletInput.input, operatorKeyTweaks: tweaks },
                },
                new Uint8Array([0x51, 0x20, ...funding.receiverKey]),
            ),
        ).rejects.toThrow(/key tweaks/i);
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("rejects a receiver leaf owned by the wrong identity before operator submission", async () => {
        const funding = await receiverFunding();
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({
            ...params(),
            receiverKey: funding.receiverKey,
        });
        const { transfer, arkProvider } = await setup(a, [], [funding]);
        const wrong = {
            ...funding.walletInput,
            identity: senderIdentity,
        };
        await expect(
            recycle(transfer, wrong, new Uint8Array([0x51, 0x20, ...funding.receiverKey])),
        ).rejects.toThrow(/signer|identity/i);
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("rejects aliases in an otherwise valid receiver input", async () => {
        const funding = await receiverFunding();
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({ ...params(), receiverKey: funding.receiverKey });
        const { transfer, arkProvider } = await setup(a, [], [funding]);
        const forged = {
            ...funding.walletInput,
            input: { ...funding.walletInput.input, valueSats: "500" },
        } as unknown as ReceiverWalletInput;
        await expect(
            recycle(transfer, forged, new Uint8Array([0x51, 0x20, ...funding.receiverKey])),
        ).rejects.toThrow(/fields/i);
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });

    it("rejects aliases in a receiver control block", async () => {
        const funding = await receiverFunding();
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({ ...params(), receiverKey: funding.receiverKey });
        const { transfer, arkProvider } = await setup(a, [], [funding]);
        const [control, leaf] = funding.walletInput.input.tapLeafScript;
        const forged = {
            ...funding.walletInput,
            input: {
                ...funding.walletInput.input,
                tapLeafScript: [{ ...control, controlPath: [] }, leaf],
            },
        } as unknown as ReceiverWalletInput;
        await expect(
            recycle(transfer, forged, new Uint8Array([0x51, 0x20, ...funding.receiverKey])),
        ).rejects.toThrow(/fields/i);
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });
});

const DELIVERED = 500n;

const receiverPaidTransfer = async (
    fare: { fareSats?: bigint; fareUnits?: bigint },
    coinValue = 1000n,
) => {
    const funding = await receiverFunding(undefined, undefined, coinValue);
    const refunder = await refunderFunding();
    const a = assetArgs();
    const receiverFare: ReceiverFare | undefined =
        fare.fareSats !== undefined
            ? { currency: "sats", units: fare.fareSats }
            : fare.fareUnits !== undefined
              ? { currency: "asset", units: fare.fareUnits }
              : undefined;
    const terms = { claimMode: "recycle", recoveryRecipient: "receiver" } as const;
    const p: CovenantParamsValue = {
        ...quoteParamsFromWire(a.quote.params),
        ...terms,
        receiverKey: funding.receiverKey,
        ...(receiverFare ? { receiverFare } : {}),
    };
    const id = asset.AssetId.create(
        hex.encode(Uint8Array.from(a.expect.assetId!.txid).reverse()),
        a.expect.assetId!.groupIndex,
    );
    const base = await setup(
        {
            ...a,
            quote: quote(p, {
                senderInputs: a.senderInputs,
                senderSats: a.senderSats,
                assetUnits: DELIVERED,
            }),
            expect: { ...a.expect, ...terms, receiverKey: funding.receiverKey },
            assetUnits: DELIVERED,
        },
        [{ assetId: id.toString(), amount: DELIVERED }],
        [funding, refunder],
    );
    const destination = new Uint8Array([0x51, 0x20, ...funding.receiverKey]);
    return { ...base, funding, refunder, destination, assetId: id };
};

const assetUnitsAt = (tx: Transaction, vout: number): bigint =>
    Extension.fromTx(tx)
        .getAssetPacket()!
        .groups.flatMap((group) => group.outputs)
        .filter((output) => output.vout === vout)
        .reduce((sum, output) => sum + output.amount, 0n);

describe("receiver-paid recycle", () => {
    it("refuses a claim whose coin cannot cover the sats fare, naming the floor", async () => {
        const t = await receiverPaidTransfer({ fareSats: 7n }, 334n);
        await expect(recycle(t.transfer, t.funding.walletInput, t.destination)).rejects.toThrow(
            /below dust or the Ark operator minimum/,
        );
    });

    it("accepts the smallest coin that can cover it", async () => {
        const t = await receiverPaidTransfer({ fareSats: 7n }, 337n);
        await expect(
            recycle(t.transfer, t.funding.walletInput, t.destination),
        ).resolves.toBeDefined();
    });

    it("pays the operator dust plus the sats fare and merges the rest", async () => {
        const t = await receiverPaidTransfer({ fareSats: 7n });
        await recycle(t.transfer, t.funding.walletInput, t.destination);
        const tx = t.submitted()!;
        expect(tx.getOutput(0).amount).toBe(337n);
        expect(tx.getOutput(1).amount).toBe(993n);
    });

    it("moves an asset fare to the operator output and subtracts it from the merge", async () => {
        const t = await receiverPaidTransfer({ fareUnits: 9n });
        await recycle(t.transfer, t.funding.walletInput, t.destination);
        const tx = t.submitted()!;
        expect(tx.getOutput(0).amount).toBe(330n);
        expect(assetUnitsAt(tx, 0)).toBe(9n);
        expect(assetUnitsAt(tx, 1)).toBe(491n);
    });

    it("reclaims a receiver-paid covenant with the same outputs as a fareless one", async () => {
        const amounts = (tx: Transaction) =>
            Array.from({ length: tx.outputsLength }, (_, index) => tx.getOutput(index).amount);
        const withFare = await receiverPaidTransfer({ fareSats: 7n });
        await refund(withFare.transfer, senderIdentity, withFare.refunder.walletInput);
        const without = await receiverPaidTransfer({});
        await refund(without.transfer, senderIdentity, without.refunder.walletInput);
        expect(amounts(withFare.submitted()!)).toEqual(amounts(without.submitted()!));
        expect(assetUnitsAt(withFare.submitted()!, 1)).toBe(DELIVERED);
    });
});

describe("a client-built claim, classified by the server watcher", () => {
    type Party = Awaited<ReturnType<typeof receiverPaidTransfer>>;
    type Graph = { signedArkTx: string; signedCheckpointTxs: string[] };
    type Deps = Parameters<typeof classifyObservedSpend>[2];

    const classify = (t: Party, graph: Graph) => {
        const ark = Transaction.fromPSBT(base64.decode(graph.signedArkTx));
        const [covenantCheckpoint, receiverCheckpoint] = graph.signedCheckpointTxs.map((encoded) =>
            Transaction.fromPSBT(base64.decode(encoded)),
        );
        const txs = new Map([ark, covenantCheckpoint, receiverCheckpoint].map((tx) => [tx.id, tx]));
        const coins: VirtualCoin[] = [
            { ...t.coin, isSpent: true, spentBy: covenantCheckpoint.id, arkTxId: ark.id },
            {
                ...t.funding.coin,
                isSpent: true,
                spentBy: receiverCheckpoint.id,
                arkTxId: ark.id,
                status: { confirmed: false, isLeaf: false },
            },
            { ...t.coin, txid: ark.id, vout: 0 },
        ];
        const indexer: Deps["indexer"] = {
            getVtxos: async (options) => ({
                vtxos: (options && "outpoints" in options ? options.outpoints : [])!.flatMap(
                    ({ txid, vout }) =>
                        coins.filter((coin) => coin.txid === txid && coin.vout === vout),
                ),
            }),
            getVirtualTxs: async (ids) => ({
                txs: ids.flatMap((id) =>
                    txs.has(id) ? [base64.encode(txs.get(id)!.toPSBT())] : [],
                ),
            }),
        };
        const { quote: q, params: p } = t.verified;
        return classifyObservedSpend(
            {
                id: q.transferId,
                state: "locked",
                ...p,
                assetUnits: DELIVERED,
                batchExpiry: { kind: "height", value: 900_000n },
                operatorInputs: [],
                unsignedLockupTx: q.unsignedLockupTx,
                unsignedLockupId: q.lockup.unsignedTxId,
                covenantAddress: q.covenantAddress,
                fare: fareFromWire(q.fare),
                outpoint: { ...t.status.outpoint },
                createdAt: NOW,
                updatedAt: NOW,
                expiresAt: NOW + 60,
            },
            coins[0],
            { indexer, config: serverConfig() },
            { height: 700_000, time: NOW },
        );
    };

    const handBuilt = async (t: Party, operatorSats: bigint, assetOutputs: [number, bigint][]) => {
        const program = t.verified.script.covenant.recycle;
        const group = (inputs: asset.AssetInput[], outputs: asset.AssetOutput[]) =>
            asset.Packet.create([asset.AssetGroup.create(t.assetId, null, inputs, outputs, [])]);
        const covenantPacket = group(
            [],
            [asset.AssetOutput.create(t.status.outpoint.vout, DELIVERED)],
        );
        const inputs = [
            covenantSpendInput(
                t.verified.script,
                Leaf.Recycle,
                t.status.outpoint,
                330n,
                covenantPacket.serialize(),
            ),
            t.funding.walletInput.input,
        ];
        const spendPacket = group(
            [asset.AssetInput.create(0, DELIVERED)],
            assetOutputs.map(([vout, amount]) => asset.AssetOutput.create(vout, amount)),
        );
        const graph = buildOffchainTx(
            inputs.map((input) => ({ ...input, value: Number(input.value) })),
            [
                { script: payoutPkScript(operatorKey, operatorSats, 330n), amount: operatorSats },
                {
                    script: t.destination,
                    amount: 330n + t.funding.walletInput.input.value - operatorSats,
                },
                Extension.create([
                    spendPacket,
                    EmulatorPacket.create([{ vin: 0, script: program }]),
                ]).txOut(),
            ],
            unroll,
        );
        const owner = t.funding.walletInput.identity;
        const ark = await owner.sign(graph.arkTx, [1]);
        const receiverCheckpoint = await owner.sign(graph.checkpoints[1], [0]);
        return createOperatorSubmitter({
            submitTx: arkdReply,
            finalizeTx: async () => {},
        }).submitTx(
            base64.encode(ark.toPSBT()),
            [graph.checkpoints[0], receiverCheckpoint].map((tx) => base64.encode(tx.toPSBT())),
        );
    };

    it.each([
        ["sats", { fareSats: 7n }],
        ["asset", { fareUnits: 9n }],
    ] as const)("classifies the client's %s-fare claim as recycled", async (_, fare) => {
        const t = await receiverPaidTransfer(fare);
        const txid = await recycle(t.transfer, t.funding.walletInput, t.destination);
        const reply = (await t.arkProvider.submitTx.mock.results[0]!.value) as ArkdReply;
        const [, signedCheckpointTxs] = t.arkProvider.finalizeTx.mock.calls[0]!;
        await expect(
            classify(t, { signedArkTx: reply.finalArkTx, signedCheckpointTxs }),
        ).resolves.toEqual({ kind: "recycled", txid });
    });

    it.each([
        ["sats", { fareSats: 7n }, /recycle repayment/],
        ["asset", { fareUnits: 9n }, /extension packet set/],
    ] as const)("refuses a claim that skips its %s fare", async (_, fare, reason) => {
        const t = await receiverPaidTransfer(fare);
        const graph = await handBuilt(t, 330n, [[1, DELIVERED]]);
        await expect(classify(t, graph)).resolves.toMatchObject({
            kind: "unknown",
            reason: expect.stringMatching(reason),
        });
    });

    it("refuses, on both sides, a coin that cannot cover the sats fare", async () => {
        const t = await receiverPaidTransfer({ fareSats: 7n }, 334n);
        await expect(recycle(t.transfer, t.funding.walletInput, t.destination)).rejects.toThrow(
            /below dust/,
        );
        const graph = await handBuilt(t, 337n, [[1, DELIVERED]]);
        await expect(classify(t, graph)).resolves.toMatchObject({
            kind: "unknown",
            reason: expect.stringMatching(/below dust/),
        });
    });
});

describe("refund", () => {
    it("builds a two-input repayRefund paying out[1] to the refunder's own script", async () => {
        const funding = await refunderFunding();
        const { transfer, submitted } = await setup(args(), [], [funding]);
        await refund(transfer, senderIdentity, funding.walletInput);
        const tx = submitted()!;
        const p = params();
        const loan = loanSats(p);

        expect(tx.inputsLength).toBe(2);
        expect(tx.getOutput(0)).toEqual({
            amount: loan,
            script: payoutPkScript(p.operatorKey, loan, p.dust),
        });
        expect(tx.getOutput(1)).toEqual({
            amount: lockupSats(p) + funding.walletInput.input.value - loan,
            script: funding.tree.pkScript,
        });
        expect(tx.getOutput(1).script).not.toEqual(
            payoutPkScript(p.senderKey, lockupSats(p) - loan, p.dust),
        );
        expect(tx.getInput(0).tapScriptSig).toHaveLength(1);
        expect(tx.getInput(1).tapScriptSig).toHaveLength(1);
    });

    it("refuses a refunder input the covenant cannot pay back to", async () => {
        const funding = await refunderFunding();
        const { transfer } = await setup(args(), [], [funding]);
        const forged = {
            ...funding.walletInput,
            input: { ...funding.walletInput.input, value: 0n },
        };
        await expect(refund(transfer, senderIdentity, forged)).rejects.toThrow();
    });

    // recoveryRecipient steers the reclaim leaf and the custody row, not this one.
    it("carries a receiver-owned covenant's asset to the refunder's own output", async () => {
        const authorization = authorizationWithTerms(true, {
            recoveryRecipient: "receiver",
        });
        const id = asset.AssetId.create(
            hex.encode(Uint8Array.from(authorization.expect.assetId!.txid).reverse()),
            authorization.expect.assetId!.groupIndex,
        ).toString();
        const funding = await refunderFunding();
        const { transfer, submitted } = await setup(
            authorization,
            [{ assetId: id, amount: authorization.assetUnits! }],
            [funding],
        );
        await refund(transfer, senderIdentity, funding.walletInput);
        const tx = submitted()!;
        const p = quoteParamsFromWire(authorization.quote.params);
        const returned = lockupSats(p) + funding.walletInput.input.value - loanSats(p);
        expect(tx.getOutput(1)).toMatchObject({
            amount: returned,
            script: funding.tree.pkScript,
        });
        expect(tx.getOutput(1).script).not.toEqual(payoutPkScript(receiverKey, returned, p.dust));
        expect(Extension.fromTx(tx).getAssetPacket()!.groups[0].outputs[0]).toMatchObject({
            vout: 1,
            amount: authorization.assetUnits,
        });
        expect(tx.getInput(0).tapScriptSig).toHaveLength(1);
    });

    it("keeps both refund payouts clear of the SDK two-OP_RETURN ceiling", async () => {
        const opReturn = { script: new Uint8Array([0x6a]), amount: 0n };
        expect(() => buildOffchainTx([], [opReturn, opReturn, opReturn], unroll)).toThrow(
            "too many OP_RETURN outputs: 3 > 2",
        );

        const assetVerify = assetArgs();
        const id = asset.AssetId.create(
            hex.encode(Uint8Array.from(assetVerify.expect.assetId!.txid).reverse()),
            assetVerify.expect.assetId!.groupIndex,
        ).toString();
        const funding = await refunderFunding();
        const { transfer, submitted } = await setup(
            assetVerify,
            [{ assetId: id, amount: assetVerify.assetUnits! }],
            [funding],
        );
        await refund(transfer, senderIdentity, funding.walletInput);
        const tx = submitted()!;
        const p = params();
        expect(tx.getOutput(0)).toMatchObject({ amount: loanSats(p) });
        expect(tx.getOutput(0).script?.[0]).toBe(0x51);
        expect(tx.getOutput(1).script?.[0]).toBe(0x51);
        expect(Extension.isExtension(tx.getOutput(2).script!)).toBe(true);
        expect(tx.getOutput(3)).toMatchObject(P2A);
        expect(Extension.fromTx(tx).getAssetPacket()!.groups[0].outputs[0]).toMatchObject({
            vout: 1,
            amount: assetVerify.assetUnits,
        });
        expect(tx.getInput(0).tapScriptSig).toHaveLength(1);
    });

    it("refunds against a provider advertising only two OP_RETURN outputs", async () => {
        const funding = await refunderFunding();
        const { transfer, arkProvider } = await setup(args(), [], [funding], {
            maxOpReturnOutputs: 2n,
        });
        await expect(refund(transfer, senderIdentity, funding.walletInput)).resolves.toBeTypeOf(
            "string",
        );
        expect(arkProvider.submitTx).toHaveBeenCalledTimes(1);
    });

    it("rejects an operator response that swaps the extension and P2A", async () => {
        const funding = await refunderFunding();
        const { transfer, arkProvider } = await setup(args(), [], [funding]);
        vi.mocked(arkProvider.submitTx).mockImplementationOnce(async (arkTx, checkpoints) => {
            const submitted = Transaction.fromPSBT(base64.decode(arkTx));
            const arkTxid = submitted.id;
            for (let index = 0; index < submitted.inputsLength; index++)
                submitted.updateInput(index, { tapScriptSig: undefined });
            const extension = submitted.getOutput(2);
            submitted.updateOutput(2, P2A);
            submitted.updateOutput(3, extension);
            return {
                ...(await arkdReply(base64.encode(submitted.toPSBT()), checkpoints)),
                arkTxid,
            };
        });
        await expect(refund(transfer, senderIdentity, funding.walletInput)).rejects.toThrow(
            /returned final ark tx/,
        );
        expect(arkProvider.finalizeTx).not.toHaveBeenCalled();
    });

    it("rejects a wrong sender before the operator effect", async () => {
        const wrong = SingleKey.fromPrivateKey(new Uint8Array(32).fill(6));
        const funding = await refunderFunding(wrong);
        const { transfer, arkProvider } = await setup(args(), [], [funding]);
        await expect(refund(transfer, wrong, funding.walletInput)).rejects.toThrow(
            /sender identity/i,
        );
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
    });
});

describe("claim round trips", () => {
    const RTT = 100;

    it("discovers, verifies and recycles a pushed claim in sequential stages", async () => {
        const funding = await receiverFunding();
        const a = args();
        a.expect.receiverKey = funding.receiverKey;
        a.quote = quote({ ...params(), receiverKey: funding.receiverKey });
        const base = await setup(a, [], [funding]);
        const { authorization, context } = activeQuoteStateFor(base.verified);
        const receiverAddress = new ArkAddress(serverKey, funding.receiverKey, "ark").encode();
        const claim: ReceiverClaimWire = {
            transferId: base.status.transferId,
            receiverAddress,
            state: "locked",
            claimable: true,
            updatedAt: NOW,
            claim: {
                params: structuredClone(authorization.quote.params),
                covenantAddress: authorization.quote.covenantAddress,
                outpoint: { ...base.status.outpoint },
                fare: structuredClone(authorization.quote.fare),
                batchExpiry: { kind: "time", value: context.params.locktime.toString() },
                recoveryLocktime: { kind: "time", value: context.params.locktime.toString() },
            },
        };
        const coin = {
            ...funding.coin,
            tapTree: funding.walletInput.input.tapTree,
            forfeitTapLeafScript: funding.walletInput.input.tapLeafScript,
            intentTapLeafScript: funding.walletInput.input.tapLeafScript,
        } as unknown as ExtendedVirtualCoin;
        const listeners = new Map<string, (event: { data: string }) => void>();
        vi.stubGlobal(
            "EventSource",
            class {
                addEventListener(type: string, listener: (event: { data: string }) => void) {
                    listeners.set(type, listener);
                }
                removeEventListener() {}
                close() {}
            },
        );
        vi.useFakeTimers({ now: NOW * 1000, toFake: ["setTimeout", "clearTimeout", "Date"] });
        const stages = new Map<number, string[]>();
        const trip = async (route: string) => {
            const at = Date.now();
            stages.set(at, [...(stages.get(at) ?? []), route].sort());
            await new Promise((resolve) => setTimeout(resolve, RTT));
        };
        const slow =
            (reply: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
            async (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(String(input));
                await trip(`${url.host.split(".")[0]} ${url.pathname.split("/")[2]}`);
                return reply(input, init);
            };
        vi.stubGlobal("fetch", slow(base.fetcher));
        let stop = () => {};
        try {
            const offer = new Promise<VerifiedClaim>((onOffer, onError) => {
                stop = watchReceiverClaims(
                    createClaimWatch({
                        context: {
                            serverKey,
                            hrp: "ark",
                            dust: 330n,
                            vtxoMinAmount: VTXO_MIN,
                            locktimeDomain: "height",
                            clock: () => trip("chain tip").then(() => 800_000n),
                        },
                        network: "regtest",
                        arkdUrl: "https://arkd.example",
                        serverUnrollScript: hex.encode(unroll.script),
                        fetch: slow(async (input) =>
                            json(String(input).endsWith("/v1/info") ? info() : base.status),
                        ),
                        taxis: [
                            {
                                network: "regtest",
                                url: "https://taxi.example",
                                operatorKey: hex.encode(operatorKey),
                            },
                        ],
                        receiverAddresses: [receiverAddress],
                        onOffer,
                        onGone: () => {},
                        onError,
                    }),
                );
            });
            listeners.get("claims-snapshot")!({ data: JSON.stringify({ claims: [claim] }) });
            const txid = await drive(
                offer.then((verified) =>
                    claimVerified(
                        verified,
                        planReceiverClaim(verified.claim, [coin]) as RecyclePlan,
                        funding.walletInput.identity,
                    ),
                ),
            );
            expect(txid).toBe(base.submitted()!.id);
            expect([...stages.values()]).toEqual([
                ["chain tip"],
                ["arkd info"],
                ["arkd indexer"],
                ["taxi transfers"],
                ["arkd indexer", "arkd info"],
                ["arkd indexer", "arkd info"],
                ["arkd info"],
                ["arkd tx"],
                ["arkd tx"],
            ]);
        } finally {
            stop();
            vi.useRealTimers();
        }
    });
});
