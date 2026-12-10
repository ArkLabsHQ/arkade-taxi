# Changelog

## 2.0.0 (unreleased)

arkd's own signer (`arkd-signer`) replaces the standalone emulator as the covenants' co-signer. It
runs a covenant leaf's Arkade Script, then signs with the Arkade operator key tweaked by that
script. A spend that breaks a covenant used to need both the server key and the emulator key; it
now needs arkd's signer alone. The unilateral exit needs neither, as before.

- Every covenant address changes, and 1.x covenants have no migration path.
- Claim mode is the contract's `claimMode` constructor input (0 both, 1 `recycle` only, 2
  `purchase` only), compiled into `recycle` and `purchase`, so the tree is exactly the compiled
  artifact. The leaves follow its order: `renew` is now leaf 4 and `exit` leaf 5. The artifact's
  `operatorPayoutKey` and `operatorSignerKey` inputs are now `taxiPayoutKey` and `taxiExitKey`, as
  `dustCovenantArgs` returns them; TypeScript, wire and database names stay `operatorKey` and
  `operatorSignerKey`. `DustCovenantScript` and `compileDustCovenant` take no emulator key, and
  `DISABLED_CLAIM_SCRIPT` is gone.
- `/v1/info` drops `emulatorKey` and `emulatorUrl`, and `protocolVersion` is 2. Clients refuse a
  mismatch, so a 1.x client fails closed against a 2.0 service.
- The client drops `trustedEmulatorKey`, the `UNTRUSTED_EMULATOR_KEY` verification code,
  `CovenantSpendConfig.emulatorUrl`, `emulatorKey` in `IncomingClaimTrust` and `ArkadeContext`, the
  `emulator-key-mismatch` refusal and `arkadeContextOf`'s third argument. `trustedServerKey` is the
  one trusted key, and the client still re-derives every address.
- `TAXI_EMULATOR_URL` and `TAXI_PUBLIC_EMULATOR_URL` are removed; a leftover value is ignored.
  `TAXI_EXECUTOR_RESERVE_SECONDS` (default 900) is new.
- arkd must be 0.9.27 or later: a parseable older `version` raises the startup and readiness blocker
  `server_version_unsupported`, while an empty or unparseable one passes. The
  `emulator_key_unavailable`, `emulator_unavailable` and `emulator_identity_mismatch` blockers are
  gone, and the admin provider view shows arkd's `version`.
- The Executor renewal template declares the whole artifact, its 13 constructor inputs bound to
  template variables, with no `taptree` or `packets`. Its id is
  `896afb74cd4b62bcb27eb77f3f60d0940cd452c2bce90aeb86a695253c8a8a1c`, and Executor v0.0.7 runs
  it. While an Executor renews, the keeper and the coin-expiry alarms give it a third of its
  renewal lead before acting (`renewalWindows`).
- Every covenant spend, fill and reclaim goes to arkd, `submitTx` then `finalizeTx`. Recovery
  records a new phase, `responded`, between the two, which migration 1 admits, so a crash after
  submit is finished by `finalizeTx` alone. A reclaim whose submit answer was lost raises
  `recovery_response_lost`.
- The keeper renews through the SDK's `renewProgramContractOutputs`. A covenant renewal cannot pay
  an intent fee; with a non-zero one the keeper fails with
  `arkd charges N sats per renewal and a covenant renewal cannot pay a fee: set arkd's intent fees to zero, or covenants expire unrenewed`.
- The schema comes from numbered migrations in `packages/db/src/migrations`. Each start applies the
  pending ones in one transaction and records each, with its SHA-256, in `schema_migrations`. The
  Taxi refuses to start on an edited migration, on history newer than the build, and on a database
  from before the runner, which has no upgrade path: start on a new file. Migration 1 creates the
  same tables, indexes and constraints as 1.x, and admits the `responded` recovery phase.

## 1.1.6 (unreleased)

- `@arkade-os/sdk` `0.5.21` and `@arkade-os/swap` `0.1.23` replace `0.5.14` and `0.1.16`. The
  client, covenant and service pin SDK `0.5.21` exactly, so a wallet installs that release beside
  the client. Every covenant leaf, address and emulator pin, and the renewal template id, are
  unchanged: the covenant still loads through the SDK's default artifact read.
- The covenant artifact names the payout key's constructor input `operatorPayoutKey`, because SDK
  `0.5.17` reserves `operatorKey` for the Arkade operator's key. `DustCovenantParams.operatorKey`
  keeps its name; `dustCovenantArgs` now returns that key as `operatorPayoutKey`.
- Swap `0.1.20` recompiled `asset-swap-directed-nonce` and `sats-swap-directed-nonce` with arkadec
  `0.1.1`, so their fingerprints changed. Under the SDK's default read they compile to the same
  scripts and addresses as before; `asset-swap-directed` is unchanged.

## 1.1.5 (unreleased)

