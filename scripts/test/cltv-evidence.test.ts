import { readFileSync } from "node:fs";
import { ArkError } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import {
    matchAcceptedRecoveryEvidence,
    matchRecoveryEvidence,
    ownedServiceIds,
    readOwnedRecoveryLogs,
    setOwnedServices,
} from "../lib/cltv-evidence.mjs";

const project = "taxi12-0123456789ab";
const labels = (owner: string, service: string) => ({
    "com.docker.compose.project": owner,
    "com.docker.compose.service": service,
});
const fixture = (name: string) =>
    readFileSync(new URL(`fixtures/cltv-evidence/${name}`, import.meta.url), "utf8");
const lines = (name: string) => fixture(`${name}.log`).split(/\r?\n/).filter(Boolean);
const [before, after, renewed] = fixture("results.jsonl")
    .trim()
    .split(/\r?\n/)
    .map((row) => JSON.parse(row).evidence);
// The refused and the accepted reclaim share one txid.
const txid: string = after.txid;
const currentBlocktime = "1796853658";
const arkError = (refused: any) =>
    new ArkError(refused.code, refused.message, refused.name, refused.metadata);
// The spike read logs without --timestamps; the reader asks Docker for this prefix.
const stamp = (entries: string[], from: number, step = 10) =>
    entries
        .map(
            (line, index) =>
                `${new Date(from + index * step).toISOString().replace("Z", "000000Z")} ${line}`,
        )
        .join("\n");

const refusal = lines("S5-before-natspk-arkd");
const refusedSubmit = refusal.find((line) => line.includes("ArkService/SubmitTx"))!;
const refusedTx = refusal.find((line) => line.includes('msg="offchain tx '))!;
const acceptedSubmit = lines("S5-after-natspk-arkd").find((line) =>
    line.includes("ArkService/SubmitTx"),
)!;
const signing = lines("S5-after-natspk-arkd-signer");
const refusedAt = Date.parse("2026-12-09T22:03:55Z");
const acceptedAt = Date.parse("2026-12-09T22:06:32Z");

const premature = () => ({
    project,
    startedAt: refusedAt,
    endedAt: refusedAt + 2000,
    txid,
    locktime: before.L as string,
    currentBlocktime,
    error: arkError(before.refused) as unknown,
    logs: {
        project,
        arkd: stamp(refusal, refusedAt + 100),
        "arkd-signer": stamp(lines("S5-before-natspk-arkd-signer"), refusedAt + 100),
    },
});
const accepted = (name = "S5-after", id = txid) => ({
    project,
    startedAt: acceptedAt,
    endedAt: acceptedAt + 2000,
    txid: id,
    logs: {
        project,
        arkd: stamp(lines(`${name}-natspk-arkd`), acceptedAt + 100),
        "arkd-signer": stamp(lines(`${name}-natspk-arkd-signer`), acceptedAt + 100),
    },
});

