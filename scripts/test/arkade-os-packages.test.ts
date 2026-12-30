import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);

it("resolves one SDK for the swap and every Taxi package that pins it", () => {
    const sdk = realpathSync(require.resolve("@arkade-os/sdk"));
    for (const from of [
        require.resolve("@arkade-os/swap"),
        ...["app", "client", "covenant"].map((name) =>
            join(root, "packages", name, "package.json"),
        ),
    ])
        expect(realpathSync(createRequire(from).resolve("@arkade-os/sdk"))).toBe(sdk);
});

it.each(["app", "client", "covenant", "protocol"])(
    "keeps the swap compiler out of %s runtime dependencies",
    (name) => {
        const manifest = JSON.parse(
            readFileSync(join(root, "packages", name, "package.json"), "utf8"),
        );
        for (const section of ["dependencies", "optionalDependencies", "peerDependencies"])
            expect(Object.keys(manifest[section] ?? {})).not.toContain("@arkade-os/swap");
    },
);
