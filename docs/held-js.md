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
        const coin = heldCoin(entry, await options.wallet.getVtxos(), options.senderKey);
        if (coin)
            txids.push(
                await collectHeld({ client: taxi, held: entry, coin, identity: options.identity }),
            );
    }
    return txids;
}
```

`collectHeld` checks the release before signing: your coin is the last input, and vout 1 pays your
coin's own script its sats and units plus what `held` says is owed net of the fare. It signs only
your coin and its checkpoint; a failed check throws `COLLECT_REFUSED` before anything is sent. A
failure after the signed release is sent throws `CollectSent`, and the entry's state, not the
error, decides what happens to the coin. While `held` shows the entry `releasing` or `released`, a
release committed: keep the coin for it and wait for `releaseTxid`. While it shows `held` and
`collectable`, collect again with the same coin: a row pays out once, whichever attempt commits.
Otherwise the coin is free. Collect one entry at a time, and give `heldCoin` only coins nothing
else is spending, without any the Taxi refused as `custody_owner_coin_invalid`. A fare above zero
is the owner's call, so show `fareSats` and collect only on request.