describe("owned recovery rejection evidence", () => {
    it("binds the public refusal to exact owned-run graph and CLTV clocks", () => {
        expect(refusal).toContainEqual(
            expect.stringContaining(`added or updated offchain tx ${txid}`),
        );
        expect(matchRecoveryEvidence(premature())).toMatchObject({
            project,
            txid,
            locktime: "1796853984",
            currentBlocktime,
            publicError: before.refused,
            arkd: expect.stringContaining(refusedSubmit),
            arkdTx: expect.stringContaining(refusedTx),
            signer: [],
        });
    });

    it.each([
        (v: any) => {
            v.project = "arkade-regtest";
        },
        (v: any) => {
            v.logs.project = "taxi12-ffffffffffff";
        },
        (v: any) => {
            v.txid = "22".repeat(32);
        },
        (v: any) => {
            v.locktime = "1796853985";
        },
        (v: any) => {
            v.currentBlocktime = "1796853659";
        },
        (v: any) => {
            v.endedAt = v.startedAt + 10001;
        },
        (v: any) => {
            v.endedAt = v.startedAt - 1;
        },
        (v: any) => {
            v.startedAt = refusedAt + 500;
        },
        (v: any) => {
            v.error = new Error("internal error");
        },
        (v: any) => {
            v.error = new Error(
                JSON.stringify({
                    code: 9,
                    message: before.refused.message,
                    details: [
                        { "@type": "type.googleapis.com/ark.v1.ErrorDetails", ...before.refused },
                    ],
                }),
            );
        },
        (v: any) => {
            v.error = { ...before.refused };
        },
        (v: any) => {
            v.error = undefined;
        },
        (v: any) => {
            v.error.extra = true;
        },
        (v: any) => {
            v.logs.arkd = v.logs.arkd.replace(/(SubmitTx.*)\(block time\)/, "$1(block height)");
        },
        (v: any) => {
            v.logs.arkd = v.logs.arkd.replace(/(failed.*)\(block time\)/, "$1(block height)");
        },
        (v: any) => {
            v.logs.arkd = v.logs.arkd.replace(
                'level=warning msg="method',
                'level=debug msg="method',
            );
        },
        (v: any) => {
            v.logs.arkd += `\n${stamp([refusedSubmit], refusedAt + 900)}`;
        },
        (v: any) => {
            v.logs.arkd += `\n${stamp([refusedTx], refusedAt + 900)}`;
        },
        (v: any) => {
            v.logs.arkd = "unstructured " + v.logs.arkd;
        },
        (v: any) => {
            v.logs["arkd-signer"] = "unstructured";
        },
    ])("rejects foreign, ambiguous or incorrect evidence %#", (mutate) => {
        const value = premature();
        mutate(value);
        expect(() => matchRecoveryEvidence(value)).toThrow();
    });

    it.each(["SignOffchainTx", "executing arkade script"])(
        "rejects a signer %s line inside the premature window",
        (kind) => {
            const value = premature();
            value.logs["arkd-signer"] = stamp(
                [signing.find((line) => line.includes(kind))!],
                refusedAt + 150,
            );
            expect(() => matchRecoveryEvidence(value)).toThrow(/signer/);
        },
    );

    it("accepts unrelated signer lines on either side of arkd's refusal", () => {
        const value = premature();
        const pubkey = signing.find((line) => line.includes("GetPubkey"))!;
        value.logs["arkd-signer"] =
            `${stamp([pubkey], refusedAt + 50)}\n${stamp([pubkey], refusedAt + 900)}`;
        expect(matchRecoveryEvidence(value)).toMatchObject({
            txid,
            signer: [expect.stringContaining(pubkey), expect.stringContaining(pubkey)],
        });
    });

    it("waits only for absent log records, never accepts incomplete evidence", () => {
        for (const kept of [
            refusal.filter((line) => line !== refusedSubmit),
            refusal.filter((line) => line !== refusedTx),
            [],
        ]) {
            const value = premature();
            value.logs.arkd = stamp(kept, refusedAt + 100);
            expect(matchRecoveryEvidence(value)).toBeUndefined();
        }
    });

    it("accepts exact integral decimal metadata alongside Go scientific notation", () => {
        const value = premature();
        const refused = structuredClone(before.refused);
        refused.metadata.locktime = "1796853984.000";
        refused.metadata.current_locktime = "1796853658";
        value.error = arkError(refused);
        expect(matchRecoveryEvidence(value)).toMatchObject({ txid });
    });

    it.each([
        (r: any) => {
            r.code = 12;
        },
        (r: any) => {
            r.code = "11";
        },
        (r: any) => {
            r.name = "OTHER_ERROR";
        },
        (r: any) => {
            r.message = "CLTV locked";
        },
        (r: any) => {
            delete r.metadata;
        },
        (r: any) => {
            r.metadata.extra = "1";
        },
        (r: any) => {
            r.metadata.type = "height";
        },
        (r: any) => {
            r.metadata.locktime = "1796853985";
        },
        (r: any) => {
            r.metadata.current_locktime = "1796853659";
        },
        (r: any) => {
            r.metadata.locktime = "1796853984.000000001";
        },
        (r: any) => {
            r.metadata.locktime = "1.796853984e+99";
        },
        (r: any) => {
            r.metadata.locktime = "NaN";
        },
    ])("rejects incorrect typed error details %#", (mutate) => {
        const value = premature();
        const refused = structuredClone(before.refused);
        mutate(refused);
        value.error = arkError(refused);
        expect(() => matchRecoveryEvidence(value)).toThrow();
    });

    it("rejects an unrelated failure or additional financial RPC in the window", () => {
        for (const extra of [acceptedSubmit, refusedTx.replace(txid, "22".repeat(32))]) {
            const value = premature();
            value.logs.arkd += `\n${stamp([extra], refusedAt + 900)}`;
            expect(() => matchRecoveryEvidence(value)).toThrow(/ambiguous/);
        }
    });
});

