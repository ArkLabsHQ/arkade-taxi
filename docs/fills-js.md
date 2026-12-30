# Caller-built fills

Taxi funds a transaction without selecting or compiling the caller's contract.
It checks the reserved inputs, the quoted covenant and its asset allocation,
and the exact sats returned to the operator, including any fare. It also checks
authorization, coin lifetimes and conservation before signing only its own inputs.
A plain asset transfer needs no swap offer. A new offer version needs no Taxi
release when it uses the same Arkade signing rules and fill wire format.

Use `requestVerifiedReceiveQuote` to obtain and verify the covenant, reserved
`operatorInputs`, `operatorScript`, fare and expiry floor. Build the whole graph
with the integration that owns the payment rail. Swap callers use
`buildOfferFillPlan` from `@arkade-os/swap`. Check the caller's own payouts and
sign only its inputs, leaving the declared Taxi inputs unsigned. A
provider-gated input whose spend leaf names the caller's key, as a directed
swap's `fulfill` leaf names the taker, is the caller's to sign on both the Arkade
transaction and its checkpoint. An input whose leaf names only the Arkade
operator key, plain or tweaked by its packet script, stays unsigned. A gated
leaf must name that tweaked key exactly once, so an offer gated by a separate
co-signer key is refused. A directed offer qualifies when its `fulfill` names the
taker and the tweaked operator key, with or without the plain operator key.

Call `TaxiClient.submitFill` once with the quote ID, a durable operation ID,
the signed Arkade PSBT and index-aligned checkpoints, Taxi input indexes,
covenant output index and asset units. Set `validUntil` to the caller's own
deadline when it is earlier than the quote's expiry. Persist the operation and
record liability before the call: a transport error can occur after submission.

Persist the returned fill ID and use `fillStatus` to check settlement. An
ambiguous response requires reconciliation before building any replacement
spend from the same inputs. Taxi returns the status and keeps signed PSBTs private. The
receiver verifies the incoming covenant before claiming.

### Solver adapter

With `createTaxiCarrier`, the solver chooses the contract, checks the funded
offer in `offerHex`, and supplies its planner through `buildFill`. Pass the
planner's `fillTemplate`. The default signer handles a single directed deposit
and solver funding. For other authorization rules, supply `signFill` and return
the same graph with caller signatures added. Before signing, check that each
spend leaf authorizes your key under your contract's rules. The graph ID does
not verify signatures. Keep Taxi inputs unsigned.

The adapter finds the deposit by outpoint and the unique covenant by script.
It checks the selected coins, proceeds and delivered assets before signing.
The quoted price is a minimum deposit. If the buyer deposits more, the full
deposit counts toward the solver's required proceeds. Extra sats cannot
increase Taxi's change.

Recovery verifies the saved graph using its original template and checks the
actual covenant output in the indexer. A cancellation pays the solver at
output zero regardless of the covenant's position in the fill.
Records without a template use the original `offer-fill/1` commitment.
New planners never rebuild submitted fills.

Use a client built from the same Taxi commit as the service. The claim and send helpers,
transfer builder and sponsored-transfer builder share this protocol.
See [the wire protocol](protocol.md#post-v1fills) for the request and validation rules.
