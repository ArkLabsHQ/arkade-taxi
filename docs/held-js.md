# Funds a Taxi holds for you

A reclaim pays the Taxi alone and records what it owes the recovery owner: the sender for bitcoin,
and whoever the quote named for an asset. That amount is usually below dust, so it cannot come back
as a coin of its own. Name your identity key as a `sender` and the claims snapshot and stream add
`held`; collect an entry by spending one of your own coins beside it.

```ts
// collect.ts
import { TaxiClient } from "@arkade-taxi/client";
import { collectHeld, heldCoin, isFreeHeld } from "@arkade-taxi/client/wallet";
import type { Identity, IWallet } from "@arkade-os/sdk";

export async function collectFreeHeld(options: {
    wallet: IWallet;
    identity: Identity;
    taxiUrl: string;
    receiverAddresses: string[];
    senderKey: string;
}): Promise<string[]> {
    const taxi = new TaxiClient({ baseUrl: options.taxiUrl });
    const { held = [] } = await taxi.listClaims({
        receiverAddresses: options.receiverAddresses,
        senderKeys: [options.senderKey],
    });
    const txids: string[] = [];
    for (const entry of held) {
        if (!entry.collectable || !isFreeHeld(entry)) continue;
        const coins = await options.wallet.getSpendableVtxos({ withRecoverable: false });
        const coin = heldCoin(entry, coins, options.senderKey);
        if (coin)
            txids.push(
                await collectHeld({ client: taxi, held: entry, coin, identity: options.identity }),
            );
    }
    return txids;
}
```

`collectHeld` checks the release before signing: your coin is the last input and carries exactly
its operator key tweaks in the SDK's `0xDE` field, no Taxi input carries any there, and vout 1 pays
your coin's own script its sats and units plus what `held` says is owed net of the fare. arkd also
reads a legacy bare `arkadetweak` key that this check does not; a Taxi that writes one can only stall
its own release. `heldCoin` takes an Executor renewal coin like any other: the release carries its
tweaks, so arkd co-signs its input. It signs only your coin and its checkpoint; a failed check
throws `COLLECT_REFUSED` before anything is sent.
Once it tries to send the signed release, a failure throws `CollectSent`, and the entry's state,
not the error, says what happened:

- `releasing` or `released`: a release committed. Keep the coins you collected with out of other
  payments until `releaseTxid` appears; any of them still unspent then is free. Bound that wait
  (minutes, not forever): a Taxi that never names its release must not pin your coins, and freeing
  them early costs at most a failed spend.
- `held` and `collectable`: none has yet. Collect again with backoff, with the same coin until the
  Taxi refuses it as `custody_owner_coin_invalid`, which frees it, then with another.
- Any other state frees the coins.

A row pays out once, whichever attempt commits, and a release returns its coin's value to the
coin's own script plus what is owed net of the fare, so a payment that races a release costs a
failed spend, never funds. Collect one entry at a time, and give `heldCoin` only coins nothing else
is spending, without any the Taxi refused as `custody_owner_coin_invalid`. A fare above zero is the
owner's call, so show `fareSats` and collect only on request.