describe("owned accepted recovery evidence", () => {
    it.each([
        ["S5-after", txid],
        ["S6b-after", renewed.txid as string],
    ])("proves the %s reclaim from signer execution and arkd acceptance", (name, id) => {
        expect(matchAcceptedRecoveryEvidence(accepted(name, id))).toMatchObject({
            project,
            txid: id,
            signRequest: expect.stringContaining("/signer.v1.SignerService/SignOffchainTx"),
            executionStarted: expect.stringContaining(`ark_txid=${id} input_index=0`),
            execution: expect.stringContaining(`succeeded" ark_txid=${id} input_index=0`),
            arkdStored: expect.stringContaining(`added or updated offchain tx ${id}`),
            arkdFinalized: expect.stringContaining("/ark.v1.ArkService/FinalizeTx "),
        });
    });

    it("accepts streams interleaved in the order the cross-container check rejected", () => {
        const value = accepted();
        const [request, ...execution] = signing;
        // The execution is stamped after arkd's SubmitTx and FinalizeTx, the request before both.
        value.logs["arkd-signer"] =
            `${stamp([request], acceptedAt + 50)}\n${stamp(execution, acceptedAt + 1000)}`;
        expect(matchAcceptedRecoveryEvidence(value)).toMatchObject({ txid });
    });

    it("waits for every accepted-reclaim record, and a refusal window never satisfies it", () => {
        for (const [stream, kind] of [
            ["arkd-signer", "SignOffchainTx"],
            ["arkd-signer", "executing arkade script"],
            ["arkd-signer", "succeeded"],
            ["arkd", "added or updated offchain tx"],
            ["arkd", "FinalizeTx"],
        ] as const) {
            const value = accepted();
            value.logs[stream] = value.logs[stream]
                .split("\n")
                .filter((line) => !line.includes(kind))
                .join("\n");
            expect(matchAcceptedRecoveryEvidence(value)).toBeUndefined();
        }
        expect(matchAcceptedRecoveryEvidence(accepted("S6b-after", txid))).toBeUndefined();
        expect(matchAcceptedRecoveryEvidence(premature())).toBeUndefined();
    });

    it.each([
        (v: any) => {
            v.logs.project = "taxi12-ffffffffffff";
        },
        (v: any) => {
            v.logs["arkd-signer"] = v.logs["arkd-signer"].replace(
                `${txid} input_index=0`,
                `${txid} input_index=1`,
            );
        },
        (v: any) => {
            v.logs["arkd-signer"] = v.logs["arkd-signer"].replace(
                /succeeded(.*)input_index=0/,
                "succeeded$1input_index=1",
            );
        },
        (v: any) => {
            v.logs["arkd-signer"] = v.logs["arkd-signer"].replace(
                "execution of 0020",
                "execution of 0021",
            );
        },
        (v: any) => {
            v.logs["arkd-signer"] = v.logs["arkd-signer"]
                .replace("script: 00", "script: 0")
                .replace("execution of 00", "execution of 0");
        },
        (v: any) => {
            v.logs["arkd-signer"] += `\n${stamp([signing[1]], acceptedAt + 900)}`;
        },
    ])("rejects an accepted-reclaim execution of another script or input %#", (mutate) => {
        const value = accepted();
        mutate(value);
        expect(() => matchAcceptedRecoveryEvidence(value)).toThrow();
    });
});

