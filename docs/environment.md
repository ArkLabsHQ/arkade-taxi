# Environment

Every variable `loadConfig` reads, its default, and what a wrong value does.
The source of truth is `packages/app/src/config.ts`; `.env.regtest.example` is a
filled-in copy for a local `arkade-regtest` stack.

`loadConfig` reads the process environment once at boot. There is no application
config-file loader; `docker --env-file` is one way to populate that environment.
Live fee rules, exposure caps and the pause switch are separate database policy,
and every operator edit is audited.

The consequence worth knowing before you go looking for a missing knob: **the
customer pricing caps and fare schedule are not environment variables.** They live in the
`policy` row, and `DEFAULT_POLICY` in `packages/db/src/policy.ts` seeds
`paused: true` with every cap at zero and an empty asset allowlist. A correctly
configured service quotes nothing until an operator sets them. That is
deliberate — it refuses to guess a price.

## Variables

| Variable                         | Default             | Required | Shape                                                |
| -------------------------------- | ------------------- | -------- | ---------------------------------------------------- |
| `TAXI_DB_PATH`                   | `:memory:`          | no       | path                                                 |
| `TAXI_HTTP_PORT`                 | `8080`              | no       | 1–65535                                              |
| `TAXI_ADMIN_PORT`                | —                   | no       | 1–65535                                              |
| `TAXI_ADMIN_OPERATOR`            | —                   | no       | name, 1–128 characters                               |
| `TAXI_ARKD_URL`                  | —                   | **yes**  | absolute URL                                         |
| `TAXI_ESPLORA_URL`               | SDK network default | no       | absolute URL                                         |
| `TAXI_PUBLIC_ARKD_URL`           | TAXI_ARKD_URL       | no       | absolute URL                                         |
| `TAXI_OPERATOR_PRIVKEY`          | —                   | **yes**  | 64 hex (32-byte private key)                         |
| `TAXI_LOG_LEVEL`                 | `info`              | no       | `trace`…`fatal`                                      |
| `TAXI_PROCEEDS_MAX_FEE_SATS`     | `0`                 | no       | non-negative integer sats                            |
| `TAXI_EXECUTOR_RESERVE_SECONDS`  | `900`               | no       | seconds, at least three `TAXI_RECONCILE_INTERVAL_MS` |
| `TAXI_SENDER_MIN_EXPIRY_SECONDS` | —                   | no       | seconds, at most `TAXI_MIN_EXPIRY_HEADROOM_SECONDS`  |

A missing or malformed value raises `ConfigError` at boot, listing every
offending variable at once rather than the first one.

The admin console's Service configuration panel (`GET /admin/api/config`) shows
every value read here and every one derived from arkd at startup, read-only,
except `TAXI_OPERATOR_PRIVKEY`. A URL is shown without credentials or query.
Changing a value means restarting with the new environment.

Taxi uses `TAXI_ARKD_URL` for the SDK's integrated indexer. `TAXI_ESPLORA_URL`
overrides the SDK's default Esplora endpoint for the verified network.
`TAXI_PUBLIC_ARKD_URL` overrides the arkd endpoint advertised to clients in
`/v1/info`; Taxi still connects to `TAXI_ARKD_URL`. The verified network selects
the address HRP; arkd supplies its signer, version, dust, minimum VTXO amount
and unilateral exit delay through `GET /v1/info`.

Runtime budgets are positive decimal integers. Height budgets are
`TAXI_MIN_EXPIRY_HEADROOM_BLOCKS=144`, `TAXI_RECOVERY_BROADCAST_BLOCKS=72`, and
`TAXI_RECOVERY_CRITICAL_BLOCKS=12`. Time budgets are
`TAXI_MIN_EXPIRY_HEADROOM_SECONDS=86400`, `TAXI_RECOVERY_BROADCAST_SECONDS=43200`,
and `TAXI_RECOVERY_CRITICAL_SECONDS=7200`. Each set independently requires
critical < broadcast < minimum headroom, and the time set also requires four
times critical to be at most the minimum headroom, so that the sender expiry
floor below never exceeds the Taxi's own. No conversion between units occurs.

