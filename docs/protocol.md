# Wire protocol

HTTP/REST, operator-orchestrated. Amounts cross the wire as **decimal strings**
and byte fields as **lowercase hex**: JSON has no bigint, and a sats value
silently losing precision above 2^53 is a bug that only appears on a large
payment.

## `GET /v1/info`

Returns `protocolVersion` (2; a client refuses any other), the operator's payout
key `operatorKey`, the Arkade operator key `serverKey` and arkd's endpoint
`arkdUrl`, plus `dust`, `vtxoMinAmount`, `maxPerPaymentTopupSats`, `paused` and
`assetRules`: per asset, whether it is served, its fares in preference order,
its claim mode and its own per-payment cap. A rule's `assetId` is `null` for
sub-dust bitcoin, an asset id, or `"*"` for any asset without a rule of its
own. An asset's own rule always wins over `"*"`, and `"*"` never covers
bitcoin.

`serverKey` is here because a client cannot re-derive the covenant address
without it: every leaf but the exit names it, tweaked by that leaf's Arkade
Script. **A client must check it against the one it already trusts** — see
[Verification](#verification). The
[naming map](architecture.md#naming) lists every name each key goes by.

## `POST /v1/transfers`

Request: `receiverKey`, `senderKey`, `senderSats`, exact `senderInputs` funding
facts and optional `assetId`, `assetUnits`, `fareId` and `paymentSats`. Each input carries its
outpoint, value, tree, spend leaf, tagged expiry and asset packet when present.
Taxi verifies this evidence against the indexer and atomically reserves its
own inputs. Outstanding-sat and concurrent-advance capacity is checked atomically
again when a quote is claimed for lockup. Quote expiry releases only unsubmitted
reservations; ambiguous submitted work retains them.

Response: `transferId`, the full covenant `params`, the derived
`covenantAddress`, fare terms, `expiresAt`, and `unsignedLockupTx` — a base64
versioned envelope containing the joint Arkade transaction, checkpoints and
funding graph. It is not a single PSBT. `expiresAt` is the quote deadline in
Unix seconds; the recovery locktime is separate, and is a wall-clock deadline
measured from the quote rather than a margin inside the funding coins' batch
expiry. It deliberately outlives them: a renewal re-dates the coins, and must
not be able to push the Taxi's own claim out.
The `params` include `operatorSignerKey` and `exitDelay`, which fix the reclaim
and [exit](#emergency-exit) leaves and so the address.

The lockup output is jointly funded: the sender brings the asset and any sats
remainder, the operator brings `topup`. Outputs are the covenant at `dust`, the
operator's fare output, and sender and operator change. A positive sats fare is
funded from the sender's change, and the envelope marks it with
`satsFarePayer: "sender"`. An asset fare is funded by sender asset units and is
operator revenue; the operator supplies its hosting sats. Omitting `assetUnits` transfers the sender's remaining units
of the payment asset after any fare in that asset. The envelope records that
resolved quantity, which the client independently verifies before signing.

### Exact bitcoin amounts

Every advance is exactly one `dust` unit, so a repayment always comes back as a
spendable coin. `paymentSats` names what the receiver must end up with; it is
locked beside the advance (the covenant holds `dust + paymentSats`), the sender
contributes exactly `paymentSats` and the rest of its coins return as change.
Without it the payment is all of `senderSats`, which must then be below `dust`.
It is bitcoin only — an asset transfer's sats are the carrier — must sit within
`[vtxoMinAmount, dust)`, and must not exceed `senderSats`. Violations are
`400 invalid_request`; the advance still faces the ordinary topup caps.

The quote echoes it as `params.paymentSats`, and it is part of the covenant
address. An operator predating whole-dust advances quotes a partial one, so
**a client MUST bind it into verification** — `topup == dust` and
`params.paymentSats == paymentSats`, and the same with `contribution` on a
sponsored payment. A covenant without `paymentSats` is the earlier dust-unit
shape (lockup `dust`), which still rebuilds byte-for-byte.

## `POST /v1/transfers/:id/lockup`

The client returns the envelope with the joint Arkade transaction signed only at
its input indexes and checkpoint input 0 pre-signed only for its original
inputs. The POST verifies and atomically persists that exact envelope, then
returns without an inline provider call. A leased worker signs only the
operator's corresponding inputs and checkpoints, persists that prepared
payload, submits through Arkade Service, validates and persists the returned
Arkade transaction and server checkpoints, combines the correct owner checkpoint
signature, and finalizes. Restarts resume from the persisted phase.

The submitted envelope is canonicalized before the atomic claim. Duplicate
JSON keys are invalid; insignificant JSON whitespace and valid outer-base64
padding/transport whitespace produce the same persisted bytes and digest.
Transient provider ambiguity retries with bounded exponential backoff. A graph,
signature, persisted-artifact or provider-response validation failure is
quarantined and pauses admission rather than being retried.

The response contains the candidate txid and covenant outpoint. HTTP 202 means
the exact outpoint is not yet observed spendable and the transfer remains
`locking`; identical retries are safe. HTTP 200 means it is already `locked`.

Transfer status can include `submissionPhase`, `failureCode`, and
`failureDetail` when operator action is required.

## Sponsored direct sends

`POST /v1/sponsored-transfers` quotes a joint payment without a covenant.
The request carries the sender funding evidence plus Bob's full `receiverAddress`;
the response carries `params` with the operator's `contribution` (the whole
`dust` unit it gives away, playing the role of `topup`), the fare, `expiresAt`,
an `unsignedSponsoredTx` envelope with the same shape as a lockup envelope but
graphed under `arkade-taxi-sponsored-v1`, and a `commitment` whose output
index 0 is the direct payment to the receiver. It accepts the same optional
`paymentSats`; the receiver takes `dust + paymentSats`.

`POST /v1/sponsored-transfers/:id/lockup` takes the envelope signed at the
sender's inputs, verified and persisted exactly like a lockup; the same leased
worker co-signs the operator's inputs and submits. `GET
/v1/sponsored-transfers/:id` reports status. `locked` is terminal here: the
payment outpoint was observed with the receiver's exact script, so there is
nothing to claim, refund, or recover, and the receiver never appears in
`/v1/claims`. Unsubmitted quotes expire and release their reservations like
covenant ones.

## `GET /v1/transfers/:id`

Current ledger state and retained submission, recovery, failure and observation
facts. The lifecycle is `quoted` → `locking` → `locked`, then an observed
`recycled`, `purchased` or `refunded` spend, or `recovering` → observed
`recovered`. Unsubmitted quotes can become `expired`. A candidate transaction
ID, HTTP success or stream notification is not a terminal-state proof.

## `GET /v1/transfers/events`

A Server-Sent Events subscription to the status of covenant and sponsored
transfers. Pass repeated URL-encoded `transfer` query keys, for example
`/v1/transfers/events?transfer=<id-a>&transfer=<id-b>`. A batch must contain
1–64 unique transfer IDs; duplicate IDs are deduplicated. Invalid batches return
HTTP 400 with `invalid_transfer_batch`.

The initial `transfers-snapshot` event contains `{ "transfers": [...] }` with
the current status of each known transfer, in the `GET /v1/transfers/:id`
shape; unknown IDs are omitted. Each `transfers-changed` event has the same
shape and carries only transfers whose status changed, one entry per transfer.
A `heartbeat` event with `{}` data follows every 15 seconds, on this and the
claim stream. A client that receives no event for 35 seconds should treat the
connection as stale, close it and subscribe again. A reconnect starts with a
new snapshot; there is no durable event replay.
While 512 streams are open, a new one is refused with HTTP 503
`stream_capacity`; subscribe again later.

## `POST /v1/receive-quotes`

Request `receiverAddress`, `senderKey`, `assetId`, optional `fareId`, funding
expiry and `payer: "receiver"`. The quote reserves sats-only operator inputs and
returns their outpoints, values, taproot evidence and expiry as `operatorInputs`,
plus `operatorScript`, covenant params, fare and deadlines. Verify the quote
against trusted provider keys and the receiver's expected economics before
building a graph. `senderKey` replaces `makerPublicKey`.

## `POST /v1/fills`

The caller builds the complete Arkade graph and signs its own inputs, including
a provider-gated input whose spend leaf names one of its keys, such as the taker
in a directed swap's `fulfill` leaf. An input is provider-gated when the script
packet names it, and its gate key is the Arkade operator key tweaked by that
packet script. A gated leaf that names a separate co-signer key in place of that
tweaked key is refused by construction. A directed swap's `fulfill` qualifies as
`[taker, OP⊕fulfill]` (`asset-swap-directed-nonce-v2`) or, with the operator key
as its co-signer, `[taker, OP, OP⊕fulfill]`. Submit `operationId`,
`quoteId`, base64 `arkTx` and index-aligned `checkpoints`, `taxiInputIndexes`,
`covenantOutputIndex`, decimal `assetUnits` and optional Unix `validUntil`.
The Taxi validates its economics, binds the quote atomically,
signs only its reserved inputs and submits. The response contains `fillId`,
state and available transaction information; it never returns Taxi-signed bytes.

The validator's contract is:

1. V1: derive every input from the checkpoints; declared Taxi indexes are unique and in range.
2. V2: Taxi inputs exactly match the reservation and its indexed snapshots.
3. V3: no other operator coin appears as a foreign input.
4. V4: Taxi checkpoints and their Arkade input edges match the accepted spend.
5. V5: the declared covenant output has the quoted script and sats.
6. V6: the covenant carries exactly the declared asset units and a spendable receiver fare.
7. V7: total operator payout equals its input sats minus the loan plus the quoted fare.
8. V8: every output respects dust, asset-hosting floors and provider limits.
9. V9: asset packets conserve units and consume none at Taxi inputs.
10. V10: every indexed input is spendable and satisfies the quote's expiry floor.
11. V11: Taxi inputs arrive unsigned. Every other input and its checkpoint arrive signed under SIGHASH_DEFAULT by each key its spend leaf names, other than the operator's plain key and, on a script-gated input, the operator's key tweaked by that input's packet script. A gated leaf must name that tweaked key exactly once, it must not have signed, and a leaf naming no other key arrives unsigned.
12. V12: admission, policy, reservations, safety and deadlines are checked before binding and submission.
13. V13: Taxi signs last, submits to the Arkade operator and returns status only.

The caller verifies its own proceeds; the receiver verifies the incoming
covenant before claiming. Swaps are built by the caller's swap integration.
Transfers and sponsored transfers retain their existing builders and routes.
The former `/v1/swap-fills` quote/submit rail is removed.

## `GET /v1/fills/{id}`

Returns `submitting`, `settled`, `expired` or `cancelled`, with an observed
covenant outpoint when settled. Repeating an operation with changed terms is
an `operation_conflict`. A lost reply or `fill_submission_ambiguous` requires
status polling and reconciliation. Unspent inputs or elapsed quote time do not
prove an invoked submission failed; its reservations stay held. Unresolved
liabilities appear on `/health` and block `/ready`. Settlement requires exact
indexed covenant and operator payouts; a confirmed conflicting spend proves
the original graph cannot settle.

## `GET /v1/claims`

Read-only discovery. Pass repeated URL-encoded `receiver` query keys, `sender`
query keys, or both, for example
`/v1/claims?receiver=<address-a>&receiver=<address-b>&sender=<key>`. A batch must
contain 1–64 unique values in all: canonical Arkade addresses for Taxi's
configured network and Arkade server key, and lowercase hex x-only sender
identity keys. Duplicates are deduplicated. Invalid batches return HTTP 400 with
`invalid_receiver_batch`.

The snapshot is `{ "claims": [...] }` containing active `locking`, `locked` and
`recovering` transfers for those receivers. Each entry identifies the transfer,
receiver, ledger state and update time. A validated locked transfer includes the
public descriptor needed for independent claim verification. `locking` and
`recovering` entries are not claimable. Discovery is not proof that an output is
currently spendable.

Naming a `sender` adds `held`: the funds the Taxi holds for every receiver and
sender named. When a receiver never claims, the Taxi's reclaim pays the Taxi
alone. Bitcoin always recovers to the sender; an asset recovers to whoever the
quote named. What is owed is usually too small to stand as a coin of its own,
so the Taxi holds it until the owner collects it alongside a coin of their own.
`held` lists every state, so a payout missed while offline still shows its
`releaseTxid`. `collectable` is true when a collect would be accepted now, and
`neededSats` is what the owner's coin must bring for the payout to clear dust.
A response to a request without a `sender` has no `held` field, so older
clients keep decoding it.

## `GET /v1/claims/events`

A batched Server-Sent Events subscription uses the same `receiver` and `sender`
query keys and validation. One connection covers the whole batch. The initial
`claims-snapshot` event contains `{ "claims": [...] }` with active transfers,
plus `held` when a `sender` is named; subsequent `claims-changed` events use the
same shape and include changed active or terminal transfers and held entries. Terminal entries are not claimable. A `heartbeat` event
with `{}` data follows every 15 seconds. Clients should replace their active
snapshot on connection or reconnect and apply changes by `transferId`; this is
not a durable event replay or terminal-state proof.

Both discovery endpoints are unauthenticated. Anyone who knows a receiver
address can discover its Taxi transfer metadata, amounts and public claim
descriptors. A locked claim's descriptor names its sender's key, so the same
people can read what the Taxi holds for that sender: amounts and asset ids,
timing, transfer ids and txids, but no counterparties. Putting multiple
addresses or keys in one query can also correlate them in server, proxy or
access logs. Treat receiver addresses and discovery URLs as privacy-sensitive.
Discovery neither authenticates a receiver nor authorizes a payment or spend.

The client must run `verifyIncomingClaim` with independently trusted provider
pins and fresh chain/indexer evidence before calling its local verified
`purchase` or `recycle` flow. HTTP data and SSE notifications cannot replace
that verification or the caller's payment authorization.

## `POST /v1/claims/{id}/collect`

Builds the payout of funds the Taxi holds, as one Arkade transaction that also
spends a coin of the owner's. The body names that coin:
`{ "ownerCoin": { "txid", "vout", "tapTree", "spendLeaf", "operatorKeyTweaks"? } }`.
A coin with a leaf naming the Arkade Service under an operator key tweak, such
as an Executor renewal coin, lists those Arkade Script hashes as a funding input
does. The Taxi refuses the coin as `custody_owner_coin_invalid` unless every
collaborative leaf names the Arkade Service, at most once plain and at most once
under a declared tweak, as arkd requires, and each tweak is used; it puts them
on the owner's ark input. It reads
the coin's value, assets and expiry from its indexer, never from the request. The
answer is the unsigned graph `{ transferId, graphId, arkTx, checkpoints,
payoutSats, units? }`: the Taxi's coins first and the owner's coin last; the
Taxi's change at vout 0 and the payout at vout 1, to the owner coin's own
script. The call writes nothing, so an abandoned graph just expires. It works
while the Taxi is paused or short of reserve, which gate only new business.

## `POST /v1/claims/{id}/collect/{graphId}`

The body is `{ arkTx, checkpoints }` with the owner's input and checkpoint
signed. The Taxi checks the graph is the one `graphId` names, re-checks its own
coins, co-signs and submits it to arkd in one step, and answers `{ txid }`.

Clients branch on `code`, never the HTTP status:

- 400: `invalid_custody_request`, `custody_owner_coin_invalid`,
  `custody_graph_mismatch`, `custody_owner_unsigned`.
- 404: `custody_not_found`.
- 409: `custody_released`, `custody_swept`, `custody_release_in_progress`,
  `custody_fare_exceeds_owed`, `custody_change_below_dust`. After
  `custody_release_input_conflict` or `custody_release_stale`, request a new
  graph.
- 503: `not_ready`, `runtime_unsafe`, `custody_release_unavailable`,
  `custody_release_awaiting_liquidity`, `database_busy`, `shutting_down`.
  `custody_release_unconfirmed` means the payout is committed and the Taxi
  finishes it: watch `held` instead of collecting again.

`/v1/info` lists `custody-release/1` in `features` where collect is served.

## No claim-spend or refund-submission endpoints

Both are client-side by construction. Every leaf but the emergency exit names
the Arkade operator key tweaked by its own script, `OP⊕f`. On the claim and
refund leaves the Taxi is a payout destination, never a signer, so a receiver
claims with arkd's signature alone, and a sender refunds with its own signature
plus arkd's. Both go to arkd: `submitTx`, then `finalizeTx`. Of the leaves that
name `OP⊕f`, only the reclaim, the Taxi's own spend, also needs the Taxi's
signer key; the Taxi signs it before submitting, so arkd finalizes it inside
`submitTx`.

The service validates the canonical spending transaction, signatures, covenant
leaf, pinned outputs, assets and repayment before reconciling. Its own recovery
worker persists and submits the exact reclaim graph once the tagged locktime has
matured. That locktime outlives the funding coins, so what races batch expiry is
the renewal, not the reclaim: warning/critical deadlines report a renewal that
fell behind, close unsafe admission, and remain visible through readiness and
the admin API.

A reclaim pays the operator alone, so it opens a `custody` row naming the
recovery owner and what is owed to them; the owner collects it through
`/v1/claims/{id}/collect`. The deployed Arkade Service's special
covenant settlement remains an external assumption verified by the complete
live deployment gate; Taxi does not implement an upstream forfeit mechanism.

## Emergency exit

Leaf 5 is `CSV(exitDelay) + Multisig[sender, taxiSignerKey]` in the
[README's leaf table](../README.md#the-covenant). It is for emergencies only: it
does not need arkd.

- It is a 2-of-2 between `senderKey` and `operatorSignerKey` (the artifact's
  `taxiSignerKey`), the Taxi's own signing key. That is not `operatorKey`
  (`taxiPayoutKey`), a payout destination nobody can sign for.
- `exitDelay` is relative to the unroll's confirmation. A value below 512 is
  blocks, otherwise seconds.
- No output constraint is expressible on it, so it pays wherever both signers
  send it.
- An unroll kills the off-chain claim immediately.

## Verification

`verifyQuote` in `@arkade-taxi/client` rebuilds the covenant from the quoted
parameters and refuses unless the derived address equals `covenantAddress`. It
also checks the quoted receiver, sender and asset against what the caller asked
to pay, and that `topup`, fare currency/asset/units and `locktime` are within the caller's
authorisation.

A verifier should pass its own arkd's `unilateralExitDelay` as `expect.minExitDelay`
to `verifyQuote`, `verifyReceiveQuote` and `verifyIncomingClaim`, which then refuse
an `exitDelay` of another type or a smaller value. Without it, a Taxi could quote an
exit delay below arkd's floor, and arkd would then refuse every off-chain spend of
that covenant: griefing, not theft.

The floor is a `RelativeTimelock`, not arkd's bare number, typed by the same `< 512`
rule the Taxi quotes with: below 512 is blocks, otherwise seconds. `exitTimelock`,
exported by `@arkade-taxi/client`, builds it from arkd's `unilateralExitDelay`. An
`exitDelay` of the other type is refused rather than compared across domains, even when
its number is larger.

The address check alone is not sufficient. It is only meaningful once the client
has pinned `serverKey`, which every collaborative leaf is tweaked from, against
the value it already trusts — otherwise an operator could name a signer it
controls and the derivation would agree with itself.

The client API is shaped to make skipping this awkward: submitting a lockup
requires a value obtainable only from `verifyQuote`.

## Transaction-building constraints

These come from the upstream covenant work and cost several iterations to find:

- **Never put two outputs with the same script in one transaction.** Sighash
  commits to the prevout amount and the wallet resolves inputs by script, taking
  the first match, so the second output signs for the wrong amount.
- **Wait on the outpoints, not the transaction.** A transaction is returned
  before arkd has registered its outputs as spendable.
- **`PrevArkTxField` must be set per input**, or `OP_INSPECTINPUTSCRIPTPUBKEY`
  cannot resolve the input it inspects — it reads the virtual-output prevout
  script path, not the generic one.
- **A covenant spend reveals the other scripts.** arkd recognises a tweaked key
  only by a script hash it has been shown, so each covenant input carries the
  other four Arkade Scripts' hashes in its `arkadetweak` PSBT field. The script
  packet (extension packet type `0x01`, the SDK's `EmulatorPacket`) names the
  script arkd's signer runs.
