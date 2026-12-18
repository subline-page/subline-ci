/**
 * THE LIVE RELEASE'S VENCORD FIXES ON A NEWER VENCORD (scripts/compat.mjs
 * fit-rewrites; owner-page row 31, 2026-12-18). The compat track builds the
 * live release on a newer Vencord. v1.15.22 already has the chatButtons fix,
 * so the live rewrite found its anchor 0 times and the build stopped: no
 * candidate could ever be made. Worst cases first: a fix is skipped ONLY on
 * proof, ONLY on the exact file it was proven on; every other change upstream
 * makes to code a rewrite targets still stops the build with its cause.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { fitBlock, fitRewrites, sha256, splitFitBlock } from "../../scripts/compat.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const COMPAT = join(ROOT, "scripts", "compat.mjs");

/** A live vencordRewrites.mjs as the releases ship it: rewriteExactlyOnce, UPSTREAM_PATCH_FIXES, fixUpstreamPatches. */
function liveModule(fixes: Array<{ file: string; what: string; from: string; to: string }>): string {
    return [
        "export function rewriteExactlyOnce(source, from, to, { file, what }) {",
        "    const seen = source.split(from).length - 1;",
        "    if (seen !== 1) throw new Error(`Cannot rewrite ${file}: expected exactly one ${what}, found ${seen}.`);",
        "    return source.replace(from, () => to);",
        "}",
        `export const UPSTREAM_PATCH_FIXES = ${JSON.stringify(fixes)};`,
        "export function fixUpstreamPatches(file, source) {",
        "    let out = source;",
        "    for (const fix of UPSTREAM_PATCH_FIXES) if (fix.file === file) out = rewriteExactlyOnce(out, fix.from, fix.to, { file, what: fix.what });",
        "    return out;",
        "}",
        ""
    ].join("\n");
}

const CHAT = { file: "src/chat.ts", what: "chat find", from: "find: 'sticker'", to: "find: 'appLauncher'" };
const OFF = { file: "src/badges.tsx", what: "badges OFF path", from: "// OFF path\n", to: "" };
const DIR = { file: "src/badges.tsx", what: "badges directory find", from: "find: 'closed'", to: "find: 'panel'" };
const MAIN_OFF = { file: "src/badges.tsx", what: "badges OFF path", from: "head\n// OFF path\n// ON path", to: "head\n// ON path" };

/** A scratch candidate: the live module at installer/scripts/vencordRewrites.mjs and a new Vencord's files. */
function scratch(live: string, vencord: Record<string, string>, main = liveModule([CHAT, MAIN_OFF, DIR])) {
    const dir = mkdtempSync(join(tmpdir(), "fit-"));
    mkdirSync(join(dir, "cand"), { recursive: true });
    const rewrites = join(dir, "cand", "vencordRewrites.mjs");
    writeFileSync(rewrites, live);
    writeFileSync(join(dir, "main.mjs"), main);
    for (const [f, text] of Object.entries(vencord)) { mkdirSync(join(dir, "v", f, ".."), { recursive: true }); writeFileSync(join(dir, "v", f), text); }
    mkdirSync(join(dir, "v"), { recursive: true });
    const run = (...extra: string[]) => spawnSync(process.execPath, [COMPAT, "fit-rewrites", "--rewrites", rewrites, "--main-rewrites", join(dir, "main.mjs"), "--vencord", join(dir, "v"), ...extra], { encoding: "utf8" });
    const load = async () => import(`${pathToFileURL(rewrites).href}?t=${Math.random()}`);
    return { dir, rewrites, run, load };
}