Those headrooms govern the Taxi's own coins. A coin the Taxi does not own — a
payer's lockup or sponsored input, and the `fundingExpiry` a receive quote asks
for — answers instead to the sender expiry floor: four times the critical
window the alarms actually run with, which `TAXI_SENDER_MIN_EXPIRY_SECONDS`
raises but never lowers. A joint output inherits the earliest expiry of its
inputs, so that floor is what keeps the covenant alive long enough to be
renewed: it is first due at half its life, so at four windows that first pass
lands on the Executor's handover and leaves a whole critical window before an
unrenewed coin pauses quoting. A quote itself lives `quoteTtlSeconds`, so a coin
quoted at the floor is born that much shorter and keeps that much less margin.
In process the floor is 28800 seconds (eight hours). With `TAXI_DELEGATEE_URL` set and the Executor registered, the
critical window is held back to the handover, and the floor becomes 1200 seconds
at the default reserve. The effective value is logged once at startup as
`sender funding expiry floor` and shown in the console as
`renewalCriticalSeconds`. A refusal names it, for example
`input 0 expires within the 1200-second headroom`. A **height**-typed foreign
coin keeps `TAXI_MIN_EXPIRY_HEADROOM_BLOCKS`, because the keeper never renews a
height expiry and nothing would shorten the wait.

`TAXI_VTXO_RENEWAL_THRESHOLD_SECONDS=259200`, the SDK's own default, is how
close to expiry an operator coin must be before the SDK renews it; it must
exceed `TAXI_MIN_EXPIRY_HEADROOM_SECONDS`, so coins are renewed before they cost
admission. The Taxi never commits a coin inside that window and does not count
it as usable inventory. Set it at least 12 hours below the Arkade Service's VTXO
lifetime: closer, every coin re-enters the window soon after it is renewed, and
at or past the lifetime the SDK would pay a renewal fee every minute. The Taxi
reads the lifetime off its own batch coins (expiry minus creation), and off arkd's
advertised `vtxoTreeExpiry` when present. When the margin is short it stops the
SDK's renewal, keeps boarding deposits, and reports
`renewal_threshold_exceeds_vtxo_lifetime`, which closes admission until the
threshold is lowered.
`TAXI_RECONCILE_INTERVAL_MS=30000` controls refresh and snapshot staleness;
`TAXI_TERMINAL_REVIEW_SECONDS=3600` is the canary cadence at which a settled
advance's coin is re-read. A settled verdict is re-examined from its coin — not
by re-proving transactions whose bytes cannot change — on start, on a dropped
contract subscription, when an event names its covenant script, and otherwise at
this interval; a coin that contradicts the record earns one full
re-classification of that advance alone, while evidence that is merely
unavailable is reported as a warning and retried at the next review, so the
warning can outlast the outage by up to this interval.
`TAXI_VTXO_READ_MAX_AGE_MS=5000` is how old an indexer sync the SDK may reuse for
the runtime's own wallet re-check and the custody coverage report — the two reads
that gate nothing and whose figures already travel beside a snapshot up to
`TAXI_RECONCILE_INTERVAL_MS` old, which also caps this. Every read a quote prices
or funds from, and every proceeds read, passes no window and so syncs. Spends are
written to the Taxi's own database as they happen, so a reused sync can only miss
coins that have just arrived, which withholds capacity rather than inventing it.
Set it to 0 to sync on every read.
`TAXI_OPERATOR_MIN_RESERVE_SATS=10000` requires verified usable wallet capacity.
The live policy has separate `locktimeMarginBlocks=144` and
`locktimeMarginSeconds=86400` fields. Timestamp CLTV is compared with chain
median time past (BIP-113), never the process clock or chain height.
`quoteTtlSeconds=180` is how long every quote, receive quotes included, keeps
its terms and reservations. A solver carrying a receive quote in a recycle mode
ends its own quote 30 s before this expiry, to leave time to fill, and
`@arkade-os/swap` 0.1.23 stops funding 30 s before the solver's deadline. A
wallet therefore gets at most this lifetime less 60 s, less the time the quote
took to reach it. At 60 it gets nothing. The cost of a longer lifetime is that
an abandoned quote holds its reservations for the whole of it.

