import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "fixToMain.sh");

/** A repo: base → (main: version bump + other work) and base → fix (the draft). */
function repo(conflict = false) {
    const d = mkdtempSync(join(tmpdir(), "subline-fixmain-"));
    const g = (...a: string[]) => execFileSync("git", a, { cwd: d, encoding: "utf8" }).trim();
    g("init", "-q", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    writeFileSync(join(d, "rewrites.mjs"), "a\nb\nc\n"); writeFileSync(join(d, "version"), "0.2.19\n");
    g("add", "."); g("commit", "-qm", "base"); const base = g("rev-parse", "HEAD");
    g("checkout", "-qb", "draft");
    writeFileSync(join(d, "rewrites.mjs"), "a\nb\nc\nFIX\n"); g("commit", "-qam", "patch fix"); const fix = g("rev-parse", "HEAD");
    g("checkout", "-q", "main");
    writeFileSync(join(d, "version"), "0.2.20\n");
    if (conflict) writeFileSync(join(d, "rewrites.mjs"), "a\nb\nc\nOTHER\n");
    g("commit", "-qam", "main work"); const mainHead = g("rev-parse", "HEAD");
    const run = () => spawnSync("bash", [SCRIPT, base, fix], { cwd: d, encoding: "utf8" });
    return { d, g, base, fix, mainHead, run };
}

describe("scripts/fixToMain.sh: an auto-fix lands on main too (0.2.21 left main without it)", () => {
    it("picks the fix onto main, keeps main's own work, and a re-run picks nothing", () => {
        const r = repo();
        const first = r.run();
        expect(first.status).toBe(0);
        expect(first.stdout.trim()).toBe("picked 1");
        expect(r.g("show", "HEAD:rewrites.mjs")).toContain("FIX");
        expect(r.g("show", "HEAD:version")).toBe("0.2.20");
        expect(r.g("log", "-1", "--format=%B")).toContain(`cherry picked from commit ${r.fix}`);
        const again = r.run();
        expect(again.status).toBe(0);
        expect(again.stdout.trim()).toBe("picked 0");
    });
    it("a conflict leaves main exactly as it was and exits 3", () => {
        const r = repo(true);
        const res = r.run();
        expect(res.status).toBe(3);
        expect(res.stdout).toContain("conflict at");
        expect(r.g("rev-parse", "HEAD")).toBe(r.mainHead);
        expect(r.g("status", "--porcelain")).toBe("");
    });
    it("main has the same change already without the -x line (a fix reused from main): nothing picked, no conflict", () => {
        const r = repo();
        writeFileSync(join(r.d, "rewrites.mjs"), "a\nb\nc\nFIX\n");
        r.g("commit", "-qam", "same change on main");
        const head = r.g("rev-parse", "HEAD");
        const res = r.run();
        expect(res.status).toBe(0);
        expect(res.stdout.trim()).toBe("picked 0");
        expect(r.g("rev-parse", "HEAD")).toBe(head);
        expect(r.g("status", "--porcelain")).toBe("");
    });
    it("an unreadable commit exits 4 and touches nothing", () => {
        const r = repo();
        const res = spawnSync("bash", [SCRIPT, r.base, "0".repeat(40)], { cwd: r.d, encoding: "utf8" });
        expect(res.status).toBe(4);
        expect(r.g("rev-parse", "HEAD")).toBe(r.mainHead);
    });
});
