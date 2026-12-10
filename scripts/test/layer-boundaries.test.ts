import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const ALLOWED: Record<string, (spec: string, typeOnly: boolean) => boolean> = {
    core: (spec, typeOnly) =>
        typeOnly && ["@arkade-taxi/covenant", "@arkade-taxi/protocol"].includes(spec),
    db: (spec) =>
        ["@arkade-taxi/core", "better-sqlite3"].includes(spec) || spec.startsWith("node:"),
};
const HANDLE_NAMES = [
    "Database",
    "assertNativeAccess",
    "withSdkAccess",
    "initializeSchema",
    "migrate",
    "openDatabase",
];
const AMBIENT =
    /\b(Date\.now|new Date\(|process\.|fetch\(|setTimeout|setInterval|Math\.random|console\.|crypto\.)/;
const SQL =
    /\b(SELECT\s.+\sFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|INDEX))\b/;

const posix = (path: string) => relative(root, path).split(sep).join("/");

function imports(file: string, source: string) {
    const found: { spec: string; typeOnly: boolean; names: string[] }[] = [];
    const visit = (node: ts.Node): void => {
        if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            const bindings = ts.isImportDeclaration(node)
                ? node.importClause?.namedBindings
                : node.exportClause;
            found.push({
                spec: node.moduleSpecifier.text,
                // Clause level only: `import { type X }` still loads the module at runtime.
                typeOnly: ts.isImportDeclaration(node)
                    ? !!node.importClause?.isTypeOnly
                    : node.isTypeOnly,
                names:
                    bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
                        ? bindings.elements.map(
                              (element) => (element.propertyName ?? element.name).text,
                          )
                        : [],
            });
        } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
            const [argument] = node.arguments;
            const spec = argument && ts.isStringLiteralLike(argument) ? argument.text : "<dynamic>";
            found.push({ spec, typeOnly: false, names: [] });
        } else if (
            ts.isImportTypeNode(node) &&
            ts.isLiteralTypeNode(node.argument) &&
            ts.isStringLiteral(node.argument.literal)
        ) {
            const names = node.qualifier ? [node.qualifier.getText().split(".")[0]] : [];
            found.push({ spec: node.argument.literal.text, typeOnly: true, names });
        }
        ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    return found;
}

function violations(file: string, source: string): string[] {
    const path = posix(file);
    const pkg = path.split("/")[1];
    const found: string[] = [];
    for (const { spec, typeOnly, names } of imports(file, source)) {
        const local = spec.startsWith(".");
        const target = local ? posix(resolve(dirname(file), spec)) : spec;
        const at = `${path} imports ${spec}`;
        // A relative path out of its own src would step around every rule below.
        if (local && !target.startsWith(`packages/${pkg}/src/`)) found.push(`escape: ${at}`);
        if (/^(@arkade-taxi\/db|packages\/db\/src)\/testing(\.[jt]s)?$/.test(target))
            found.push(`testing: ${at}`);
        if (pkg === "core" && !local && !ALLOWED.core(spec, typeOnly)) found.push(`R1: ${at}`);
        if (
            pkg === "app" &&
            (spec === "better-sqlite3" ||
                (spec === "@arkade-taxi/db" && names.some((name) => HANDLE_NAMES.includes(name))))
        )
            found.push(`R3: ${at}`);
        if (pkg === "db" && !local && !ALLOWED.db(spec, typeOnly)) found.push(`R4: ${at}`);
    }
    const ambient = pkg === "core" && AMBIENT.exec(source);
    if (ambient) found.push(`R2: ${path} uses ${ambient[0]}`);
    const sql =
        pkg !== "db" && !path.startsWith("packages/app/src/admin/static") && SQL.exec(source);
    if (sql) found.push(`R6: ${path} holds ${sql[0]}`);
    return found;
}

const sources = readdirSync(resolve(root, "packages")).flatMap((pkg) => {
    const src = resolve(root, "packages", pkg, "src");
    return readdirSync(src, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts"))
        .map((name) => resolve(src, name));
});

describe("layer boundaries", () => {
    it("reads the sources of every layer", () => {
        expect(new Set(sources.map((file) => posix(file).split("/")[1]))).toEqual(
            new Set(["app", "client", "core", "covenant", "db", "protocol"]),
        );
    });

    it("holds R1 to R4, R6 and the testing subpath across packages/*/src", () => {
        expect(sources.flatMap((file) => violations(file, readFileSync(file, "utf8")))).toEqual([]);
    });

    it("R5: keeps each layer's dependencies to its rule", () => {
        const dependencies = (pkg: string) =>
            Object.keys(
                JSON.parse(readFileSync(resolve(root, "packages", pkg, "package.json"), "utf8"))
                    .dependencies ?? {},
            );
        expect(dependencies("core")).toEqual(["@arkade-taxi/covenant"]);
        expect(dependencies("app")).not.toContain("better-sqlite3");
        expect(dependencies("db")).not.toContain("@arkade-os/sdk");
    });

    it.each([
        ["R1", "core", 'import { AssetIdRef } from "@arkade-taxi/covenant";'],
        ["R2", "core", "export const now = () => Date.now();"],
        ["R3", "app", 'import type { Database } from "@arkade-taxi/db";'],
        ["R3", "app", 'export type Handle = import("@arkade-taxi/db").Database;'],
        ["R4", "db", 'import { Wallet } from "@arkade-os/sdk";'],
        ["R6", "app", 'export const sql = "SELECT id FROM advances";'],
        ["testing", "app", 'import { openTestStore } from "@arkade-taxi/db/testing";'],
        ["testing", "db", 'export * from "./testing";'],
        ["escape", "app", 'import { openDatabase } from "../../db/src/store";'],
    ])("flags a planted %s violation in %s: %s", (rule, pkg, source) => {
        expect(violations(resolve(root, "packages", pkg, "src", "planted.ts"), source)).toEqual([
            expect.stringMatching(new RegExp(`^${rule}: `)),
        ]);
    });
});
