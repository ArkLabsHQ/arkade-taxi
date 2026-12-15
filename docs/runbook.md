# Runbook

Run one Taxi process with persistent SQLite storage. A covenant's reclaim CLTV
is a wall-clock deadline measured from the quote and outlives the funding coins,
so what races their batch expiry is the renewal, not the reclaim: operate the
recovery worker, keep renewals current, and act on headroom alerts before the
execution budget runs out. The deployed Arkade Service's special covenant settlement is
an external assumption. Taxi does not implement that settlement, and a
dedicated upstream forfeit mechanism is outside this service's scope.

Operator proceeds are separate: a background collector validates fare and
repayment receipts against terminal persisted advances and consolidates only
those canonical wallet receipts, plus an ordinary unreserved operator coin
when required. It uses SDK `Wallet.settle`, preserves all asset groups and
never spends a covenant, sender or receiver input. Keep spare bitcoin-only
VTXOs above `TAXI_OPERATOR_MIN_RESERVE_SATS` available for carrier consolidation.
Collection prefers an existing spendable asset-bearing operator carrier, retaining
every asset group, before using bitcoin-only reserve. This avoids progressively
turning quoteable reserve into separate asset carriers. Keep distinct bitcoin-only
coins for quote funding and the minimum reserve after creating the first asset
carrier; the asset-bearing self-output is not quote inventory.
Reserve accounting applies the same expiry headroom as quote funding. Reusing an
asset carrier or other non-quoteable standard coin does not consume that reserve,
so collection can continue while quote admission is already reserve-blocked.
The collector rechecks current headroom and unreserved inventory before settlement
and registration, including after restart. `proceeds_reserve_unavailable` retains
the original job and reservations until sufficient safe reserve is available.
Collection batches also respect the advertised `vtxoMaxAmount`: excess receipts
wait for a later batch, and an oversized carrier is not selected. If no valid
output fits, `proceeds_output_limit_exceeded` blocks submission. A previously
authorized job that exceeds a changed limit stays reserved; do not edit its plan
or clear reservations to bypass the blocker.

Taxi also prepares plain bitcoin inventory automatically. When there are fewer
than eight eligible working coins, it can split one larger unreserved operator
coin into at most eight outputs to its own address. A single sufficiently funded
coin can bootstrap the service; separate deposits are not required. The split
keeps a reserve output and spendable working outputs, respects provider limits
and the same settlement fee cap, and uses the collector's durable input fences
and submission evidence. Pending outputs are never quote inventory: a job's
inputs stay reserved until it completes, so quotes skip them and use the normal
reserve rule.
Reserved, asset-bearing, renewing and short-lived coins are not split. A
failed submission retains its job and input reservations across restart.

Inspect `proceeds` in `/health`, or `readiness.proceeds` in the admin port's `/admin/api/status`:
it reports the active job,
state, blocker, exact authorized fee and commitment. A collection job in flight
does not close readiness; only the collector's own blocker does, and `/ready`
reports that blocker, such as
`proceeds_output_pending`. Existing covenant recovery continues independently.
The fee cap defaults to zero; `proceeds_fee_cap_exceeded` requires deliberately configuring
`TAXI_PROCEEDS_MAX_FEE_SATS` for the deployment's settlement fees. Existing
jobs retain their original authorization. A failed settlement keeps its inputs
reserved until every input and its spendable output prove completion, or until the
collector drops the job as described below.

