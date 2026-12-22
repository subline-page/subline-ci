import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const VENCORD_ESBUILD = join(import.meta.dirname, "..", "build", "vencord", "node_modules", "esbuild");

/**
 * The browser add-on's background bundle builds with the REAL build code
 * (buildWeb.mjs bundleBackground), so a desktop-only import (node:crypto in
 * causeSources.ts stopped release 0.2.22) fails here, not at release time.
 */
describe.skipIf(!existsSync(VENCORD_ESBUILD))("the add-on background bundle builds", () => {
    it("bundles with every desktop-only module stubbed", () => {
        const probe = join(SCRIPTS, `_bgprobe-${process.pid}.mjs`);
        const out = join(mkdtempSync(join(tmpdir(), "subline-bg-")), "background.js");
        const src = readFileSync(join(SCRIPTS, "buildWeb.mjs"), "utf8").replace(/\nmain\(\)\.catch\([^\n]*\n?$/, "\n");
        writeFileSync(probe, `${src}\nawait bundleBackground(process.argv[2]);\n`);
        try {
            const r = spawnSync(process.execPath, [probe, out], { encoding: "utf8", timeout: 120_000 });
            expect(r.stderr + r.stdout).not.toContain("ERROR");
            expect(r.status).toBe(0);
            const js = readFileSync(out, "utf8");
            expect(js).not.toMatch(/from\s*["']node:/);
            expect(js).toContain("readCauseSourcesSync");
        } finally {
            rmSync(probe, { force: true });
        }
    }, 150_000);
});
