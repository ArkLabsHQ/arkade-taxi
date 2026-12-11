import { arkade, timelockToSequence } from "@arkade-os/sdk";
import { DUST_COVENANT_ARTIFACT } from "./dust-covenant-artifact";
import { loanSats, recycleFare, type DustCovenantParams } from "./params";

export { DUST_COVENANT_ARTIFACT };

type Compiled = InstanceType<typeof arkade.ArkadeProgramScript>;
type Args = ConstructorParameters<typeof arkade.ArkadeProgramScript>[1];

let program: ReturnType<typeof arkade.programFromArtifact> | undefined;
const NO_ASSET = new Uint8Array(32);
const CLAIM_MODE = { recycle: 1n, purchase: 2n } as const;

/** Every non-exit leaf names arkd's signer key tweaked by its own Arkade Script, and nothing else. */
export const dustCovenantProgram = (): ReturnType<typeof arkade.programFromArtifact> =>
    (program ??= arkade.programFromArtifact(DUST_COVENANT_ARTIFACT, { singleOperatorKey: true }));

/**
 * `hasAsset`, `assetFare` and `claimMode` pick which branch of each covenant runs. All are
 * pushed as literals, so a spender cannot choose: the branch is in the address.
 */
export function dustCovenantArgs(p: DustCovenantParams): Args {
    const { operatorSats, assetFare } = recycleFare(p);
    return {
        receiverKey: p.receiverKey,
        senderKey: p.senderKey,
        taxiPayoutKey: p.operatorKey,
        taxiSignerKey: p.operatorSignerKey,
        operatorSats,
        loan: loanSats(p),
        locktime: p.locktime,
        exitDelay: BigInt(timelockToSequence(p.exitDelay)),
        claimMode: p.claimMode === undefined ? 0n : CLAIM_MODE[p.claimMode],
        hasAsset: p.assetId ? 1n : 0n,
        assetTxid: p.assetId?.txid ?? NO_ASSET,
        assetGidx: BigInt(p.assetId?.groupIndex ?? 0),
        assetFare,
    };
}

export const compileDustCovenant = (p: DustCovenantParams, operatorKey: Uint8Array): Compiled =>
    new arkade.ArkadeProgramScript(
        dustCovenantProgram(),
        { ...dustCovenantArgs(p), operatorKey },
        { operatorKey },
    );