describe("owned bounded Docker log reads", () => {
    const ids: Record<string, string> = { arkd: "a".repeat(64), "arkd-signer": "b".repeat(64) };
    const owned = (service: string) => ({
        Id: ids[service],
        Name: `/${project}-${service}-1`,
        State: { Running: true },
        Config: { Labels: labels(project, service) },
    });
    const reader = (mutate?: (value: any) => void) => {
        const calls: string[][] = [];
        const { logs } = premature();
        const run = (args: string[]) => {
            calls.push(args);
            if (args[0] === "ps") return ids[args.at(-1)!.split("=").at(-1)!];
            if (args[0] === "inspect") {
                const value = owned(Object.keys(ids).find((service) => ids[service] === args[1])!);
                mutate?.(value);
                return JSON.stringify([value]);
            }
            if (args[0] === "logs")
                return args.at(-1) === ids.arkd ? logs.arkd : logs["arkd-signer"];
            throw new Error("unexpected Docker command");
        };
        return { run, calls };
    };

    it("reads only inspected exact IDs with explicit bounded timestamps and tail", () => {
        const io = reader();
        const result = readOwnedRecoveryLogs(
            { project, startedAt: refusedAt, endedAt: refusedAt + 2000 },
            io.run,
        );
        expect(matchRecoveryEvidence({ ...premature(), logs: result })).toMatchObject({ txid });
        expect(io.calls.filter((args) => args[0] === "ps").map((args) => args.at(-1))).toEqual([
            "label=com.docker.compose.service=arkd",
            "label=com.docker.compose.service=arkd-signer",
        ]);
        const reads = io.calls.filter((args) => args[0] === "logs");
        expect(reads).toHaveLength(2);
        for (const args of reads)
            expect(args.slice(0, -1)).toEqual([
                "logs",
                "--timestamps",
                "--since",
                "2026-12-09T22:03:55.000Z",
                "--until",
                "2026-12-09T22:03:57.000Z",
                "--tail",
                "1000",
            ]);
        expect(reads.map((args) => args.at(-1)).sort()).toEqual([ids.arkd, ids["arkd-signer"]]);
    });

    it.each([
        (v: any) => {
            v.Config.Labels["com.docker.compose.project"] = "arkade-regtest";
        },
        (v: any) => {
            v.Config.Labels["com.docker.compose.service"] = "bitcoin";
        },
        (v: any) => {
            v.Id = "c".repeat(64);
        },
        (v: any) => {
            v.State.Running = false;
        },
    ])("refuses log access after an ownership mismatch %#", (mutate) => {
        const io = reader(mutate);
        expect(() =>
            readOwnedRecoveryLogs(
                { project, startedAt: refusedAt, endedAt: refusedAt + 2000 },
                io.run,
            ),
        ).toThrow();
        expect(io.calls.some((args) => args[0] === "logs")).toBe(false);
    });
});

it("resolves only containers this run owns", () => {
    const run = (args: string[]) =>
        args[0] === "ps"
            ? "a".repeat(64)
            : JSON.stringify([
                  {
                      Id: "a".repeat(64),
                      State: { Running: true },
                      Config: { Labels: labels(project, "arkd") },
                  },
              ]);
    expect(ownedServiceIds(project, ["arkd"], run)).toEqual({
        arkd: { id: "a".repeat(64), running: true, paused: false },
    });
    const foreign = (args: string[]) =>
        args[0] === "ps"
            ? "a".repeat(64)
            : JSON.stringify([
                  {
                      Id: "a".repeat(64),
                      State: { Running: true },
                      Config: { Labels: labels("taxi12-ffffffffffff", "arkd") },
                  },
              ]);
    expect(() => ownedServiceIds(project, ["arkd"], foreign)).toThrow();
    expect(() => ownedServiceIds("not-a-project", ["arkd"], run)).toThrow();
    const calls: string[][] = [];
    const recorded = (args: string[]) => (calls.push(args), run(args));
    setOwnedServices(project, ["arkd"], "pause", recorded);
    expect(calls.at(-1)).toEqual(["pause", "a".repeat(64)]);
    expect(() => setOwnedServices(project, ["arkd"], "rm", recorded)).toThrow();
});

it("pauses or unpauses only a service not already in that state", () => {
    for (const [paused, action, issued] of [
        [false, "unpause", false],
        [true, "pause", false],
        [true, "unpause", true],
        [false, "pause", true],
    ] as const) {
        const calls: string[][] = [];
        setOwnedServices(project, ["arkd"], action, (args: string[]) => {
            calls.push(args);
            return args[0] === "ps"
                ? "a".repeat(64)
                : JSON.stringify([
                      {
                          Id: "a".repeat(64),
                          State: { Running: true, Paused: paused },
                          Config: { Labels: labels(project, "arkd") },
                      },
                  ]);
        });
        expect(calls.some((args) => args[0] === action)).toBe(issued);
    }
});
