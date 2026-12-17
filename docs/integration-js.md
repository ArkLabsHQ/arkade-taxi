# Integrating `@arkade-taxi/client`

Taxi supplies the sats needed to carry an Arkade asset in a covenant VTXO.
Alice funds the asset payment; Bob claims it into his existing Arkade account.
Taxi either receives its sats back when Bob recycles, or earns an agreed fare
at lockup when Bob purchases. Both wallets need access to their trusted Arkade
Service (arkd) as well as Taxi.

## Recycle: send 200 USDT

1. Bob gives Alice his full Arkade address and Taxi URL.
2. Alice selects spendable VTXOs containing 200 USDT.
3. Alice requests and verifies the quote, then signs and submits the lockup.
   Taxi adds the required sats and Bob's feed reports the transfer as
   `locking`, then `locked` and claimable.
4. Bob verifies the incoming claim and recycles it with his own sats VTXO.
   Taxi gets its advanced sats back; Bob gets a normal VTXO holding 200 USDT
   and the remaining merged sats.

This example assumes a zero-fare recycle offer. Bob needs a compatible sats
input large enough to repay the top-up and keep his merged output above dust.

## Purchase: authorize 201 USDT, receive 200 USDT

1. Bob asks Alice for 200 USDT and supplies his Arkade address and Taxi URL.
2. Alice selects 201 USDT and authorizes a 1 USDT Taxi fare.
3. Alice requests and verifies the quote, then signs and submits the lockup.
   It pays Taxi 1 USDT immediately and puts 200 USDT in the Taxi-funded
   covenant. Bob's feed reports the claim.
4. Bob verifies and purchases the claim without adding a Bob-owned input.
   He receives 200 USDT and the Taxi-funded sats; Taxi keeps its 1 USDT fare.

The examples assume this USDT asset has six decimals. Use your verified asset
ID and metadata: the name “USDT” alone does not identify an asset.

## Sponsored direct send: authorize 201 USDT, Bob does nothing

