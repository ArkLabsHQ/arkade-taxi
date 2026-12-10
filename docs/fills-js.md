# Caller-built fills

Use `requestVerifiedReceiveQuote` to obtain and verify the covenant, reserved
`operatorInputs`, `operatorScript`, fare and expiry floor. Build the whole graph
with the integration that owns the payment rail. Swap callers use
`buildOfferFillPlan` from `@arkade-os/swap`. Check the caller's own payouts and
sign only its inputs, leaving the declared Taxi inputs unsigned. A
provider-gated input whose spend leaf names the caller's key, as a directed
swap's `fulfill` leaf names the taker, is the caller's to sign on both the Arkade
transaction and its checkpoint; one whose leaf names no key but the Arkade
operator key, plain or tweaked by its packet script, stays unsigned. A gated
leaf must name that tweaked key exactly once, so an offer gated by a separate
co-signer key is refused. A directed offer qualifies when its `fulfill` names the
taker and the tweaked operator key, with or without the plain operator key.

Call `TaxiClient.submitFill` once with the quote ID, a durable operation ID,
the signed Arkade PSBT and index-aligned checkpoints, Taxi input indexes,
covenant output index and asset units. Set `validUntil` to the caller's own
deadline when it is earlier than the quote's expiry. Persist the operation and
record liability before the call: a transport error can occur after submission.

Persist the returned fill ID and poll `fillStatus` to observe settlement. An
ambiguous response requires reconciliation; do not build a replacement spend
from the same inputs. The Taxi returns status rather than signed PSBTs. The
receiver verifies the incoming covenant before claiming.

Use a client built from the same Taxi commit as the service. The claim and send helpers,
transfer builder and sponsored-transfer builder share this protocol.
See [the wire protocol](protocol.md#post-v1fills) for the request and validation rules.
