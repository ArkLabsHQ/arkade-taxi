import { VtxoScript } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { compileDustCovenant } from "./artifact";
import { validateParams, type DustCovenantParams } from "./params";

/** The artifact's function order, which fixes the merkle root and so the address. */
export enum Leaf {
    Recycle = 0,
    Purchase = 1,
    RefundSender = 2,
    Recovery = 3,
    Renew = 4,
    Exit = 5,
}

const FUNCTIONS = ["recycle", "purchase", "repayRefund", "reclaimWhole", "renew", "exit"] as const;

/** The arkade scripts the tree committed to, one per covenant leaf. */
export type CovenantScripts = {
    recycle: Uint8Array;
    purchase: Uint8Array;
    refund: Uint8Array;
    reclaim: Uint8Array;
    renew: Uint8Array;
};

export interface DustCovenantOptions {
    /** arkd's signer key, x-only: the base every covenant leaf's key is tweaked from. */
    serverKey: Uint8Array;
    params: DustCovenantParams;
    vtxoMinAmount: bigint;
}

/** Whether this params set forbids spending `leaf`. */
export function claimLeafDisabled(params: DustCovenantParams, leaf: Leaf): boolean {
    return (
        params.claimMode !== undefined &&
        ((params.claimMode === "recycle" && leaf === Leaf.Purchase) ||
            (params.claimMode === "purchase" && leaf === Leaf.Recycle))
    );
}

type Compiled = ReturnType<typeof compileDustCovenant>;

/**
 * The compiled artifact, unchanged. Every leaf but RefundSender, Recovery and Exit is
 * arkade-only, so anyone able to construct a satisfying transaction may spend it: that is what
 * lets the receiver stay offline at payment time.
 */
export class DustCovenantScript extends VtxoScript {
    readonly covenant: CovenantScripts;
    private readonly compiled: Compiled;

    constructor(readonly options: DustCovenantOptions) {
        validateParams(options.params, options.vtxoMinAmount);
        const compiled = compileDustCovenant(options.params, options.serverKey);
        const fns = FUNCTIONS.map((name) => {
            const fn = compiled.functionByName(name);
            if (!fn) throw new Error(`covenant: artifact declares no ${name}`);
            return fn;
        });
        super(fns.map((fn) => fn.leafScript));
        if (hex.encode(this.pkScript) !== hex.encode(compiled.pkScript))
            throw new Error("covenant: leaf order differs from the artifact's");
        const script = (leaf: Leaf) => {
            const arkadeScript = fns[leaf]!.arkadeScript;
            if (!arkadeScript) throw new Error(`covenant: ${FUNCTIONS[leaf]} is not a covenant`);
            return arkadeScript;
        };
        this.compiled = compiled;
        this.covenant = {
            recycle: script(Leaf.Recycle),
            purchase: script(Leaf.Purchase),
            refund: script(Leaf.RefundSender),
            reclaim: script(Leaf.Recovery),
            renew: script(Leaf.Renew),
        };
    }

    /** The other covenants' script hashes, which arkd must be shown to accept a spend of `leaf`. */
    operatorKeyTweaks(leaf: Leaf): Uint8Array[] {
        return this.compiled.operatorKeyTweaks(this.compiled.functionByName(FUNCTIONS[leaf])!);
    }
}
