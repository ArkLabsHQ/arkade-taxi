import { spawnSync } from "node:child_process";
import { assertCleanupCandidates } from "./harness.mjs";

function windowOf(value) {
    if (
        !/^taxi12-[a-f0-9]{12}$/.test(value.project) ||
        !Number.isSafeInteger(value.startedAt) ||
        !Number.isSafeInteger(value.endedAt) ||
        value.startedAt <= 0 ||
        value.endedAt <= value.startedAt ||
        value.endedAt - value.startedAt > 10000
    )
        throw new Error("invalid owned recovery observation window");
}

function records(raw, window) {
    const lines = raw.split(/\r?\n/).filter(Boolean);
    if (lines.length >= 1000) throw new Error("recovery log window may be truncated");
    const start = new Date(window.startedAt).toISOString().replace("Z", "000000Z");
    const end = new Date(window.endedAt).toISOString().replace("Z", "000000Z");
    return lines.map((line) => {
        const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z) (.+)$/.exec(line);
        const at = match?.[1];
        const parsed = at ? Date.parse(at) : NaN;
        if (
            !Number.isFinite(parsed) ||
            new Date(parsed).toISOString().slice(0, 23) !== at.slice(0, 23) ||
            at < start ||
            at > end
        )
            throw new Error("recovery log is outside its exact observation window");
        return { line, body: match[2], at };
    });
}

function exactInteger(text, expected) {
    if (
        typeof text !== "string" ||
        text.length > 32 ||
        !/^(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)
    )
        return false;
    const [mantissa, exponent = "0"] = text.toLowerCase().split("e");
    const [whole, fraction = ""] = mantissa.split(".");
    const scale = Number(exponent) - fraction.length;
    if (Math.abs(scale) > 32) return false;
    const digits = BigInt(whole + fraction);
    const factor = 10n ** BigInt(Math.abs(scale));
    if (scale < 0 && digits % factor !== 0n) return false;
    return (scale < 0 ? digits / factor : digits * factor) === BigInt(expected);
}

function streams(value) {
    windowOf(value);
    if (value.logs.project !== value.project || !/^[a-f0-9]{64}$/.test(value.txid))
        throw new Error("recovery evidence has a different run or graph");
    return {
        arkd: records(value.logs.arkd, value),
        signer: records(value.logs["arkd-signer"], value),
    };
}

// Each check reads one container's stream: docker timestamps across containers are not ordered.
export function matchRecoveryEvidence(value) {
    const { arkd, signer } = streams(value);
    if (
        !/^[1-9]\d*$/.test(value.locktime) ||
        !/^[1-9]\d*$/.test(value.currentBlocktime) ||
        BigInt(value.locktime) <= BigInt(value.currentBlocktime)
    )
        throw new Error("recovery evidence has different clock bounds");
    const detail = `FORFEIT_CLOSURE_LOCKED (11): closure is CLTV locked, ${value.locktime} > ${value.currentBlocktime} (block time)`;
    const error = value.error;
    if (
        !(error instanceof Error) ||
        error.code !== 11 ||
        error.name !== "FORFEIT_CLOSURE_LOCKED" ||
        error.message !== detail ||
        Object.keys(error).some((key) => !["code", "name", "message", "metadata"].includes(key)) ||
        error.metadata?.type !== "time" ||
        Object.keys(error.metadata).some(
            (key) => !["type", "locktime", "current_locktime"].includes(key),
        ) ||
        !exactInteger(error.metadata.locktime, value.locktime) ||
        !exactInteger(error.metadata.current_locktime, value.currentBlocktime)
    )
        throw new Error("unexpected public arkd error classification");
    // arkd checks the CLTV before it calls the signer, so any signing here means the lock did not stop it.
    if (
        signer.some(
            ({ body }) =>
                body.includes("/signer.v1.SignerService/SignOffchainTx") ||
                body.includes("executing arkade script"),
        )
    )
        throw new Error("signer saw the premature reclaim");
    const submissions = arkd.filter(({ body }) =>
        body.includes("method=/ark.v1.ArkService/SubmitTx"),
    );
    const failures = arkd.filter(({ body }) => body.includes('msg="offchain tx '));
    if (submissions.length > 1 || failures.length > 1)
        throw new Error("ambiguous recovery observation contains another transaction");
    if (
        submissions.length &&
        (!submissions[0].body.includes('level=warning msg="method=/ark.v1.ArkService/SubmitTx ') ||
            !submissions[0].body.endsWith(` error="${detail}"`))
    )
        throw new Error("arkd refusal is not the exact expected CLTV rejection");
    if (
        failures.length &&
        !failures[0].body.endsWith(
            `level=warning msg="offchain tx ${value.txid} failed" error="${detail}"`,
        )
    )
        throw new Error("arkd refused another transaction or for another reason");
    if (!submissions.length || !failures.length) return undefined;
    return {
        project: value.project,
        txid: value.txid,
        locktime: value.locktime,
        currentBlocktime: value.currentBlocktime,
        startedAt: value.startedAt,
        endedAt: value.endedAt,
        publicError: {
            name: error.name,
            code: error.code,
            message: error.message,
            metadata: error.metadata,
        },
        arkd: submissions[0].line,
        arkdTx: failures[0].line,
        signer: signer.map(({ line }) => line),
    };
}

