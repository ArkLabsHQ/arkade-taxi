import { digestJointGraph, type JointGraph } from "./jointGraph";
import {
    prepareJointSubmission as prepareCore,
    signJointGraphForOwner as signCore,
    type JointOwnerKeys,
    type JointSignerBinding,
    type PreparedJointSubmission,
} from "./jointSigning";

/** Its own domain string: a custody release must never verify as a fill, nor a fill as one. */
export const CUSTODY_TEMPLATE = "custody-release/1";

export type CustodyOwner = "taxi" | "owner";

export type CustodyOwnerKeys = Partial<Record<CustodyOwner, readonly string[]>>;

/** Taxi inputs first and the owner's coin last, as spec 5.3 draws the release. */
export function sealCustodyGraph(plan: {
    arkTx: string;
    checkpoints: readonly string[];
}): JointGraph {
    const last = plan.checkpoints.length - 1;
    const graph = {
        arkTx: plan.arkTx,
        checkpoints: [...plan.checkpoints],
        inputOwners: plan.checkpoints.map((_, index): CustodyOwner =>
            index === last ? "owner" : "taxi",
        ),
    };
    return { ...graph, graphId: digestJointGraph(graph, CUSTODY_TEMPLATE) };
}

export function signCustodyGraph(args: {
    owner: CustodyOwner;
    expected: JointGraph;
    partial?: JointGraph;
    bindings: JointSignerBinding[];
}): Promise<JointGraph> {
    return signCore({ ...args, template: CUSTODY_TEMPLATE });
}

export function prepareCustodySubmission(args: {
    expected: JointGraph;
    partial: JointGraph;
    ownerKeys: CustodyOwnerKeys;
}): PreparedJointSubmission {
    return prepareCore({
        ...args,
        ownerKeys: args.ownerKeys as JointOwnerKeys,
        template: CUSTODY_TEMPLATE,
    });
}
