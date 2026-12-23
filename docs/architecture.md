# Architecture

## Roles

| Party                   | Holds               | Role                                                                                                |
| ----------------------- | ------------------- | --------------------------------------------------------------------------------------------------- |
| Sender wallet           | asset, maybe sats   | requests the transfer, signs lockup inputs, can refund                                              |
| Operator (this service) | sats, agreed fares  | fronts `topup`, co-signs lockup, sweeps on timeout                                                  |
| Receiver wallet         | —                   | claims via `recycle` or `purchase`; offline at payment time                                         |
| Arkade Service (arkd)   | Arkade operator key | its signer signs every leaf but the emergency exit, each only once that leaf's Arkade Script passes |

A sponsored direct send keeps these roles but drops the covenant: the joint
transaction pays the receiver's own address, so the receiver does nothing and
the operator collects its fare in the same transaction instead of being
repaid later. Sponsored advances share the `advances` table (`kind:
'sponsored'`, `locked` terminal) and the quote reservation, leased
submission, and observation machinery; the sweeper, watcher, and claim feed
only serve covenant rows, and exposure counts only in-flight sponsored
contributions.

A wallet integrating this needs connectivity to **arkd**, not only to the
operator. `GET /v1/info` returns arkd's endpoint and the Arkade operator key,
because a client cannot re-derive the covenant address without that key.

## Why the service is small

Receive quotes publish the operator's reserved funding and payout script. A
caller builds and signs a complete graph, then `/v1/fills` validates the
operator's reserved inputs, repayment covenant and fare. The operator signs
last and submits without learning swap terms or decoding offers. The swap
assembler belongs to `@arkade-os/swap`; caller and receiver verify their own
economics. Transfer and sponsored-transfer builders remain operator-owned.

Fill reconciliation observes the persisted graph after a restart or lost
reply. Settlement requires the exact covenant and operator payouts. A graph
with an ambiguous provider outcome keeps its reservations until settlement or
proof of a conflicting spend; its unresolved liability gates readiness.

Because the operator cannot censor a claim, the API surface is minimal: quote,
lockup, status. Claim and refund have no endpoints at all — they are client-side
by construction. The service watches for the spend and reconciles its ledger.

What remains is not request routing. It is **capital management**:

- an inventory of operator VTXOs to source `topup` from
- a ledger of outstanding advances
- a sweeper that runs the permissionless recovery leaf after `locktime`
- exposure caps that decide when to stop quoting

The sweeper is the only component whose failure costs the operator money rather
than merely blocking a payment.

## Ledger

```
quoted → locking → locked → { recycled | purchased | refunded }
   └──→ expired       └──→ recovering → recovered
```

Quotes reserve exact operator outpoints and admission capacity atomically;
unsubmitted expired quotes release those reservations. `locking` and
`recovering` are durable intents. `locked` requires the exact spendable indexed
covenant outpoint, and every funded terminal state requires the matching
canonical spend, signatures, scripts, assets and repayment. `expired` requires
no canonical spend: an unsubmitted quote reaches it when its deadline passes.
Submission responses and stream notifications alone cannot establish a funded
terminal state.

`locking` is durable submission intent. It never returns to `quoted`: a crash or
provider timeout can hide a transaction that already exists. Its internal
submission phase advances from `claimed` to `prepared`, then `finalized`. Each
phase stores the exact signed envelope before the single network effect: the
lockup sends its owner-signed checkpoints, so arkd finalizes inside `submitTx`
or persists nothing at all.

A leased background worker resumes only that persisted graph. It never inspects
an error to decide what happened. When a reply does not name the expected txid,
the worker reads the ledger instead: the expected output means final, unspent
inputs mean arkd holds nothing and the identical payload is safe to resend, and
an input spent by another transaction is a conflict that can never confirm.
Inputs spent by our own txid with no output yet are projection lag, which clears
on the next attempt. A conflict whose operator inputs are all unspent was caused
by the sender moving its own coin, so that one advance expires and releases its
reservations without pausing admission. Every other outcome but `finalized`
retries the identical payload after bounded exponential backoff under its own
failure code. A token-bound heartbeat renews ownership during slow signing
and submission; losing the token prevents the worker from starting another
effect or persisting its stale result.

The signed envelope is decoded strictly, rejects duplicate JSON keys, and is
re-encoded with recursively sorted keys. Its digest covers exactly those
canonical persisted bytes, so transport whitespace or valid outer-base64
padding differences cannot strand a claim. A deterministic graph/signature
validation failure changes the internal phase to `failed` and pauses admission
instead of retrying. All local prepare failures,
including a signer rejection or a malformed, mutating, non-DEFAULT, or invalid
signer result, are permanent because the SDK identity contract exposes no
distinct transient signer-infrastructure error. A lost reply needs no readback:
the output at the expected outpoint is the only proof of finality, and arkd
writes it only once the transaction is final.
Readback is restricted to proved operator input ownership and passes the same
strict graph validation. Exact retries and finalization remain a live
deployment E2E requirement.

