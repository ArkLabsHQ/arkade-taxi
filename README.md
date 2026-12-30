# arkade-taxi

Dust-free transfers on Arkade. An operator fronts the dust unit; a covenant guarantees repayment.

Taxi provides joint-funded lockups, wallet-side claims and refunds, durable
submission, canonical spend observation, and automatic recovery. It runs as one
Docker service with SQLite on persistent `/data`. See the [runbook](docs/runbook.md)
for deployment and recovery operations and [verification](#verification) for the
acceptance gate.

## The problem

A sender holds an asset but no bitcoin, or wants to send a sub-dust amount of
bitcoin. Arkade already permits this — sub-dust outputs (`OP_RETURN <xonly>`,
value in `[vtxoMinAmount, dust)`) exist and the SDK routes below-dust sends into
them. Two things make that unsatisfying:

- On a default-configured service the window is empty: `resolveMinAmounts` sets
  `vtxoMinAmount = dustAmount` when unset.
- Where the window is open, `OP_RETURN` is unspendable on-chain, so the receiver
  holds a virtual output they can never unilaterally exit.

So the covenant's job is not to make sub-dust payments possible — they already
are — but to **let a receiver end up with a fully exitable VTXO without the
sender funding the dust**.

The operator fronts that dust, like a taxi fronting the fare, and is repaid when
the ride ends.

## The covenant

One covenant, six leaves, compiled from
[`contracts/dust_covenant.ark`](packages/covenant/contracts/dust_covenant.ark).
Leaf order fixes the merkle root, so it is part of the address.

| #   | Leaf           | Closure                                              | What it does                                                                         |
| --- | -------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 0   | `recycle`      | `Multisig[OP⊕recycle]`                               | receiver merges the covenant into an account they own, repaying the operator in sats |
| 1   | `purchase`     | `Multisig[OP⊕purchase]`                              | receiver keeps the whole covenant; the operator was paid at lockup                   |
| 2   | `repayRefund`  | `Multisig[sender, OP⊕repayRefund]`                   | sender cancels: the loan is repaid and the rest returns to the coin they brought     |
| 3   | `reclaimWhole` | `CLTV(L) + Multisig[taxiSignerKey, OP⊕reclaimWhole]` | after the deadline the whole lockup goes to the operator                             |
| 4   | `renew`        | `Multisig[OP⊕renew]`, intent-gated                   | re-dates the funding coins without moving the covenant                               |
| 5   | `exit`         | `CSV(E) + Multisig[sender, taxiSignerKey]`           | emergency only; no output constraint, and currently does not preserve an asset       |

`OP` is the Arkade operator key, arkd's signer key (`serverKey` on the wire).
`OP⊕f` is that key tweaked by function `f`'s Arkade Script,
`lift_x(OP) + TaggedHash("ArkScriptHash", script_f)·G`; arkd's signer
(`arkd-signer`, arkd 0.9.27 or later) signs for it only once that script passes.
The order is the compiled artifact's. The `claimMode` constructor input (0 both
claims, 1 `recycle` only, 2 `purchase` only) is compiled into `recycle` and
`purchase`, so a forbidden claim fails in script. `E` is arkd's unilateral exit
delay, counted from the unroll's confirmation; `taxiSignerKey` is the Taxi's own
signing key, not its payout key (see the
[naming map](docs/architecture.md#naming)). `L` is a wall-clock deadline
measured from the quote, not a margin inside the funding coins' batch expiry —
it deliberately outlives them, so a renewal cannot push the Taxi's own claim
out. arkd itself refuses a reclaim before `L` with `FORFEIT_CLOSURE_LOCKED`.

### Four properties worth understanding before reading the code

**On leaves 0-2 the operator is a payout destination, never a signer.** None of
them carries the operator's key in a multisig — it appears only inside
covenant-pinned outputs. So the operator **cannot censor a claim**: a receiver
spends with arkd's signature alone. The operator must be reachable at lockup and
is irrelevant afterwards, except to sign its own reclaim or co-sign an emergency
exit.

**Leaf 3 pays the operator, and the custody ledger is what makes that safe.**
Unlike leaves 0-2, `reclaimWhole` names the operator as the sole payee, so a
delivery that is never claimed leaves the Taxi holding sats it does not own. The
reclaim therefore opens a `custody` row naming the recovery owner — the payer on
the sender-paid rail, the receiver on the receive rail — and what is owed to
them. `packages/app/src/custody.ts` releases it.

**Transfer principal stays with the receiver or sender.** The operator lends
sats and receives the covenant's pinned sats repayment. A separately authorized
fare at lockup can be denominated in sats or an allowed asset. A sats fare is
paid from the sender's change, and an asset fare from sender asset funding;
both are operator revenue. Every covenant payout is a whole dust unit or more,
so a sub-dust fare is refused rather than paid to an `OP_RETURN` script.

**No fee is expressible inside the covenant.** `recycle` pins the operator's
output to _exactly_ `topup`, not a satoshi more. A sender-funded asset fare is
collected at lockup as a separate output in the verified funding graph. The quote binds
the fare currency, asset and exact units as well as the principal.

## Layout

| Package             | What it is                                                           |
| ------------------- | -------------------------------------------------------------------- |
| `packages/covenant` | script builders, taptree, address derivation, golden vectors         |
| `packages/core`     | policy, pricing, ledger state machine — pure, no I/O                 |
| `packages/db`       | SQLite persistence                                                   |
| `packages/protocol` | wire types shared by client and service                              |
| `packages/client`   | wallet-facing SDK                                                    |
| `packages/app`      | HTTP service, operator wallet, reconciliation, recovery and admin UI |

## Transfer lifecycle

The quote atomically reserves operator inputs and capacity. The client verifies
the complete funding graph against independently trusted provider identities,
then signs only sender inputs and sender checkpoints. Submission persists the
exact signed envelope before a worker performs the provider calls. An identical
retry is idempotent; an ambiguous outcome retains its reservations and exact
graph across restart.

Taxi records `locked` only when the exact covenant outpoint is observed
spendable. The receiver can `recycle` or `purchase`, and the sender can refund.
These wallet operations go to arkd directly. An offline receiver does not need
to participate in lockup. Taxi records terminal states only after validating
the canonical spend, including its signatures, outputs, assets and repayment.

Taxi guarantees recovery of its covenant VTXOs before batch expiry through
admission headroom checks, persisted tagged deadlines, deadline-prioritized
recovery, restart reconciliation and warning/critical alerts. Operators must
keep recovery dependencies available and respond before the execution budget
is exhausted; an unspent covenant at expiry is a critical incident.

The deployed Arkade Service's special covenant settlement is an external
assumption. Taxi does not implement it, and a dedicated upstream forfeit
mechanism is outside Taxi's scope. Provider identity/version checks cannot
certify this assumption: the complete live covenant-spend suite is a deployment
gate. See [architecture](docs/architecture.md) for the exact boundary.

## Payment URIs (BIP321)

Taxi requests ride on the wallet's existing BIP21 encoding
(`arkade-os/wallet` `src/lib/bip21.ts`: `encodeBip21Asset`), plus a `taxi`
param naming who repays the carrier. `assetid` is the 68-hex asset id; when
present `amount` is decimal asset units, otherwise BTC.

```
bitcoin:?ark=<ark1...>&assetid=<68-hex>&amount=<units>&taxi=receiver
bitcoin:?ark=<ark1...>&assetid=<68-hex>&amount=<units>&taxi=sender&taxiurl=<url-encoded-taxi>
```

`taxi=receiver` says the receiver repays the carrier with its own coin
(recycle); `taxi=sender` says it cannot. `taxiurl` names the Taxi only when it
is not the wallet's default for the network. BTC sub-dust taxi omits `assetid`
(`amount` is BTC as usual). Query keys are case-insensitive and the first
occurrence wins. The params are a hint: an unknown `taxi` value or a `taxiurl`
that is not http(s) reads as no Taxi, and a wallet that ignores them pays a
plain Arkade send. Trust in the Arkade operator key still comes from pinned
wallet config, never from the URI.

## Client integrations

Taxi can [fund a caller-built transaction](docs/fills-js.md) without a swap offer or a contract version. The caller chooses and authorizes its own inputs. Taxi checks its quoted covenant, its change and the Arkade transaction before signing its reserved inputs.

Use [the wallet adapter](packages/client/WALLET.md) for QR requests, direct sends, history, claims and returns. The planner withholds a link's custom service until the payer approves its exact URL for that payment.

Solvers can opt into Taxi-funded Bitcoin-to-asset delivery with `createTaxiCarrier` from `@arkade-taxi/client/fills`. The Node adapter provides quoting, signing, settlement, replay and conflict handling. The solver supplies its offer builder, wallet, price policy, durable attempt store and inventory reservations. Restore outstanding pins with `restoreCarrierAttemptPins` before making those coins available to new quotes. When disabling new Taxi quotes, use `createTaxiCarrierObserver` to reconcile existing attempts. Ordinary wallet sends do not require a solver.

If operators can park a fill, implement `CarrierWriteGuard.startCarrierWrite` from `@arkade-taxi/client/fills` on both the live and observer stores. Under the same lock used to park the row, verify that the fill is active and the saved attempt matches `expected`. If either check fails, throw without calling `start`. Otherwise call `start()` once, release the lock, then await and return its result. Parking cannot cancel a request already in flight.

Use `observeDelivery(row)` on parked submissions. Both adapters check the original graph and recipient output. If a cancellation was already sent, they can also verify its saved transaction against the reserved inputs, the solver’s return script and output zero in the indexer. Observation never signs, submits or retries a spend.

The store must check that the saved attempt still matches before recording either outcome. Record the receipt atomically in `settleCarrierAttempt` for a delivery. For a proven cancellation, use `refuseCancelledCarrierAttempt` to mark the attempt cancelled and the fill refused. The observer returns `pending` for a cancellation because there is no delivery receipt. The SDK keeps inputs reserved until the store confirms an outcome.

Use `@arkade-taxi/client/fills/storage` for persisted attempt codecs without importing the Node network transport. Keep the existing signed transaction and outstanding coin reservations across restarts.

## Development

```bash
pnpm install --frozen-lockfile
pnpm -r build
pnpm typecheck
pnpm lint
pnpm test
pnpm format:check
```

Run all five gates. `build` passing while `typecheck` fails, and the reverse,
both happen.

The service, client and covenant pin `@arkade-os/sdk@0.5.21` from npm. The test
suite uses `@arkade-os/swap@0.1.23`, which depends on that same SDK.
The committed lockfile pins dependency integrity;
install with `pnpm install --frozen-lockfile`. The E2E harness builds and packs Taxi's
client, covenant and protocol packages, then installs those exact tarballs in a
fresh consumer and verifies their identity and resolution before testing.

Taxi is unreleased: every package is version `0.0.0`. Use client, covenant and
protocol packages built from the same commit as the service; the client refuses a
service that speaks a different wire `protocolVersion`.
Worker wallets require the same SDK version in the page and worker. Reload
existing tabs after updating the worker so both sides use the scoped requests.

Recompile the covenant from its Arkade source and prove no byte moved:

```bash
pnpm artifact && git diff --exit-code packages/covenant/contracts packages/covenant/src/dust-covenant-artifact.ts
node packages/covenant/test/engine/run.mjs
```

The diff, not the compiler tag, is what pins the covenant's bytes: `arkadec`
v0.1.1 is pinned by digest in `scripts/get-arkadec.mjs`, and a tag can move.
The engine run executes the leaves in the pinned Arkade Script engine, the one
arkd's signer runs, rather than comparing bytes, so it fails when a leaf's
semantics change while its bytes still match a stale fixture.

## Verification

The covenant is compiled from `contracts/dust_covenant.ark` and its committed
artifact is diffed on every CI run; `test/vectors.json` pins the leaf bytes
and addresses for every shape the covenant takes. The mutation guards were each
observed to fail before being reverted.

The acceptance gate additionally runs real joint lockups, all claim and
refund paths, premature and eligible recovery, lost responses, duplicate POSTs,
restarts, provider outages and pre-expiry warning/critical recovery against a
fresh, unpinned `ArkLabsHQ/arkade-regtest` `master` checkout, with arkd,
arkd-signer and arkd-wallet pinned to v0.9.27 by digest:

```bash
pnpm e2e:stack
node e2e/assert-ran.mjs e2e-results.json
```

All 28 shared scenarios, five isolated scenarios and three integrity assertions must pass,
with zero skips, using the built production image and packed client. The
harness records the exact master SHA, source identity, image identities and
SDK version in `e2e-artifacts/stack.json`; retain it with the results and logs.
It owns a unique project and leaves existing regtest resources untouched.

For a local Alice/Bob pass without Solver or swap offers:

```bash
pnpm e2e:stack --direct
```

`--direct` requires all 23 direct Taxi scenarios and the three integrity assertions.
It is local only; CI continues to require the complete suite. The harness records
the selected IDs and image identities in a unique `e2e-artifacts/direct-<run>/stack.json`
and publishes its results alongside it. Verify those results with
`node e2e/assert-ran.mjs --direct e2e-artifacts/direct-<run>/results.json`.

Wallet browser tests run from the wallet checkout with its pinned solver, Taxi,
regtest and provider images, as described in that repository's README:

```bash
node --experimental-eventsource scripts/taxi-native-ci.mjs "Google Chrome"
node --experimental-eventsource scripts/taxi-native-ci.mjs "Mobile Chrome"
```

That harness uses its own isolated stack and Electrum endpoint. Append `--manual`
for an interactive local session; its printed stop endpoint triggers owned cleanup.

Repeat the entire gate against current regtest
master after updating providers or artifacts. A successful run proves that
recorded provider combination. See [E2E instructions](e2e/README.md).

## License

MIT
