import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const TAG = "v0.1.1";
const STEM = `arkade-compiler-${TAG}`;

export const ASSETS = {
    "darwin-arm64": `${STEM}-aarch64-apple-darwin.tar.gz`,
    "darwin-x64": `${STEM}-x86_64-apple-darwin.tar.gz`,
    "linux-arm64": `${STEM}-aarch64-unknown-linux-musl.tar.gz`,
    "linux-x64": `${STEM}-x86_64-unknown-linux-musl.tar.gz`,
    "win32-x64": `${STEM}-x86_64-pc-windows-msvc.zip`,
};

/** Verbatim from the release's SHA256SUMS: the digest, not the tag, pins the compiler. */
export const DIGESTS = {
    [ASSETS["darwin-arm64"]]: "a83f42f320a7b9d85a9a7207e3c16b23570c87de431cce09321d0b05e1d1a46a",
    [ASSETS["darwin-x64"]]: "0c88791c4fc365c39df58be53491e71d122375daad151689be7423ec73518412",
    [ASSETS["linux-arm64"]]: "f17cf7d585bc331da5291a55f7078373ec00460e4102b30591c7f81b7a5cda98",
    [ASSETS["linux-x64"]]: "eac6b4ff52a97cb4db71afc7551d27e4e02fb3a4ab844fd8bec2cb803c2091c2",
    [ASSETS["win32-x64"]]: "ebe0c227173b7189053936c55143563b4b907ce564c0bd4f15fabfc834321f71",
};

const DIR = ".reference/arkadec";
const EXE = process.platform === "win32" ? "arkadec.exe" : "arkadec";
export const BIN = resolve(DIR, EXE);

export function assetFor(platform = process.platform, arch = process.arch) {
    const asset = ASSETS[`${platform}-${arch}`];
    if (!asset) throw new Error(`arkadec: no pinned binary for ${platform}-${arch}`);
    return asset;
}

export function verifyAsset(asset, bytes) {
    const want = DIGESTS[asset];
    if (!want) throw new Error(`arkadec: no pinned digest for ${asset}`);
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== want) throw new Error(`arkadec: ${asset} is ${got}, pinned at ${want}`);
}

export async function fetchArkadec() {
    const asset = assetFor();
    const archive = resolve(DIR, asset);
    let bytes;
    if (existsSync(archive)) {
        bytes = readFileSync(archive);
    } else {
        const url = `https://github.com/arkade-os/compiler/releases/download/${TAG}/${asset}`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`arkadec: ${url} returned ${response.status}`);
        bytes = new Uint8Array(await response.arrayBuffer());
    }
    verifyAsset(asset, bytes);
    mkdirSync(DIR, { recursive: true });
    writeFileSync(archive, bytes);
    const scratch = mkdtempSync(join(tmpdir(), "taxi-arkadec-"));
    try {
        execFileSync("tar", ["-xf", archive, "-C", scratch], { stdio: "inherit" });
        copyFileSync(resolve(scratch, asset.replace(/\.(zip|tar\.gz)$/, ""), EXE), BIN);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
    return BIN;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
    console.log(await fetchArkadec());