- The packages build with `tsup` instead of `tsc`. Each entry point ships as one ESM bundle with
  a rolled-up declaration file, so the packed client, covenant and protocol hold `dist/index.js`,
  the client's `dist/wallet/index.js` and a shared chunk instead of one `.js` and `.d.ts` per
  source module. The exports, their declarations and the client's `./wallet` subpath are
  unchanged, the declarations still resolve under NodeNext, and both client entries share one copy
  of every class, so a `CovenantSpendBusyError` the wallet rethrows is the class `.` exports.
- Every bundle ships a source map that embeds its TypeScript sources.
- The covenant declares `@scure/base`, which it imports, so its bundle leaves it external.
- TypeScript resolves modules as a bundler, so relative imports carry no `.js` extension, and
  `pnpm lint` (ESLint with typescript-eslint, type-only and unused-import rules) joins the gates.

## 1.1.4 (unreleased)

- A reclaim that cannot fetch the transaction that created a renewed covenant's coin raises a
  `recovery_source_unavailable` sweeper blocker from the first miss, and pauses the Taxi once the
  coin's expiry turns critical. It had raised no blocker before then, only a
  `recovery_submission_ambiguous` error. The covenant still stays locked for the next sweep.
- The keeper renewal scenario runs recovery's own lookup on the renewed coin before the claim, and
  checks the transaction arkd's indexer serves holds the covenant's script and value there.
- `CovenantSpendBusyError` reads the inputs arkd says a batch holds in any hex case, so `TaxiClient`
  still waits out a renewal whose refusal names the covenant coin in upper case.

## 1.1.3 (unreleased)

- `@arkade-os/sdk` `0.5.14` and `@arkade-os/swap` `0.1.16` come from npm, replacing the vendored
  `0.5.14-taxi.1` and `0.1.16-taxi.1` snapshots and their archive checks. The client, covenant and
  service pin SDK `0.5.14` exactly, so a wallet installs that release beside the client.

## 1.1.2 (unreleased)

- An Executor that answers the renewal template under an id other than the Taxi's raises
  `TemplateMismatchError`, so the Taxi renews in process; `TemplateRefusedError` carries the 403
  as `status`, like every other `DelegateeError`.
- The renewal keeper treats a covenant coin born at the epoch, the SDK's reading of a zero or null
  birth, as of unknown age, leaving it to the overdue alarm instead of renewing it at once.
- A covenant a renewal batch has already settled raises `CovenantSpendBusyError` before anything
  is submitted and releases its capability, so `TaxiClient` re-binds a transfer verified before
  the renewal to the renewed coin and claims there rather than failing it as spent. The re-bind
  checks the renewed coin itself, so a failure the Taxi reports on the locked transfer no longer
  blocks it.
- The spend watcher no longer pauses the Taxi after a renewal: it keeps validating a covenant once
  it adopts the renewal successor. It had flagged every renewed covenant `covenant_spend_unknown`,
  paused the Taxi on each later scan, and could not classify a claim of the renewed coin.
- Recovery reclaims a renewed covenant at its adopted successor, whose transaction the indexer
  serves and which must hold the covenant's script, value and assets. Recovery had built the
  reclaim against the lockup output the renewal spent, and the startup audit refused every
  renewed row, so the Taxi could not restart after a renewal. An unreachable indexer leaves the
  covenant locked for the next sweep.
- The claim feed serves a renewed covenant at its successor. It had failed the receiver's whole
  snapshot for a joint-fill covenant, and for a direct one whose successor sat at another output
  index than the lockup's covenant.
- An isolated e2e scenario proves the in-process keeper renews a short-lived covenant once, and
  not again while its successor is fresh, and that the receiver claims the renewed coin.

## 1.1.1 (unreleased)

- A covenant spend arkd refuses with `VTXO_ALREADY_REGISTERED` raises `CovenantSpendBusyError` and
  releases its capability; `TaxiClient` waits for the renewed coin and spends it there.
- The in-process renewal keeper waits for half a covenant coin's own life, so neither a fresh
  covenant nor its renewed successor is due at once when arkd advertises no VTXO lifetime.

## 1.1.0 (unreleased)

- Caller-built fills of directed asset-swap offers, whose deposit arrives signed by its taker.
- SDK `0.5.14-taxi.1` and Swap `0.1.16-taxi.1` snapshots; the Swap negotiates only directed contracts.

## 1.0.0 (unreleased)

- One Taxi release, wire protocol and compiler-defined covenant.
- Direct Bitcoin and asset transfers, sponsored transfers and caller-built fills.
- Verified receive quotes with reserved operator funding, fees and deadlines.
- Durable input ownership before signing; ambiguous submissions retain their original journals and holds.
- Persisted registration, claims, refunds, renewal and recovery with restart reconciliation.
- A single initial database schema with current financial constraints.
- Shared wallet orchestration and minimal ordinary send flows.
- Authenticated SDK and Swap snapshots with public package and regtest validation.