### `TAXI_DB_PATH`

The SQLite file holding the ledger. The default `:memory:` is fine for a test
and wrong for anything else: on restart the operator loses the record of which
advances are outstanding, and the sweeper no longer knows what to recover. That
is the one loss that costs money rather than blocking a payment. The same
applies to a path on a container layer or a tmpfs — the Docker image sets
`/data/taxi.db` against a declared volume for exactly this reason.

### `TAXI_HTTP_PORT`

The listener. The image's healthcheck reads the same variable, so they follow
each other; what does not follow is the `EXPOSE`d port and any published mapping.
A mismatch there shows up as a container that keeps being restarted by a probe
that cannot reach it.

### `TAXI_ADMIN_PORT`

The admin console's listener: the dashboard at `/` and `/admin/`, its API under
`/api/*` and `/admin/api/*`. Optional, with no default. Unset, Taxi opens no
admin listener and there is no console; the public `TAXI_HTTP_PORT` never
serves it. It must differ from `TAXI_HTTP_PORT`, or startup fails.

The console has **no authentication**. Whoever reaches this port can pause
admission and rewrite caps and fares, so keep it behind an authenticating
reverse proxy and never publish it directly. The
[runbook](runbook.md#deployment) covers the operator header that proxy sets.

### `TAXI_ADMIN_OPERATOR`

The operator name Taxi records for a console change when the proxy forwards no
identity of its own. Optional, with no default. For each change Taxi takes the
actor from the `X-Taxi-Operator` header, else from the user name of a Basic
`Authorization` header, else from this variable, and refuses the change when none
of the three names anyone.

Use it when the proxy authenticates operators but does not pass the result on, as
a basic-auth middleware with `removeHeader` does, and cannot be set to forward the
authenticated user instead (see the `headerField` note in the
[runbook](runbook.md#deployment)). It is a single fixed name: every console change
is attributed to it, whoever made it, so the audit trail can no longer tell
operators apart. It is not a credential and authenticates no one. The admin port
must still be reachable only through the authenticating proxy.

The value is trimmed. An empty one, one longer than 128 characters, or one with a
control character stops startup.

### `TAXI_ARKD_URL`

Where the Arkade Service lives. An absolute URL.

Pointing at the wrong instance is worse than pointing at nothing. Taxi pins the
signer returned by arkd at startup. Later refreshes fail closed if the signer,
network, limits or capabilities drift.

arkd must be 0.9.27 or later, whose signer runs the covenants' Arkade Script.
When arkd's `version` parses (a leading `v` is accepted, as in `v0.9.27`) and is
older, startup and readiness fail with `server_version_unsupported`. An empty or
unparseable version passes: mutinynet's arkd reports an empty one.

arkd is on the critical path for the operator's **own** recovery, not only for
claims. Every leaf but the emergency exit, including the timelocked reclaim,
needs arkd's signer — an arkd that is unreachable when a sweep is due means the
advance cannot be recovered at all. Monitor it like a dependency you cannot
route around, because it is one.

### `TAXI_OPERATOR_PRIVKEY`

A 32-byte secp256k1 private key, 64 lowercase hex. The operator signs its own
funding inputs at lockup with it, and the key co-signs every covenant's reclaim
(leaf 3) and emergency exit (leaf 5). Keep it until every advance quoted under
it is terminal: retiring it early makes those reclaims and exits unspendable.

Malformed or invalid keys stop startup. After verifying the provider identity,
Taxi derives the SDK wallet's canonical Arkade output key from this signing
key, the pinned server key and its exit delay. Quotes persist that output key;
the raw x-only signing key is not the payout destination. Runtime checks the
actual wallet address before reading inventory or admitting funds. A different
valid key creates a different wallet, so back up the intended identity and check
the funded wallet address before enabling admission.

Supply it through the deployment's secret manager as `TAXI_OPERATOR_PRIVKEY`.
The application has no `_FILE` setting: a secret-aware launcher must inject the
value into the process environment. Never bake it into an image, commit it,
put it on a command line or include it in logs. Keep an encrypted, independently
recoverable backup of the key separate from the database backup. See the
[key rotation procedure](runbook.md#key-rotation).

### `TAXI_PROCEEDS_MAX_FEE_SATS`

Maximum fee authorized for one ordinary wallet settlement collecting Taxi's
validated proceeds or preparing its plain bitcoin funding pool. Defaults to `0`. Subdust repayments and asset fares can be
recoverable receipts rather than immediately spendable VTXOs; Taxi consolidates
them with an unreserved ordinary operator coin while preserving every asset
group and the configured funding reserve. It never settles covenant inputs here.

If quoted fees exceed the cap, receipts remain recoverable and health/admin
status reports `proceeds_fee_cap_exceeded`. Deliberately configure a higher cap
and restart for a fee-charging deployment. Each created job persists its exact
fee and authorization; changing the environment cannot widen an in-flight job.
Ambiguous intents retain reservations for reconciliation, including after restart.

### `TAXI_EXECUTOR_RESERVE_SECONDS`

The Executor's `EXECUTOR_RESERVE`, in seconds. The default, 900, is the
Executor's own. It acts only while an Executor renews covenants
(`TAXI_DELEGATEE_URL`), and must be at least three `TAXI_RECONCILE_INTERVAL_MS`
or startup fails. Set it to the Executor's value: the
[runbook](runbook.md#renewal-through-an-executor) explains the timing it drives.

### Provider identities and network parameters

arkd serves the Arkade operator key, its signer's key, on `GET /v1/info`. Taxi
normalizes that key, pins it in the resolved runtime configuration, tweaks every
covenant leaf from it and uses it to derive the operator payout address. No
server-key environment variable is accepted.

Wrong here and the taproot address derives cleanly and is unspendable by anyone.
The leaves name a key no running signer holds, so neither the receiver's claim,
nor the sender's refund, nor the operator's recovery can be satisfied. Funds
sent to it are pinned. Verify it against the endpoint before the first lockup,
not after.

The dust unit the operator fronts and the minimum virtual-output amount also
come from the verified arkd info. Taxi refuses startup if either is non-positive
or the minimum exceeds dust. The covenant lends exactly one whole dust unit and
pins every payout of its at a dust unit or more, so the minimum no longer enters
a covenant script: `dust` alone does, and it is persisted per advance.

The minimum still bounds what a sender may pay beside a lockup, and the
sponsored rail — which has no covenant — still hosts its outputs at it. A
sub-dust sats fare is refused rather than paid to an `OP_RETURN` script.

`dust` and the parties are persisted per advance, along with funding and signed
graph facts. Runtime provider pins, the provider minimum amount and recovery
budgets must nevertheless remain compatible with those graphs. Startup
reconstructs and validates every active recovery and fails closed on a mismatch.
Drain `quoted`, `locking`, `locked` and `recovering` work before changing these
provider parameters; do not work around a failed startup by deleting rows.

### `TAXI_LOG_LEVEL`

`trace`, `debug`, `info`, `warn`, `error` or `fatal`. Default `info`.

Raising it to `error` silences the sweeper's own warnings, and the sweeper is the
one component you must not run blind. Lowering it to `trace` in production is
noisy and widens what ends up in logs.

The SDK network definition supplies the bech32m prefix for derived covenant
addresses. Clients still re-derive and compare the address before signing.