No covenant is involved. Alice presents her asset funding, Taxi adds the
funding input that carries the payment to Bob's own address (plus change),
and Alice signs: `requestVerifiedSponsoredQuote` then
`prepareAndSubmitSponsoredLockup`. The joint transaction pays Bob 200 USDT
directly and Taxi 1 USDT immediately, so Bob's wallet observes an ordinary
incoming VTXO with no claim to recycle or purchase. `locked` is terminal:
there is no locktime, recovery, or refund leaf. See
[wire protocol](protocol.md#sponsored-direct-sends).

## Alice: select, verify, submit

Use `@arkade-taxi/client` built from the service's commit, with `@arkade-os/sdk@0.5.21`.
Wallet apps should use [`createTaxiSender`](../packages/client/WALLET.md) for durable reservations and recovery.
This lower-level example requires equivalent coordination. Pass Alice's initialized wallet, Bob's full address,
the selected `fareId` and wallet-configured trust facts. `assetUnits` is Bob's quantity; the fare is additional.
Offers come from `/v1/info` `assetRules`: the asset's rule, or `"*"` when absent.

```ts
import { TaxiClient, type RequestVerifiedQuoteArgs } from "@arkade-taxi/client";
import { asset, selectCoinsWithAsset, type IWallet } from "@arkade-os/sdk";

type AlicePolicy = Pick<
    RequestVerifiedQuoteArgs,
    | "receiverAddress"
    | "fareId"
    | "trustedServerKey"
    | "trustedServerUnrollScript"
    | "vtxoMinAmount"
    | "hrp"
> & {
    taxiUrl: string;
    usdtId: string;
    mode: "recycle" | "purchase";
    maxTopupSats: bigint;
    minLocktime: bigint;
    onStatus: (status: { transferId: string; state: string }) => void;
    onError: (error: unknown) => void;
};

export async function sendUsdt(wallet: IWallet, { onStatus, onError, ...policy }: AlicePolicy) {
    const taxi = new TaxiClient({ baseUrl: policy.taxiUrl });
    const id = asset.AssetId.fromString(policy.usdtId);
    const assetId = { txid: Uint8Array.from(id.txid).reverse(), groupIndex: id.groupIndex };
    const fareUnits = policy.mode === "purchase" ? 1_000_000n : 0n;
    const { selected } = selectCoinsWithAsset(
        await wallet.getSpendableVtxos(),
        policy.usdtId,
        200_000_000n + fareUnits,
    );
    const { verified } = await taxi.requestVerifiedQuote({
        ...policy,
        senderKey: await wallet.identity.xOnlyPublicKey(),
        selectedVtxos: selected,
        assetId,
        assetUnits: 200_000_000n,
        expect: {
            maxTopupSats: policy.maxTopupSats,
            maxFare:
                policy.mode === "purchase"
                    ? { currency: "asset", assetId, units: fareUnits }
                    : { currency: "sats", units: 0n },
            minLocktime: policy.minLocktime,
        },
    });
    const unsubscribe = taxi.subscribeTransfers({
        transferIds: [verified.quote.transferId],
        onSnapshot: ({ transfers }) => transfers.forEach(onStatus),
        onChanged: ({ transfers }) => transfers.forEach(onStatus),
        onError,
    });
    const lockup = taxi.prepareAndSubmitLockup(verified, wallet.identity);
    lockup.catch(unsubscribe);
    return { verified, lockup: await lockup, unsubscribe };
}
```

`requestVerifiedQuote` derives the exact total sats from Alice's selected inputs; it is funding
evidence, not an amount she can choose independently. Taxi advances one whole dust unit and the
payment rides beside it. Sender change is `input total − paymentSats`; asset change needs at least
the minimum hosting sats. The complete graph is verified before signing and submission in one call.
Alice's application must reserve its selected inputs until the outcome is known.

## Bob: subscribe, verify, claim

Call this function with Bob's initialized wallet and the full addresses it owns. It uses one batched
SSE subscription for up to 64 distinct addresses. Both snapshot and change events enter the same
handler; only locked claims are eligible. The expected 200 USDT and trusted keys come from Bob's
payment request and wallet configuration, independently of the inbox.

Supply the [complete receiver coordinator](receiver-coordination-js.md) as `store`. Its
`ReceiverCoordinator` contract atomically runs `claimOnce` and `reserveFunding`; `coordinateClaim`
handles submission, ambiguity retention and exact observation. Separate transfers can progress
concurrently. Duplicate events cannot repeat a claim or reuse its reserved input.
`getSpendableVtxos` only lists candidates. Your trusted `observeSpend` confirms the exact spend;
closing the subscription does not cancel an operation already submitting.

**Privacy: this inbox is unauthenticated. Anyone who knows an Arkade address
can inspect its incoming Taxi transfers. URLs and batched addresses can also
expose account relationships to Taxi and infrastructure logs.**

```ts
// receiver.ts
import { TaxiClient, type CovenantSpendConfig, type IncomingClaimTrust } from "@arkade-taxi/client";
import { ArkAddress, asset, type IWallet } from "@arkade-os/sdk";
import {
    coordinateClaim,
    receiverFundingCandidates,
    type ReceiverCoordinator,
    type ObserveSpend,
} from "./receiver-store.js";

export function receiveUsdt(options: {
    wallet: IWallet;
    taxiUrl: string;
    receiverAddresses: string[];
    usdtId: string;
    mode: "recycle" | "purchase";
    trusted: IncomingClaimTrust;
    config: CovenantSpendConfig;
    store: ReceiverCoordinator;
    observeSpend: ObserveSpend;
    onError: (error: unknown) => void;
}) {
    const taxi = new TaxiClient({ baseUrl: options.taxiUrl });
    const { store, trusted, config } = options;
    const id = asset.AssetId.fromString(options.usdtId);
    const assetId = { txid: Uint8Array.from(id.txid).reverse(), groupIndex: id.groupIndex };
    const handle = (batch: Awaited<ReturnType<TaxiClient["listClaims"]>>) => {
        for (const claim of batch.claims) {
            if (
                !claim.claimable ||
                claim.state !== "locked" ||
                !options.receiverAddresses.includes(claim.receiverAddress)
            )
                continue;
            const operationId = `${options.taxiUrl}:${claim.transferId}`;
            void coordinateClaim(
                store,
                operationId,
                async () => {
                    const expect = {
                        receiverAddress: claim.receiverAddress,
                        assetId,
                        assetUnits: 200_000_000n,
                    };
                    const transfer = await taxi.verifyIncomingClaim(claim, expect, trusted, config);
                    const destination = ArkAddress.decode(claim.receiverAddress).pkScript;
                    const candidates =
                        options.mode === "recycle"
                            ? await receiverFundingCandidates(
                                  options.wallet,
                                  destination,
                                  transfer.value,
                              )
                            : undefined;
                    const funding = candidates
                        ? await store.reserveFunding(operationId, candidates)
                        : undefined;
                    return {
                        funding,
                        submit: () =>
                            funding
                                ? taxi.recycle(transfer, funding, destination)
                                : taxi.purchase(transfer, destination),
                    };
                },
                options.observeSpend,
            ).catch(options.onError);
        }
    };
    return taxi.subscribeClaims({
        receiverAddresses: options.receiverAddresses,
        onSnapshot: handle,
        onChanged: handle,
        onError: options.onError,
    });
}
```

Bob verifies fresh Taxi and independent provider/indexer evidence; he needs no quote or PSBT from
Alice. Use the signing identity for the reserved input's descriptor. Ordinary covenant-call errors
occur before submission; ambiguous ones retain reservations until canonical observation.
Observation/storage errors after submission also retain them.

## Who signs what?

- Taxi builds the complete Arkade transaction and every input checkpoint PSBT.
- Alice reconstructs the graph and signs only her inputs/checkpoints.
- Taxi verifies Alice, then signs only Taxi inputs/checkpoints.
- Batch signers may use one `signMultiple` prompt.
- Every signature is `SIGHASH_DEFAULT`, not `SINGLE | ANYONECANPAY`.
- Full-graph signing commits to the claim, fare, change, and asset allocation.
- Bob signs his sats input for recycle; purchase has no Bob-owned input.
- Covenant introspection pins Bob's output and, for recycle, Taxi repayment.

## Errors and recovery

`QuoteVerificationError` extends `TaxiError`; handle it first and never sign
a rejected quote. `TaxiError.code` identifies HTTP, transport, malformed-response
and service failures. Invalid addresses and incomplete funding evidence fail
locally before a quote request. Input-conversion errors are ordinary errors.

SSE decoding rejects a malformed batch as a whole and calls `onError`, as do transport errors. There
is no replay log: EventSource reconnects a dropped stream, which resends a full snapshot, but a
refused one (a non-200, such as a proxy's 502 or the Taxi's 503 `stream_capacity`) stays closed until you subscribe again. Node needs an
`eventSourceFactory` without a global EventSource. A UI replaces its inbox on snapshots and applies
changed records, terminal ones too. Streams send a `heartbeat` every 15 seconds.

`CovenantSpendAmbiguousError.expectedTxid` identifies a spend that may already have reached arkd.
Persist it and observe that exact transaction and outpoint before recovery; do not blindly rebuild
and resubmit. Apply the same discipline to an uncertain lockup submission. Capability replay guards
are in-memory and do not replace the wallet's durable operation store.

If Bob stays offline, Taxi's persisted worker takes the reclaim leaf once the wall-clock locktime
matures, which outlives the funding coins. `recovering` means an intent exists; `recovered` needs
observation and opens a custody row, which its owner [collects](held-js.md). Alice can also verify her retained quote and lockup with
`verifyTransfer` and use `refund(transfer, aliceIdentity)`. There are no Taxi claim/refund HTTP
endpoints; covenant spends go directly through the public SDK providers.

## Advanced reference and [caller-built fills](fills-js.md)

### Trust facts

Obtain the Arkade operator key independently from the arkd your wallet already trusts, or a pinned
deployment configuration. Decode its compressed `signerPubkey` to the 32-byte x-only form. Never
copy Taxi's `/v1/info` keys into the trusted fields. Bob also pins Taxi's operator repayment key.
The address HRP and embedded server key must agree with these trusted facts.

Validate the trusted service's `checkpointTapscript` using
`assertValidServerUnrollScript(checkpointTapscript, network, forfeitPubkey)` with the locally configured SDK
network and independently trusted x-only forfeit key. Pass its `.script` as Alice's
`trustedServerUnrollScript` and its lowercase hex as Bob's `config.serverUnrollScript`.
Bob's config also names the trusted `arkdUrl`, `network` and current
`chainHeight` for height-based expiry checks.

The SDK REST providers use the realm's `globalThis.fetch`.
`TaxiClient({ fetch })` does not configure covenant provider calls.
Consequently, same-realm code that can replace or intercept the global fetch
is inside the transport trust boundary. Protect that realm, use TLS and enforce
your expected reverse proxy policy. Provider network, keys, checkpoint script,
dust, minimum amount and OP_RETURN capacity are checked again before graph
construction, owner signing and submission.

### Exact funding and wire amounts

`fundingInputsFromVtxos` accepts selected SDK `ExtendedVirtualCoin` values;
it never selects coins. Use the wallet's spendability, current chain height,
expiry headroom and reservation checks before conversion. The converter rejects
spent, swept, unrolled or incomplete coins, invalid amounts, duplicate outpoints,
wrong script/leaf proofs and ambiguous expiry. It preserves explicit
`expiresAtHeight` or converts `expiresAt: Date` to Unix seconds; the
deprecated `virtualStatus.batchExpiry` is not a substitute. Conversion alone
cannot decide whether a height deadline has passed without a current chain tip.

The converter builds canonical holdings packets from SDK `assets`, preserving
bigint quantities and the selected output index. Protocol asset IDs use
display-order txid bytes; SDK `AssetId.txid` uses the opposite byte order.
For lower-level integrations, `requestQuote`, `verifyQuote`, `signLockup`
and `submitLockup` remain public. The combined helper returns
`{ verified, senderInputs }` if the application also needs the converted inputs.

Wire amounts are decimal strings and byte fields are lowercase hex.
`verified.params` contains decoded values; `verified.quote` remains wire-shaped.
Quote `expiresAt` and verification `now` use Unix seconds. Quote validity,
the recovery locktime and the funding batch expiry are separate deadlines; the
first two are wall-clock, a funding expiry may be a height.

### Complete graph validation and submission

Verification reconstructs the full Arkade transaction, checkpoints, claim output,
fare, change and asset allocation. Each signer signs only owned inputs. The
client rejects changed unsigned fields or metadata, reordered checkpoints,
unexpected signing keys or leaf hashes, non-default sighashes, missing owner
signatures and changed transaction IDs in the returned graph. A displayed
capability property is a snapshot, not authorization.

Each spend capability and matching outpoint/provider tuple is one-shot within
the process, including concurrent use and ambiguous results. Pre-submission
validation failures consume it too; only `CovenantSpendBusyError` releases it.
A restart needs the application's durable record and canonical observation.
Live arkd acceptance, recovery and settlement assumptions must be
checked with the production-artifact E2E suite in [e2e/README.md](../e2e/README.md)
for the deployed provider versions.
