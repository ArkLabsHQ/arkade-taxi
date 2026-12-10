# AGENTS.md

Working notes for anyone — human or agent — changing this repository.

## Gates

```
pnpm -r build
pnpm typecheck
pnpm lint
pnpm test
pnpm format:check
```

Run all five. `build` passing while `typecheck` fails, and the reverse, both
happen.

## The covenant comes from the compiler

`packages/covenant/contracts/dust_covenant.ark` is the source. `pnpm artifact`
uses the digest-pinned compiler in `scripts/get-arkadec.mjs` to regenerate the
committed JSON and browser module. Runtime code loads that artifact through
`programFromArtifact` and `ArkadeProgramScript`; do not hand-build its scripts
or edit generated artifacts.

After a contract change, regenerate the artifacts and verify the diff. Run
`node packages/covenant/test/engine/run.mjs` to execute the committed vectors
in the pinned Arkade Script engine: `github.com/arkade-os/emulator/pkg/arkade`
v0.2.0, the version arkd 0.9.27 imports, on Go 1.27. Update vectors only for an
intentional contract change, with the reason in the commit message.

## arkd's signer is the only co-signer

Source names no separate co-signing service. CI runs this, and it must print
nothing:

```
git grep -inE 'emulator' packages/*/src | grep -vE 'EmulatorPacket|getEmulatorPacket'
```

## Never assemble the taproot tree by hand

`VtxoScript` uses btcd's `AssembleTaprootScriptTree`. `@scure/btc-signer`'s
default `taprootListToTree` is a Huffman builder. Tests measure agreement at four
and six leaves, but a different address at five. Use `VtxoScript` and recheck
assembly parity whenever the leaf count changes.
`packages/covenant/test/taptree.test.ts` guards this.
`Leaf` in `packages/covenant/src/vtxo.ts` follows the artifact's order: recycle,
purchase, refund, reclaim, renew, exit. `DustCovenantScript` asserts that its
tree equals the SDK's, so a reorder fails at construction.

## Database

All SQL lives in `packages/db`. To change the schema, add a migration; never
edit one that has shipped. The [runbook](docs/runbook.md#schema-migrations) has
the steps.

## Comments

10% of added lines, maximum — tests included. History and design rationale belong
in the commit message.

## Line endings

`.gitattributes` pins `* text=auto eol=lf`. Do not put `endOfLine` in
`.prettierrc`: it silences the check locally while CI keeps enforcing LF.