export function matchAcceptedRecoveryEvidence(value) {
    const { arkd, signer } = streams(value);
    const executions = (pattern) =>
        signer
            .map(({ line, body }) => ({ line, match: pattern.exec(body) }))
            .filter(({ match }) => match?.[2] === value.txid);
    const started = executions(
        /level=debug msg="executing arkade script: ([a-f0-9]+)" ark_txid=([a-f0-9]{64}) input_index=(\d+)$/,
    );
    const finished = executions(
        /level=debug msg="execution of ([a-f0-9]+) succeeded" ark_txid=([a-f0-9]{64}) input_index=(\d+)$/,
    );
    if (started.length > 1 || finished.length > 1)
        throw new Error("ambiguous accepted recovery executes the reclaim twice");
    if (
        [...started, ...finished].some(({ match }) => match[3] !== "0" || match[1].length % 2) ||
        (started.length && finished.length && started[0].match[1] !== finished[0].match[1])
    )
        throw new Error("accepted recovery execution belongs to another script or input");
    const requests = signer.filter(({ body }) =>
        body.endsWith('level=debug msg="gRPC method: /signer.v1.SignerService/SignOffchainTx"'),
    );
    const stored = arkd.filter(({ body }) =>
        body.endsWith(`level=debug msg="added or updated offchain tx ${value.txid}"`),
    );
    const finalized = arkd.filter(({ body }) =>
        body.includes('level=debug msg="method=/ark.v1.ArkService/FinalizeTx '),
    );
    if ([requests, started, finished, stored, finalized].some((items) => !items.length))
        return undefined;
    return {
        project: value.project,
        txid: value.txid,
        startedAt: value.startedAt,
        endedAt: value.endedAt,
        signRequest: requests[0].line,
        executionStarted: started[0].line,
        execution: finished[0].line,
        arkdStored: stored[0].line,
        arkdFinalized: finalized[0].line,
    };
}

function docker(args) {
    const result = spawnSync("docker", args, {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
    });
    if (result.error || result.status !== 0) throw new Error("owned Docker command failed");
    return result.stdout + result.stderr;
}

export function ownedServiceIds(project, services, run = docker) {
    if (!/^taxi12-[a-f0-9]{12}$/.test(project)) throw new Error("not an isolated E2E project");
    const found = {};
    for (const service of services) {
        const id = run([
            "ps",
            "-aq",
            "--no-trunc",
            "--filter",
            `label=com.docker.compose.project=${project}`,
            "--filter",
            `label=com.docker.compose.service=${service}`,
        ]).trim();
        if (!/^[a-f0-9]{64}$/.test(id)) throw new Error(`expected one owned ${service}`);
        const inspected = JSON.parse(run(["inspect", id]));
        if (!Array.isArray(inspected) || inspected.length !== 1 || inspected[0].Id !== id)
            throw new Error(`${service} identity changed`);
        assertCleanupCandidates(inspected, { project, services: [service] });
        found[service] = {
            id,
            running: inspected[0].State?.Running === true,
            paused: inspected[0].State?.Paused === true,
        };
    }
    return found;
}

// Pause, not stop: a restarted container gets a new ephemeral host port, and
// the Taxi reaches arkd through a proxy pinned to the old one.
// Docker errors on a repeat, so a service already in that state is left alone.
export function setOwnedServices(project, services, action, run = docker) {
    if (action !== "pause" && action !== "unpause") throw new Error("unsupported service action");
    const found = ownedServiceIds(project, services, run);
    for (const { id, paused } of Object.values(found))
        if (paused !== (action === "pause")) run([action, id]);
    return found;
}

export function readOwnedRecoveryLogs(window, run = docker) {
    windowOf(window);
    const found = ownedServiceIds(window.project, ["arkd", "arkd-signer"], run);
    if (Object.values(found).some(({ running }) => !running))
        throw new Error("recovery service is not running");
    return Object.fromEntries([
        ["project", window.project],
        ...Object.entries(found).map(([service, { id }]) => [
            service,
            run([
                "logs",
                "--timestamps",
                "--since",
                new Date(window.startedAt).toISOString(),
                "--until",
                new Date(window.endedAt).toISOString(),
                "--tail",
                "1000",
                id,
            ]),
        ]),
    ]);
}