Submission and recovery phases describe durable facts in the v1 schema.
Missing or malformed signed facts retain reservations and block automatic
submission until their actual network outcome is established.

The reconciler promotes `locking` to `locked` only after observing the exact
spendable covenant outpoint and retains the operator-input reservations while
the result is ambiguous.

## Exposure

Outstanding capital is the sum of `topup` over `locking`, `locked` and
`recovering` advances. Quoted reservations consume admission capacity separately.
Neither a timeout nor a successful recovery POST releases financial exposure;
canonical observation closes it. The real risks are capital lockup and recovery
failing.

## The locktime constraint

The covenant output is itself a virtual output with a batch expiry, and it
**cannot be renewed by the operator alone**: renewing means spending it, which
means satisfying a leaf. So `locktime` must be derived from the covenant VTXO's
expiry with margin, and the service must refuse to quote when it cannot leave
enough.

Taxi owns the guarantee that its covenant VTXOs are recovered before batch
expiry. It persists the exact funding, covenant and recovery facts, enforces
`recovery locktime + execution budget < batch expiry`, checks that invariant at
startup, and refuses unsafe admission. Height deadlines use chain height; time
deadlines use chain median time past. The units are never converted or compared
across domains.

The sweeper schedules eligible work by deadline urgency. Atomically persisting
the exact recovery intent changes `locked` to `recovering` with phase `prepared`,
before the reclaim goes to arkd. The Taxi signs the reclaim and its checkpoint,
so arkd finalizes it inside one `submitTx`. A reply naming the expected txid
advances the phase to `submitted` while the state remains `recovering`; the
canonical watcher alone establishes `recovered`. If it sees the prepared reclaim
land before a reply is on record, it records `submitted` with it, at the time of
that observation. After any other reply or error
the worker reads the ledger instead. An indexed output at the expected txid is
also `submitted`. An unspent covenant means arkd holds nothing, since a refused
submit persists nothing, so the exact graph is resent. A covenant spent by the
reclaim with no output yet is `recovery_submission_pending_unfinalized`; one
spent by another transaction is `recovery_input_conflict`, and the watcher
classifies that spend. Each retries with backoff and none pauses admission. A
conflict does not block readiness either: any claim or refund that lands first
causes one. The worker resumes retained graphs after restart. Warning and
critical headroom appear in readiness and admin diagnostics; critical or expired
work automatically pauses admission.
Admission inventory degradation does not prevent recovery using fresh verified
provider identities and chain clocks.

The deployed Arkade Service must supply its special covenant settlement
behavior. That is an external assumption, not a Taxi implementation or a
capability advertised by `/v1/info`. A dedicated upstream forfeit mechanism is
out of scope. The full master-stack E2E proves covenant spends and recovery
before expiry for the recorded provider images; operators must maintain those
dependencies and enough execution headroom in production.

## The emergency exit

The covenant's last leaf is an [emergency exit](protocol.md#emergency-exit) that
does not need arkd. Nothing in the service spends it, and it has two limits:

- It rescues the sats. The asset is currently not preserved by an on-chain exit.
- An unroll kills the off-chain claim immediately: the receiver's `recycle` and
  `purchase` stop working at once.

An unroll is a `covenant_unrolled` warning, not a pause or a readiness blocker.
The advance stays `locked` with its top-up still exposed, and its funds can exit
only on-chain through this leaf.

## Trust

The client verifies rather than trusts. `verifyQuote` independently rebuilds the
covenant from the quoted parameters — using the same package the operator used —
and refuses unless the derived address matches.

That check is only worth something if the client also pins the Arkade operator
key against the one it already trusts. Otherwise a Taxi could name a signer it
controls, and the address check would be self-consistent and worthless.

One key guards every collaborative leaf. arkd's signer runs a covenant leaf's
Arkade Script and only then signs with the Arkade operator key tweaked by that
script; no other signer runs the script. A spend that breaks a covenant
therefore needs arkd's signer alone. The Taxi's own signing key appears on two
leaves: the reclaim, which it signs beside arkd's signer so that nobody else can
submit it, and the exit leaf, which the sender and the Taxi sign without arkd.

## Naming

| Key                | Taxi TypeScript and wire                      | `.ark` input            | SDK 0.5.21                      | These docs                    |
| ------------------ | --------------------------------------------- | ----------------------- | ------------------------------- | ----------------------------- |
| arkd's signer key  | `serverKey`, `serverPubkey`; wire `serverKey` | the built-in `operator` | `operatorKey`, `<OPERATOR_KEY>` | the Arkade operator key       |
| Taxi payout key    | `operatorKey`                                 | `taxiPayoutKey`         | —                               | the operator's payout key     |
| Taxi signer key    | `operatorSignerKey`                           | `taxiSignerKey`         | —                               | the Taxi's signer key         |
| script-tweaked key | —                                             | `tweak(operator, f)`    | `<OPERATOR_KEY:f>`              | operator key ⊕ script, `OP⊕f` |