describe("fitRewrites: which live fixes the new Vencord already has", () => {
    const read = (files: Record<string, string>) => (f: string) => files[f] ?? null;

    it("WC1 upstream CHANGED the code a rewrite targets (anchor gone, fix not there): kept, the build stops", () => {
        const r = fitRewrites([CHAT], [], read({ "src/chat.ts": "find: 'somethingElse'" }));
        expect(r.has).toEqual([]);
        expect(r.rows[0]).toMatchObject({ skip: false, why: expect.stringContaining("the build stops") });
    });

    it("WC2 upstream REMOVED the file: kept, the build stops", () => {
        const r = fitRewrites([CHAT], [CHAT], read({}));
        expect(r.has).toEqual([]);
        expect(r.rows[0]!.why).toContain("file is gone");
    });

    it("WC3 upstream DUPLICATED the anchor: kept, the build stops", () => {
        const r = fitRewrites([CHAT], [], read({ "src/chat.ts": "find: 'sticker'\nfind: 'sticker'" }));
        expect(r.has).toEqual([]);
        expect(r.rows[0]!.why).toContain("2 times");
    });

    it("WC4 upstream HAS the fix (anchor gone, its result there): skipped, proven on that file's SHA-256", () => {
        const src = "x\nfind: 'appLauncher'\ny";
        const r = fitRewrites([CHAT], [], read({ "src/chat.ts": src }));
        expect(r.has).toEqual([{ file: "src/chat.ts", what: "chat find", sha256: sha256(src) }]);
    });

    it("WC5 a removal (to is empty) is skipped only when main's fix of the same file and name proves it; else the build stops", () => {
        const src = "head\n// ON path\nfind: 'closed'";
        expect(fitRewrites([OFF], [MAIN_OFF], read({ "src/badges.tsx": src })).has).toHaveLength(1);
        expect(fitRewrites([OFF], [], read({ "src/badges.tsx": src })).has).toEqual([]);
        // main's entry of another name proves nothing.
        expect(fitRewrites([OFF], [{ ...MAIN_OFF, what: "other" }], read({ "src/badges.tsx": src })).has).toEqual([]);
        // main's anchor still there: upstream does not have it.
        expect(fitRewrites([OFF], [MAIN_OFF], read({ "src/badges.tsx": "head\n// OFF path\n// ON path" })).has).toEqual([]);
    });

    it("a fix whose anchor is there once applies as before", () => {
        const r = fitRewrites([DIR], [], read({ "src/badges.tsx": "find: 'closed'" }));
        expect(r.has).toEqual([]);
        expect(r.rows[0]!.why).toContain("applies");
    });

    it("no proof, no block: fitBlock of nothing is empty", () => {
        expect(fitBlock([])).toBe("");
    });
});

