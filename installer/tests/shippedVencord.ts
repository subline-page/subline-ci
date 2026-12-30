/**
 * The Vencord source Subline ships, for tests of what it DOES (never of its
 * text). SUBLINE_VENCORD_TREE names a built candidate's build/vencord (the
 * compat track runs these tests on it: compat-candidate.yml); else this
 * checkout's own build, when it is a finished build of the pin; else null.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const ts = createRequire(join(import.meta.dirname, "..", "package.json"))("typescript");
const OWN = join(import.meta.dirname, "..", "build", "vencord");

function ownBuild(): string | null {
    if (!existsSync(join(OWN, ".git")) || !existsSync(join(OWN, "dist", "renderer.js"))) return null;
    const pin = JSON.parse(readFileSync(join(import.meta.dirname, "..", "vencord.pin.json"), "utf8"));
    const head = spawnSync("git", ["-C", OWN, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    return head === pin.commit && existsSync(join(OWN, "src", "components", "settings", "tabs", "subline")) ? OWN : null;
}

export const NAMED_TREE = process.env.SUBLINE_VENCORD_TREE || null;
export const TREE = NAMED_TREE ?? ownBuild();

export const treeFile = (file: string): string | null => {
    const p = TREE && join(TREE, ...file.split("/"));
    return p && existsSync(p) ? readFileSync(p, "utf8") : null;
};

/** A stand-in for any import: every property, call and construction gives another one. */
export function anything(): any {
    const f: any = function () { };
    return new Proxy(f, {
        get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === Symbol.iterator ? function* () { } : k === "then" ? undefined : k === "prototype" ? f.prototype : anything()),
        apply: () => anything(),
        construct: () => anything()
    });
}

/** Vencord's build constants, as Subline's desktop build sets them. */
const BUILD = { IS_DEV: false, IS_REPORTER: false, IS_WEB: false, IS_EXTENSION: false, IS_USERSCRIPT: false, IS_VESKTOP: false, IS_STANDALONE: true, IS_UPDATER_DISABLED: true, IS_DISCORD_DESKTOP: true, IS_ANTI_CRASH_TEST: false, window: anything(), VencordNative: anything() };

/** Compile a Vencord TypeScript module and run it: the given imports are real, every other one is `anything`. */
export function loadModule(source: string, fileName: string, imports: Record<string, unknown>, globals: Record<string, unknown> = {}): any {
    const { outputText } = ts.transpileModule(source, {
        fileName,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: "__h", jsxFragmentFactory: "__f", esModuleInterop: false }
    });
    const module = { exports: {} as any };
    const req = (name: string) => imports[name] ?? anything();
    const all: Record<string, unknown> = { ...BUILD, ...globals };
    const names = Object.keys(all);
    new Function("require", "module", "exports", "__h", "__f", ...names, outputText)(req, module, module.exports, (...a: unknown[]) => a, null, ...names.map(n => all[n]));
    return module.exports;
}