A job's plan is immutable: the same inputs, outputs and fee. So a settlement that
fails after Taxi entered the network is retried automatically, including a
`BatchFailed` another participant caused. The retry waits until the inputs are
observed unspent and unsettled, no local SDK record of the job is unresolved, and the
job has no recorded commitment. arkd refuses an intent that duplicates a live intent's
input and refuses spent inputs (v0.9.27 `RegisterIntent`, through its intent store's
`Push`), so a retry cannot double-register, and whichever intent lands produces
the planned outputs that `confirmOutput` verifies. SDK intents carry no expiry
(`expire_at: 0`) and arkd never expires a queued one, so expiry is never waited on.
A job that already recorded a commitment only ever verifies: it reports
`proceeds_output_pending` and never re-registers. An unresolved SDK record waits as
`proceeds_intent_pending`, and on every such tick the collector asks the SDK's own
stale-intent pass to run (`reconcilePendingBatchRegistrations`) rather than waiting for
the next wallet start or stream reconnect: that pass deletes the registration at arkd
and cancels the record, after which the plan is retried. It skips any intent whose
inputs a settlement on this wallet instance still holds, and every intent it can see is
one that same wallet's `settle` persisted, so it does not cancel work in flight; a
retired wallet's settle is invisible to a new instance's pass. The wait is bounded by
the grace below in any case, because that pass can also leave a record in a state this
collector never reads as resolved.
Taxi still marks network entry durably and independently of SDK intent storage, which
is what keeps a job that reached the network out of the lease-free cancellation path.

Every failure is logged through the production logger as a sanitized message and code.
A failure past network entry waits one ban window — the greater of `TAXI_RECONCILE_INTERVAL_MS` and eleven advertised
session durations — then doubles, because a settlement that dies mid-batch can convict
the operator script and enough live convictions ban it for every flow. That wait is
in memory only, so a restart retries at once.

A cause no retry of the stored plan can clear drops the job instead: the job row, its
input reservations and its local intent records are deleted, and the next tick plans
the collection again from current facts. That covers `proceeds_inputs_aged` — which
releases the inputs for renewal — `proceeds_fee_authorization_changed`,
`proceeds_output_limit_exceeded`, `proceeds_fee_cap_exceeded`, `proceeds_plan_invalid`,
`proceeds_input_facts_changed`, `proceeds_input_unavailable` and
`proceeds_intent_inputs_changed`, and it covers a job whose input was spent outside any
batch, which can never complete. A drop happens on the same evidence as a retry, for an
entered job too: no recorded commitment, no unresolved local SDK record, and the inputs
either all unspent and unsettled or one spent with no commitment. Every drop is logged
through the production logger as `proceeds collection failed` carrying the cause code,
once the job is gone, and that line is the alarm: a job that keeps being dropped and
re-planned is reporting a cause that keeps recurring. A cause first reported as a failed
tick appears again when its drop lands, with the error `proceeds job dropped, planning
the collection again`. A drop does not shorten the ban-window wait of a job that
had entered the network, so the replacement plan still waits it out.

Every wait on state the collector cannot produce is bounded by one grace period of the
greater of ten reconcile intervals and one ban window, measured in memory from when the
wait was first seen — a restart only delays the drop. That covers an input settled by a
commitment while the plan's others are not (`proceeds_partial_settlement`), a recorded
commitment whose outputs never project (`proceeds_output_pending`), and an unresolved
registration (`proceeds_intent_pending`). Outstaying the grace drops the job through the
same path and alarm. A stored plan that no longer holds is dropped at once, because
nothing is left to verify against it; it is never verified against.

What is left is bounded by its own cause clearing rather than by a timer: a retryable
cause that keeps recurring (`proceeds_collection_failed`, `proceeds_reserve_unavailable`,
`proceeds_provider_unsafe`, `proceeds_chain_tip_invalid`) keeps retrying the same plan,
`proceeds_inputs_missing` retries while an indexer omits a plan input, and the discovery
guards below hold planning. None needs a step from an operator, but each holds the
collector's one job slot while it stands.
Do not delete reservations or reset submission markers. Reconcile
Taxi's evidence, SDK records and authoritative inputs with the Arkade operator
before any manual repair. Back up both `proceeds_*` and `taxi_sdk_*` with the
advance ledger, and drain collection before key rotation.

Receiver feed sampling and projection failures log a stage and safe error code
through the production logger. The stream still returns only a generic error;
raw claims, receiver keys, proofs and exception payloads are not logged.

## Deployment

### First deployment