describe("the machine block in the live module (what the build runs)", () => {
    const NEW_CHAT = "patches\nfind: 'appLauncher'\nmatch";
    const NEW_BADGES = "head\n// ON path\nfind: 'closed'\n";

    it("WC6 the real break: the live module stops on the new Vencord; with the block every file builds, the other fixes still apply", async () => {
        const s = scratch(liveModule([CHAT, OFF, DIR]), { "src/chat.ts": NEW_CHAT, "src/badges.tsx": NEW_BADGES });
        const before = await s.load();
        expect(() => before.fixUpstreamPatches("src/chat.ts", NEW_CHAT)).toThrow(/found 0/);
        expect(() => before.fixUpstreamPatches("src/badges.tsx", NEW_BADGES)).toThrow(/found 0/);
        const w = s.run("--write");
        expect(w.status, w.stderr).toBe(0);
        expect(w.stdout).toMatch(/SKIP {2}src\/chat\.ts/);
        expect(w.stdout).toMatch(/SKIP {2}src\/badges\.tsx: badges OFF path/);
        expect(w.stdout).toMatch(/keep {2}src\/badges\.tsx: badges directory find/);
        const after = await s.load();
        expect(after.fixUpstreamPatches("src/chat.ts", NEW_CHAT)).toBe(NEW_CHAT);
        expect(after.fixUpstreamPatches("src/badges.tsx", NEW_BADGES)).toBe("head\n// ON path\nfind: 'panel'\n");
    });

    it("WC7 any other source goes to the live function unchanged: the live tests' fixtures keep their results", async () => {
        const s = scratch(liveModule([CHAT, OFF, DIR]), { "src/chat.ts": NEW_CHAT, "src/badges.tsx": NEW_BADGES });
        expect(s.run("--write").status).toBe(0);
        const m = await s.load();
        // The old Vencord (anchor there): rewritten exactly as before.
        expect(m.fixUpstreamPatches("src/chat.ts", "find: 'sticker'")).toBe("find: 'appLauncher'");
        // A source with the fix that is NOT the proven file (one byte apart): stops as before.
        expect(() => m.fixUpstreamPatches("src/chat.ts", NEW_CHAT + " ")).toThrow(/found 0/);
        expect(() => m.fixUpstreamPatches("src/chat.ts", "find: 'appLauncher'")).toThrow(/found 0/);
        // Another file: untouched.
        expect(m.fixUpstreamPatches("src/other.ts", "abc")).toBe("abc");
    });

    it("WC8 the publish recheck: the exact block passes; a block changed by one character, or none where one is due, does not; a second --write is refused", () => {
        const s = scratch(liveModule([CHAT, OFF, DIR]), { "src/chat.ts": NEW_CHAT, "src/badges.tsx": NEW_BADGES });
        const none = s.run();
        expect(none.status).toBe(1);
        expect(s.run("--write").status).toBe(0);
        expect(s.run().status).toBe(0);
        expect(s.run("--write").status).toBe(2);
        const text = readFileSync(s.rewrites, "utf8");
        writeFileSync(s.rewrites, text.replace(/"sha256":"[0-9a-f]/, m => m.slice(0, -1) + (m.endsWith("0") ? "1" : "0")));
        expect(s.run().status).toBe(1);
        // The live release's own part is kept byte for byte.
        expect(splitFitBlock(text).own).toBe(liveModule([CHAT, OFF, DIR]));
    });

    it("WC9 nothing proven (upstream changed the code): no block is written, the build still stops with the cause", async () => {
        const s = scratch(liveModule([CHAT]), { "src/chat.ts": "find: 'renamed'" });
        const w = s.run("--write");
        expect(w.status).toBe(0);
        expect(w.stdout).toContain("Nothing to skip");
        expect(readFileSync(s.rewrites, "utf8")).toBe(liveModule([CHAT]));
        const m = await s.load();
        expect(() => m.fixUpstreamPatches("src/chat.ts", "find: 'renamed'")).toThrow(/found 0/);
    });
});

/** The real case, on this machine's Vencord checkout when it is the pin (v1.15.22) and git has the live tag. */
const VENCORD = join(ROOT, "installer", "build", "vencord");
const pinned = (() => {
    try {
        const pin = JSON.parse(readFileSync(join(ROOT, "installer", "vencord.pin.json"), "utf8"));
        const head = spawnSync("git", ["-C", VENCORD, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
        const live = spawnSync("git", ["-C", ROOT, "cat-file", "-e", "v0.2.16:installer/scripts/vencordRewrites.mjs"]).status === 0;
        return existsSync(join(VENCORD, ".git")) && head === pin.commit && pin.version === "1.15.22" && live;
    } catch { return false; }
})();

describe.runIf(pinned)("ROW 31 on the real code: live 0.2.16's fixes on Vencord v1.15.22", () => {
    it("stops without the block (the owner-page failure), builds every file with it", async () => {
        const files: Record<string, string> = {};
        for (const f of ["src/api/Notices.tsx", "src/plugins/_api/chatButtons.ts", "src/plugins/_api/badges/index.tsx"]) {
            files[f] = spawnSync("git", ["-C", VENCORD, "show", `HEAD:${f}`], { encoding: "utf8", maxBuffer: 1 << 24 }).stdout;
        }
        const live = spawnSync("git", ["-C", ROOT, "show", "v0.2.16:installer/scripts/vencordRewrites.mjs"], { encoding: "utf8", maxBuffer: 1 << 24 }).stdout;
        const s = scratch(live, files, readFileSync(join(ROOT, "installer", "scripts", "vencordRewrites.mjs"), "utf8"));
        const before = await s.load();
        expect(() => before.fixUpstreamPatches("src/plugins/_api/chatButtons.ts", files["src/plugins/_api/chatButtons.ts"])).toThrow(/ChatInputButtonAPI find \(upstream f63ad3e\), found 0/);
        const w = s.run("--write");
        expect(w.status, w.stderr).toBe(0);
        expect(w.stdout.match(/^SKIP/gm)).toHaveLength(2);
        const after = await s.load();
        for (const [f, text] of Object.entries(files)) expect(() => after.fixUpstreamPatches(f, text), f).not.toThrow();
        // Notices and the two badge fixes the new Vencord lacks still apply.
        expect(after.fixUpstreamPatches("src/api/Notices.tsx", files["src/api/Notices.tsx"])).not.toBe(files["src/api/Notices.tsx"]);
        expect(after.fixUpstreamPatches("src/plugins/_api/badges/index.tsx", files["src/plugins/_api/badges/index.tsx"])).toContain("showBadgeIndicators");
    });
});
