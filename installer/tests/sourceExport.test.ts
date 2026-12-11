/**
 * The public source export (scripts/sourceExport.mjs, copied by
 * scripts/publish-release.sh to subline-page/vctranslate) must hold every file
 * the desktop build and the browser add-on build read. Otherwise the GPL
 * source offer is incomplete, and a store reviewer cannot rebuild the add-on
 * (`node installer/scripts/buildMod.mjs` once failed on ./vencordSource.mjs).
 * The imports are followed from the build scripts, so a new file one of them
 * reads fails here until it is listed.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BROWSER_DIR, sourceExportFiles } from "../../scripts/sourceExport.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN = "src/userplugins/vcTranslate/";
const ENTRY_POINTS = ["installer/scripts/buildMod.mjs", "installer/scripts/buildWeb.mjs", `${BROWSER_DIR}/background.ts`];

/** Every repository file reached from `entries` by relative imports. */
function importClosure(entries: string[]): Set<string> {
    const seen = new Set<string>();
    const queue = [...entries];
    while (queue.length > 0) {
        const file = queue.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        const text = readFileSync(join(ROOT, file), "utf8");
        for (const [, spec] of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"'$]+)["']/g)) {
            const base = resolve(ROOT, dirname(file), spec!);
            const found = [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, join(base, "index.ts")].find(p => existsSync(p) && !p.endsWith("/"));
            expect(found, `${file} imports ${spec}`).toBeDefined();
            queue.push(relative(ROOT, found!).split("\\").join("/"));
        }
    }
    return seen;
}

describe("the public source export", () => {
    const exported = new Set(sourceExportFiles());

    it("holds every file the desktop and add-on builds import", () => {
        const missing = [...importClosure(ENTRY_POINTS)].filter(f => !f.startsWith(PLUGIN) && !exported.has(f));
        expect(missing).toEqual([]);
        expect(exported.has("installer/scripts/vencordSource.mjs")).toBe(true);
    });

    it("holds the files the builds copy rather than import: the settings tab and the add-on's own files", () => {
        expect(exported.has("installer/packaging/branding/sublineTab.tsx")).toBe(true);
        for (const f of ["background.ts", "router.ts", "content.js", "pageBridge.js", "rules.json", "icons/icon-128.png"]) {
            expect(exported.has(`${BROWSER_DIR}/${f}`), f).toBe(true);
        }
        for (const f of exported) expect(existsSync(join(ROOT, f)), f).toBe(true);
    });

    it("is what publish-release.sh copies", () => {
        const script = readFileSync(join(ROOT, "scripts", "publish-release.sh"), "utf8");
        expect(script).toContain("node scripts/sourceExport.mjs");
        expect(script).not.toMatch(/printf '%s\\n' installer\/packaging/);
    });

    it("the README names the add-on build, and the notices say the build changes Vencord", () => {
        const readme = readFileSync(join(ROOT, "scripts", "public", "vctranslate-README.md"), "utf8");
        for (const f of ["installer/scripts/buildWeb.mjs", "installer/scripts/vencordSource.mjs", "installer/scripts/webManifest.mjs", `${BROWSER_DIR}/`]) {
            expect(readme, f).toContain(f);
        }
        for (const script of ["installer/scripts/buildMod.mjs", "installer/scripts/buildWeb.mjs"]) {
            const text = readFileSync(join(ROOT, script), "utf8");
            expect(text, script).not.toContain("The complete corresponding source is that repository at that exact commit.");
            expect(text, script).toContain("changes the build makes to it");
        }
    });
});