Taxi has one initial schema. Start with a new database path and client, covenant
and protocol packages built from the service's commit. Existing development
databases, including any created before the [schema runner](#schema-migrations),
are refused without schema or data conversion.
Preserve any development records needed for investigation; the service does not
erase them automatically.

Verify the tested image, package hashes, policy, startup reconciliation and
readiness before admitting payments. Keep the database on its persistent volume.

Build and verify the image before admitting funds:

```bash
pnpm -r build
pnpm typecheck
pnpm test
pnpm format:check
pnpm e2e:stack
node e2e/assert-ran.mjs e2e-results.json
docker build -t arkade-taxi:local .
```

The complete E2E uses the production image and packed client. Retain
`e2e-artifacts/stack.json`, results, Taxi logs and stack logs together: the
manifest identifies the exact freshly cloned regtest master SHA and images.
Provider identity and health alone do not prove the external settlement
assumption. Repeat the live deployment gate after changing providers.

Supply `TAXI_OPERATOR_PRIVKEY` from a secret manager in the process environment.
Store the other [environment settings](environment.md) in an access-controlled
deployment configuration. `/data` must be durable and writable by UID/GID
`10001:10001`; it contains both Taxi's ledger and the public SDK wallet tables
(`taxi_sdk_*`). Keep the private key backup separately. The key is not stored in
SQLite or diagnostic artifacts.

For example, after a secret-aware launcher has populated the environment:

```bash
docker run --name taxi --restart unless-stopped \
  --mount type=volume,source=taxi-data,target=/data \
  --env-file /secure/taxi/public.env \
  --env TAXI_OPERATOR_PRIVKEY \
  --env TAXI_ADMIN_PORT=8081 \
  -p 127.0.0.1:8080:8080 \
  -p 127.0.0.1:8081:8081 \
  arkade-taxi:local
```

Deploy by immutable image digest, not by tag. The image runs as
`10001:10001`, defaults to `/data/taxi.db`, and starts `dist/cli.js serve`.
Graceful termination drains owned work and preserves durable intents. Do not
start another writer against the same database during shutdown or restore.

A trusted reverse proxy owns TLS and authentication. The admin console listens
only on [`TAXI_ADMIN_PORT`](environment.md#taxi_admin_port), never on the public
port, and authenticates nothing: route operators to it through the proxy alone.
Remove any inbound `X-Taxi-Operator`, replace it with the authenticated operator
identity, and prevent direct access to the backend ports. Taxi validates and audits this
header but does not authenticate it. Request JSON cannot choose the actor. A plain
basic-auth proxy needs no header: without one, Taxi records the user name from the Basic
`Authorization` header the proxy forwards (Traefik's `basicAuth` does unless
`removeHeader` is set). With Traefik, `headerField: X-Taxi-Operator` on the `basicAuth`
middleware forwards the authenticated user as that header even with `removeHeader` set,
which keeps per-operator attribution. If the proxy forwards neither, set
[`TAXI_ADMIN_OPERATOR`](environment.md#taxi_admin_operator) and Taxi attributes every
console change to that one name.

Pin the Arkade operator key independently of Taxi. Taxi resolves and pins
arkd's signer, network, dust and minimum amount, and refuses an arkd older than
0.9.27 with `server_version_unsupported`; it uses arkd's integrated indexer and
the SDK network's Esplora URL and address HRP. Taxi closes admission on provider
identity, parameter or capability drift. Clients independently verify the same
trust facts before signing.

A covenant renewal cannot pay an intent fee. Run arkd with its intent fees at
zero; otherwise the keeper fails with `arkd charges N sats per renewal and a
covenant renewal cannot pay a fee: set arkd's intent fees to zero, or covenants
expire unrenewed`.

### Renewal through an Executor

With `TAXI_DELEGATEE_URL` set, covenants renew through that Executor (v0.0.7).
It must hold the Taxi's renewal template,
`8d0941606995b298f90f07683eebe0330ed19e9866a0466a39beadbf86eb19eb`, which
declares the whole covenant artifact with every constructor input a template
variable. The Taxi uploads it when missing, which the Executor's public port
accepts only with `EXECUTOR_PUBLIC_REGISTRY=true`. Otherwise install it through
the Executor's admin API: `POST /v1/template` on the admin port, with `document`
holding the text of
`packages/app/test/fixtures/executor-v0.0.7/renew.template.json` as a string.
The Taxi checks this once, at startup: if the upload is refused, the template is
disabled or the Executor is unreachable, it logs `delegatee unavailable,
covenants renew in process` at error level, naming the template id, and renews
covenants itself. A template disabled while the Taxi runs shows as `covenant
renewal failed` errors instead. Either way, restart the Taxi once the Executor
is fixed to return to delegation.

The Executor renews a coin at `expiry − min(EXECUTOR_RESERVE, template window)`,
where `EXECUTOR_RESERVE` is its own setting (default 15 minutes). The template
window, its `before_expiry_seconds` (the Taxi's
`TAXI_RENEWAL_BEFORE_EXPIRY_SECONDS`), only makes the coin eligible. Keep the
reserve well below arkd's VTXO tree expiry: at or above it, every renewed coin
is due at once, the Executor renews each session, and its intents hold the coin
so receivers' claims are refused as busy. Set
`TAXI_EXECUTOR_RESERVE_SECONDS` to the Executor's `EXECUTOR_RESERVE`. While an
Executor is registered, the Taxi gives it a third of that lead past its renewal
time: the in-process keeper and the coin-expiry alarms (the warning, and the
critical one that pauses quoting) hold back until `lead − lead/3` seconds before
expiry, 600 s at the 900 s default, and the critical alarm comes at half that.
Past that handover the keeper renews in process. One rule, `renewalWindows` in
`packages/core/src/renewal.ts`, drives both. Without an Executor nothing
changes: the keeper renews at `TAXI_RENEWAL_BEFORE_EXPIRY_SECONDS`, capped at
half the coin's life, and the alarms use `TAXI_RECOVERY_BROADCAST_SECONDS` and
`TAXI_RECOVERY_CRITICAL_SECONDS`.

### Accepting shorter-lived payer coins

A coin the Taxi does not own is refused below the sender expiry floor, four
times the critical window above. The refusal names it
(`input 0 expires within the N-second headroom`) and startup logs the effective
value once as `sender funding expiry floor`. A wallet that delegates renewal to
an Executor renews much closer to expiry than that, so a Taxi renewing in
process, where the floor is eight hours, refuses such a wallet's coins in their
last eight hours. `TAXI_SENDER_MIN_EXPIRY_SECONDS` only raises the floor, up to
`TAXI_MIN_EXPIRY_HEADROOM_SECONDS`; to go **lower**, lower the critical window
itself, either way:

- register an Executor (`TAXI_DELEGATEE_URL`). Its handover holds the critical
  alarm back to half of `lead − lead/3`, which at the default 900 s reserve makes
  the floor 1200 s, and the Executor renews each covenant at `expiry − 900 s`;
- or lower `TAXI_RECOVERY_CRITICAL_SECONDS`, keeping
  critical < broadcast < `TAXI_MIN_EXPIRY_HEADROOM_SECONDS` and four times it at
  most `TAXI_MIN_EXPIRY_HEADROOM_SECONDS`. That also moves when
  an unrenewed covenant pauses quoting, so lower it only as far as a renewal
  reliably lands.

Do not go below four times what a renewal actually takes: a covenant inherits
its payer coin's expiry, is first due for renewal at half its life, and pauses
quoting if nothing has landed one critical window before expiry. Lending is
unaffected either way: the Taxi still commits no coin of its own inside
`TAXI_MIN_EXPIRY_HEADROOM_SECONDS`. The Taxi's change from such a lockup inherits
the short expiry too, and reports `vtxo_expiry_headroom` — closing admission —
once half that coin's own life has passed with no renewal, or once it is inside
the critical window, whichever comes first. A coin that was long-lived and has
merely aged into the headroom still reports it immediately, and so does one whose
birth or expiry the Taxi cannot read.

### Schema migrations

Every start applies the pending migrations in `packages/db/src/migrations/` in
one `BEGIN IMMEDIATE` transaction, so a second process opening the same file
waits, then finds nothing to do. Each applied migration is a row in
`schema_migrations` with its version, name, SHA-256 and time applied, and
`PRAGMA user_version` follows the newest. A failing migration rolls back whole.

Startup refuses, leaving the file unchanged:

- tables without `schema_migrations`: a database from before the runner
  (`user_version` 1) or another program's. There is no upgrade path; move the
  file aside and start on a new one.
- an applied migration whose name or checksum differs from the build's
  (`SchemaDriftError`).
- history newer than the build. Run a build that includes it.
- Taxi tables, indexes or constraints that differ from what the migrations
  create. Other tables, such as the SDK's `taxi_sdk_*`, are not checked.

To change the schema, add `packages/db/src/migrations/0002_<name>.ts` exporting
`{ version: 2, name: "<name>", sql: "…" }`, append it to `MIGRATIONS` in
`migrations/index.ts`, and pin its checksum in `packages/db/test/migrate.test.ts`.
Never edit a migration that has shipped: every start checks its checksum. There
is no down path, so [back up](#backup-and-restore) the database before deploying
a build that adds one. `0001` is edited in place until the first production
deployment; from then on it is frozen, and every change adds `0002`.

## Liveness, readiness and first admission

`GET /health` reports liveness after configuration/database initialization and
remains available during provider outages. Use it for the container healthcheck.
`GET /ready` reports operational readiness, including startup reconciliation,
fresh provider identity and clocks, usable reserves, submission/recovery
blockers and deadline headroom. Do not turn an upstream outage into a liveness
restart loop. Read its structured blockers, runtime and sweeper details.

First boot is paused, with zero caps and no asset rules. Through the
authenticated admin UI, configure the fee rules, limits and reserves, fund the
operator wallet, inspect synchronization and then resume. Resume refreshes
state and refuses while any safety blocker remains. Policy and operation
changes carry an audit actor.

Asset rules say what the Taxi carries and on what terms. The rule with
`assetId: null` serves sub-dust bitcoin; `"*"` serves any asset without a rule
of its own and never bitcoin. An asset's own rule always wins over `"*"`, so an
exact rule with `enabled: false` switches one asset off while `"*"` serves the
rest. Swap fills draw on the bitcoin rule whatever asset is swapped, so `"*"`
alone does not admit them.

A purchased carrier is never repaid. The console therefore refuses a `purchase`
or `either` rule offering a fare a payer can bring to 0 (flat 0, or a
percentage without a minimum) unless you tick "Give carriers away for free".
The service itself accepts such a rule, and the policy audit records the rule
exactly as saved. A sponsored direct transfer repays nothing whatever the claim
mode, so there a free fare always gives the carrier away; the console's guard
does not cover that case.

On a transfer, a positive sats fare is charged to the sender: the quote is
refused unless the sender's own sats cover the dust carrier and the fare, and
the lockup pays the fare to the operator out of the sender's change. A plain
bitcoin transfer's payment is the sender's sats, so it cannot carry a sats fare.
A sats fare is its own lockup output, so a covenant lockup quote refuses one
priced below `dust` as `fare_unavailable`: price it at or above `dust`, or leave
it at 0. This is the resolved fare, so a proportional rule whose `minUnits`
lands under `dust` is refused too.
Budget operator liquidity for the topup, asset-fare hosting sats and change
requirements. A sender-funded asset fare is operator revenue too. Changing fare
rules does not change these funding allocations.

The same asset rules also price receiver-paid fills. An asset fare rate at or
above a typical delivery refuses every such fill at fill-creation time, even
though the receive quote itself succeeds — size asset fare rates well below
expected delivery amounts.

## Monitoring and expiry response

Exposure includes `locking`, `locked` and `recovering` advances; quote
reservations consume operator inventory, and lockup claims atomically enforce
the outstanding-sat and concurrent-advance limits. A submitted recovery is not
repayment until its canonical spend is observed. Monitor active advance counts,
reserved capacity, `lastSuccessfulObservationAt`, `lastSuccessfulRecoveryAt`,
the latest recovery error, `sweeper.nearestDeadline`, `sweeper.blockers` and the
admin advance list's deadline details.

Deadlines are tagged `height` or `time`. A covenant's own CLTV is always
`time`; a funding batch expiry may be either. Compare height with verified chain
height and time with chain median time past, never wall-clock time or a guessed
blocks-to-seconds conversion. Warning defaults are 72 blocks or 43,200 seconds
remaining; critical defaults are 12 blocks or 7,200 seconds. While an Executor
renews, the coin-expiry alarms' seconds thresholds are capped at its
[handover](#renewal-through-an-executor), and critical at half of it. The
independent minimum admission headroom defaults are 144 blocks and 86,400
seconds.

Alert on `recovery_deadline_warning` and `covenant_renewal_missing`, and page
immediately on `recovery_deadline_critical`, `covenant_renewal_stopped`,
`covenant_unspent_at_expiry`, missing clocks, quarantined graphs or stale
recovery observations. A `covenant_renewal_*` code means the coin is nearing
batch expiry while the reclaim CLTV is still ahead: the remedy is a renewal. Critical/expired deadlines
automatically pause new admission. Recovery continues while admission is paused
or inventory is unsafe, provided recovery identities and chain clocks verify.

At warning: pause, inspect the exact advance/outpoint and deadline domain, check
arkd and arkd-signer availability and the inferred provider facts, then rescan.
Inspect the durable submission/recovery phase, failure code, attempt count and
next attempt. If retryable and no live lease exists, use the matching retry
operation. At critical: retain the pause, prioritize restoring the existing
recovery path and keep observing its exact transaction until canonical
repayment is recorded. An unspent covenant at expiry is a failed recovery
incident; preserve evidence and escalate to the provider. Never mark it repaid
or clear reservations to make readiness green.

A `covenant_unrolled` warning means a covenant went on-chain. It neither pauses
admission nor blocks readiness, and the sweeper leaves it alone. The advance
stays `locked` with its top-up exposed; its funds exit only on-chain through the
exit leaf, which the sender and the Taxi's signer co-sign. It keeps counting
against the outstanding-sat and concurrent-advance limits, and no operation
releases it yet: if unrolled advances crowd those limits, raise them in the policy.

A `covenant_spend_unfinalized` warning means arkd counts a covenant spent by a
transaction it accepted but never finalized: the spend's output is still not
indexed five minutes after the watcher first saw it. Anyone who submits a spend
two-step and stops there causes it, so it neither pauses admission nor blocks
readiness. The advance keeps its state until the output is indexed, when the
watcher books the spend, and the Taxi cannot reclaim the coin meanwhile. A
recycle or refund needs its submitter's own checkpoint signature, so only the
submitter can finalize it; the Taxi has no step that ends any stranded spend.
The five minutes restart when the Taxi does.

## Pause, rescan and retry

The admin UI exposes these audited operations. Their equivalent authenticated
routes on the admin port accept `POST` with `Content-Type: application/json` and body `{}`:

| Route                                      | Effect                                                  |
| ------------------------------------------ | ------------------------------------------------------- |
| `/admin/api/pause`                         | Pause admission while recovery and observation continue |
| `/admin/api/resume`                        | Refresh and resume only if all safety checks pass       |
| `/admin/api/rescan`                        | Refresh runtime, reconcile and prompt recovery          |
| `/admin/api/advances/:id/retry-submission` | Expedite the retained retryable submission phase        |
| `/admin/api/advances/:id/retry-recovery`   | Expedite the retained retryable recovery graph          |

The retry routes return 409 for live leases or incompatible phases. They do
not replace a graph, release reservations, clear quarantine or force a terminal
state. Repeated lockup POSTs must carry the identical signed envelope. A
successful rescan/retry response means the operation was accepted, not that
financial recovery is complete.

For `locking`, the worker resumes `claimed` or `prepared` facts. A lost submit
reply needs no lookup: arkd finalizes the lockup inside `submitTx`, so an
indexed output at the expected outpoint is the whole proof, and the worker reads
it rather than the error. `failed` phases require diagnosis; the
service will not manufacture missing signed facts. For `recovering`, a
`prepared` graph survives a timeout and restart, and a lost reply is settled the
same way as a lockup's: arkd finalizes the reclaim inside `submitTx`, so the
worker reads the indexed output; a `submitted` graph waits for canonical
observation. Do not edit leases, phases or signed artifacts by hand.
For a spent covenant still shown active, rescan and inspect the actual spending
transaction. The watcher verifies its leaf and outputs before classifying it.

`lockup_sender_input_spent` means the sender spent a coin the lockup needed, so
that lockup can never confirm. The Taxi ends only that advance: it moves to
`expired`, its reserved operator coins return to inventory, and admission stays
open, because pausing would let any quote-taker close the Taxi. Nothing needs
doing.

`lockup_submission_input_conflict` means one of the Taxi's own funding inputs is
no longer unspent while the advance is `locking`. The advance keeps retrying
under backoff. When another Arkade transaction spent that reserved coin, the
reconciler records `reserved_input_conflict` and pauses admission, because only
the Taxi signs for its own coins; read it as an inventory alarm.

`lockup_submission_pending_unfinalized` means arkd reports the lockup's inputs
spent by the Taxi's own txid while the output is still absent. One observation
cannot separate projection lag from a transaction arkd accepted and never
finalized, so the Taxi keeps observing and resending the identical payload with
backoff, and admission stays open. Lag clears within an attempt or two. A code
that survives many attempts is the residual case: only arkd can reach that
state and only arkd can leave it, because the Taxi never received the signed
checkpoints that would finalize it. Read a persistent one as an alarm on arkd
rather than a Taxi fault; there is no Taxi-side step that resolves it, and the
retries continue on their own.

`recovery_input_conflict` means another transaction spent the covenant before
the reclaim, typically a claim or refund that landed first. The watcher
classifies that spend and settles the advance from it. The code neither pauses
admission nor blocks readiness, because anyone who can spend the covenant can
cause it. Nothing needs doing unless the watcher raises its own code for the
same advance.

`recovery_submission_pending_unfinalized` means arkd reports the covenant spent
by the reclaim's own txid while its output is still absent. The Taxi signs the
reclaim's checkpoint, so arkd should finalize it inside `submitTx`, and lag
clears within an attempt or two. A code that persists means arkd holds the
reclaim accepted but unfinalized: only arkd can leave that state. The advance
stays `recovering` and the sweeper blocker stays raised while the Taxi keeps
observing and resending with backoff. Investigate: the reclaim's txid is the
advance's `recovery_expected_txid` column; check that transaction's state in
arkd.

Pause closes new admission, including new lockup acceptance. Existing durable
work, claims, refunds and recovery continue. Let unsubmitted quotes expire and
verify their reservations release before declaring the service drained.

## Topping up the operator wallet

The admin Funding card shows two addresses, and both fund the operator wallet
with no further step:

- Offchain: send sats or assets from any Arkade wallet to the Arkade address.
- On-chain: send bitcoin to the boarding address. The SDK's background
  settlement checks every minute and moves each deposit into the Arkade address
  in the next batch after it confirms, with the Arkade Service's intent fee
  deducted. The card shows a deposit as "On-chain unconfirmed", then "On-chain
  confirmed" until it is boarded. It loads only on demand; its "loaded" stamp
  says how old the figures are.

A deposit left past its boarding exit delay (arkd's `boardingExitDelay`) can no
longer be boarded. The card counts it as "On-chain expired", and the SDK sweeps
it back to the boarding address on-chain, paying the on-chain fee, which
restarts its timelock. The same process does not board a swept deposit again;
it is boarded after the service next restarts.

The same background settlement renews operator coins once they are within
[`TAXI_VTXO_RENEWAL_THRESHOLD_SECONDS`](environment.md) of expiry, so they are
replaced before they reach the expiry headroom that closes admission. It never
runs alongside the proceeds collector's settlement and never spends a coin the
Taxi holds for a quote, a lockup, a swap fill or a proceeds job, nor a subdust
receipt the collector consolidates. The Taxi in turn never commits a coin inside
the renewal window.

If readiness reports `renewal_threshold_exceeds_vtxo_lifetime`, the network's
coins outlive the threshold by less than 12 hours, so renewing them would cost a
fee soon after every renewal, or every minute past the lifetime. The Taxi has
stopped the SDK's renewal for now; deposits still board and recovery continues,
but admission stays closed. Lower `TAXI_VTXO_RENEWAL_THRESHOLD_SECONDS` to at
least 12 hours below the VTXO lifetime and restart. The threshold must also stay
above `TAXI_MIN_EXPIRY_HEADROOM_SECONDS` (one day by default), so on a network
whose coins live 36 hours or less, lower that headroom too.

`operator_intent_stale` means a settlement intent has waited over an hour for a
batch, locking the coins it spends; admission closes, recovery continues. After
a restart the Taxi deals with every intent an earlier process left waiting for,
or in, a batch, once the intent has been quiet for a few batch sessions: it
cancels it with arkd and locally, unless every coin it spends has already moved,
in which case the batch went through and the record is left as it is. Either way
the intent no longer counts toward `operator_intent_stale`. A proceeds job's
intent is the exception: the proceeds collector reconciles its own. On shutdown
an in-flight background batch gets one reconcile interval to finish before the
Taxi lets it go.

The SDK's deprecated-signer migration is turned off. It moves coins with an
offchain send, which would bypass that guard and the held-coin filter, and the
Taxi already closes its wallet when arkd's signer changes.

## Backup and restore

1. Pause admission and inspect every active deadline. Schedule a backup only
   when the remaining headroom exceeds the shutdown, backup and restart budget.
2. Gracefully stop the sole Taxi process and confirm it exited. Copy the entire
   `/data` volume, including any SQLite journal/WAL sidecars, using a consistent
   volume snapshot or backup tool. Never copy only a live database file.
3. Encrypt the backup and record its checksum, image digest, configuration and
   key identifier. Back up the private key independently through the secret
   manager. Resume the same deployment and verify readiness and active advances.
4. Rehearse restore into a new volume and one process with the same image,
   configuration and operator key. Restrict public admission during restore;
   allow the required provider connections for startup reconciliation.
5. Confirm SQLite opens, SDK wallet state reloads, every outstanding advance and
   reservation is present, and startup reconciles canonical spends and resumes
   exact durable graphs. Use pause before reopening public traffic, inspect
   readiness and deadline diagnostics, then explicitly resume.

An old backup may omit advances accepted after it. Do not admit traffic from
such a snapshot until those obligations are reconstructed from authoritative
records; the service cannot infer missing history from the operator key alone.
Keep the original volume recoverable until the restored deployment is verified.

## Key rotation

Pause admission, wait for quote expiry and resolve all `locking`, `locked` and
`recovering` advances to canonically observed terminal states. Verify zero
reservations and exposure, and separately account for the old wallet balance.
Back up the database and old key, gracefully stop, install the new secret and
provision/fund its wallet in a separate persistent deployment. Recheck provider
pins, policy, reserve and readiness before resuming. Retain the old key and
database for reconciliation and old-wallet funds. Do not replace the key on a
deployment with outstanding advances or discard the old payout key.

Use the same drain procedure before changing provider keys, dust, minimum
amount or recovery budgets. Startup validates active graphs against the current
provider state and configuration and refuses incompatible recovery; bypassing
that guard destroys the operational guarantee.

## Dependency and image updates

This repository pins SDK `0.5.21` and Swap `0.1.23` from npm, and the committed
lockfile records their integrity.
Run all repository, image, package and fresh-master E2E gates after dependency
changes. Record the actual master SHA from the current run's `stack.json`.

Pause and drain admission before changing recovery-sensitive configuration.
Retain the persistent database and exact submission evidence when replacing an
image. Confirm startup reconciliation, active obligations and readiness before
resuming. An unsupported database is refused; changing a version marker or
restoring older state cannot establish the outcome of a submitted transaction.
