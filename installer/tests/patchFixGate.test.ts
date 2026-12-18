/**
 * scripts/patchFixGate.mjs: the gates a machine-made patch fix must pass
 * before it publishes itself (owner plan 2026-12-18: behaviour decides, never
 * the shape of the diff). Worst cases first: a fix that changes Discord's code
 * outside the broken patches, a fix that adds a feature, a fix that slips code
 * into a file that is no patch definition, a fix that leaves code unparsable.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    builtSourceDiff, diffGate, fileRule, judgeChannel, judgeCompatChannel, judgeLiterals, judgeScope, judgeSubline, pairPatches, parses, patchAll, patchOutput, refusalOf, skeleton
} from "../../scripts/patchFixGate.mjs";

const ts = createRequire(join(import.meta.dirname, "..", "package.json"))("typescript");
const mods = (o: Record<string, string>) => new Map(Object.entries(o));
const patch = (find: unknown, match: unknown, replace: unknown = "<$1>", extra: Record<string, unknown> = {}) => ({ find, replacement: [{ match, replace }], ...extra });
const shipped = (plugins: Array<{ name: string; patches: any[] }>, active = plugins.map(p => p.name)) => ({ plugins, active: new Set(active) });

const PATCHES = `
const HELPER = String.raw\`children:\\[\`;
export const P = [
    {
        find: "postTitleRef:",
        replacement: [{
            // a comment
            match: /(?<=children:\\[)(\\i)(?=,)/,
            replace: "$self.title($1)"
        }]
    }
];
`;

describe("fileRule: the files that define patches, and nothing else", () => {
    it("Subline's plugin entry and patch sources, Vencord's rewrites, the relay's find names", () => {
        expect(fileRule("src/userplugins/vcTranslate/surfaces/patches.ts")).toBe("plugin");
        expect(fileRule("src/userplugins/vcTranslate/surfaces/forum/title.tsx")).toBe("plugin");
        expect(fileRule("src/userplugins/vcTranslate/index.tsx")).toBe("plugin");
        expect(fileRule("installer/scripts/vencordRewrites.mjs")).toBe("rewrites");
        expect(fileRule("relay/src/features.ts")).toBe("features");
    });
    it("never tests, scripts, workflows, the transport, the build stamp or anything else", () => {
        for (const p of [
            "src/userplugins/vcTranslate/surfaces/tests/x.test.ts", "src/userplugins/vcTranslate/surfaces/a.test.ts", "src/userplugins/vcTranslate/transport.ts",
            "scripts/patchFixGate.mjs", ".github/workflows/patch-fix.yml", "installer/scripts/buildMod.mjs", "package.json",
            "src/userplugins/vcTranslate/README.md", "relay/src/index.ts", "src/userplugins/vcTranslate/buildStamp.ts", "src/userplugins/vcTranslate/surfaces/../account.ts"
        ]) expect(fileRule(p), p).toBeNull();
    });
});

describe("judgeLiterals lists find/match changes and never refuses a shape", () => {
    it("a changed match: listed with old and new", () => {
        const r = judgeLiterals(ts, PATCHES, PATCHES.replace("(?<=children:\\[)", "(?<=children:\\[|kids:\\[)"), "patches.ts");
        expect(r).toMatchObject({ ok: true, sameShape: true });
        expect(r.changes).toHaveLength(1);
        expect(r.changes[0]!.new).toContain("kids:");
    });
    it("a changed helper constant or replace: ok, not the same shape, nothing listed (behaviour decides)", () => {
        expect(judgeLiterals(ts, PATCHES, PATCHES.replace("children:\\[`", "kids:\\[`"), "patches.ts")).toMatchObject({ ok: true, sameShape: false, changes: [] });
        expect(judgeLiterals(ts, PATCHES, PATCHES.replace("$self.title($1)", "$self.title($1,1)"), "patches.ts")).toMatchObject({ ok: true, sameShape: false });
    });
    it("text that does not parse: refused", () => {
        expect(judgeLiterals(ts, PATCHES, PATCHES.replace("];", "]];"), "patches.ts").ok).toBe(false);
    });
});

describe("diffGate (a real git range): allowed files, edits only, still parses", () => {
    const repo = mkdtempSync(join(tmpdir(), "subline-gate-"));
    const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
    const put = (p: string, text: string) => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text); };
    const FILE = "src/userplugins/vcTranslate/surfaces/patches.ts";
    g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    put(FILE, PATCHES);
    put("installer/scripts/vencordRewrites.mjs", "export const UPSTREAM_PATCH_FIXES = [\n];\n");
    g("add", "-A"); g("commit", "-q", "-m", "base");
    const base = g("rev-parse", "HEAD");
    const commit = () => { g("add", "-A"); g("commit", "-q", "-m", "c"); return g("rev-parse", "HEAD"); };
    const reset = () => { g("reset", "-q", "--hard", base); g("clean", "-qfd"); };

    it("a find change passes and is listed", () => {
        reset();
        put(FILE, PATCHES.replace('"postTitleRef:"', '"postTitleRef2:"'));
        const r = diffGate(ts, repo, base, commit());
        expect(r.ok).toBe(true);
        expect(r.files).toEqual([FILE]);
        expect(r.changes[0]!.new).toBe('"postTitleRef2:"');
    });
    it("a helper constant change and a Vencord patch entry pass (the shape rules are gone; the behaviour gate judges them)", () => {
        reset();
        put(FILE, PATCHES.replace("children:\\[`", "kids:\\[`"));
        put("installer/scripts/vencordRewrites.mjs", "const NEW_FIND = \"a\";\nexport const UPSTREAM_PATCH_FIXES = [\n    { file: \"src/plugins/x/index.ts\", from: NEW_FIND, to: \"b\" },\n];\n");
        const r = diffGate(ts, repo, base, commit());
        expect(r.problems).toEqual([]);
        expect(r.ok).toBe(true);
    });
    it("a fix that also touches a script, adds a file or leaves a file unparsable: refused", () => {
        reset();
        put("evil.mjs", "x");
        expect(diffGate(ts, repo, base, commit()).problems.join(" ")).toContain("evil.mjs");
        reset();
        put("src/userplugins/vcTranslate/surfaces/new.ts", "export const x = 1;\n");
        expect(diffGate(ts, repo, base, commit()).problems.join(" ")).toContain("not add or delete");
        reset();
        put(FILE, PATCHES.replace("];", "]];"));
        expect(diffGate(ts, repo, base, commit()).problems.join(" ")).toContain("does not parse");
    });
    it("an empty fix: refused", () => {
        reset();
        expect(diffGate(ts, repo, base, base).ok).toBe(false);
    });
});

describe("judgeScope: a fix restores, it never adds or drops a feature", () => {
    const A = { name: "A", patches: [patch("x", /(a)/)] };
    it("the same plugins, patch counts and running set: ok", () => {
        expect(judgeScope(shipped([A]), shipped([{ name: "A", patches: [patch("y", /(b)/)] }])).ok).toBe(true);
    });
    it("an added or dropped plugin, an added patch, a plugin switched on: refused", () => {
        expect(judgeScope(shipped([A]), shipped([A, { name: "B", patches: [] }])).problems.join(" ")).toContain("added B");
        expect(judgeScope(shipped([A]), shipped([{ name: "A", patches: [patch("x", /(a)/), patch("y", /b/)] }])).problems.join(" ")).toContain("1 to 2");
        expect(judgeScope(shipped([A, { name: "B", patches: [] }], ["A"]), shipped([A, { name: "B", patches: [] }])).problems.join(" ")).toContain("which plugins run");
    });
    it("a patch turned into an `all` patch (every module its find hits, more places than the release patched): refused", () => {
        expect(judgeScope(shipped([A]), shipped([{ name: "A", patches: [patch("x", /(a)/, "<$1>", { all: true })] }])).problems.join(" ")).toContain("all");
    });
});

describe("pairPatches lists what changed, beyond find/match too", () => {
    it("a find, a match and a replace change", () => {
        const c = pairPatches([{ name: "A", patches: [patch("x", /(a)/), patch("y", /(b)/)] }], [{ name: "A", patches: [patch("x2", /(a|c)/), patch("y", /(b)/, "<$1>!")] }]);
        expect(c.map(x => [x.index, x.find?.new ?? null, x.matches.length, x.other])).toEqual([[0, '"x2"', 1, false], [1, null, 0, true]]);
    });
    it("skeleton ignores find and match only", () => {
        expect(skeleton(patch("x", /a/))).toBe(skeleton(patch("y", /b/)));
        expect(skeleton(patch("x", /a/, "1"))).not.toBe(skeleton(patch("x", /a/, "2")));
    });
});

describe("judgeChannel: Discord's code with the fix equals the release's, except where a patch broken on that channel works", () => {
    // Module 1 holds the broken place (the release's find no longer hits it), 2 and 3 other places.
    const modules = mods({ 1: "function(){postTitleReference:a(1)}", 2: "function(){badge(2)}", 3: "function(){badge(3);other(3)}" });
    const broken = patch("postTitleRef:", /a\((\d)\)/, "A($1)");
    const badge = patch("badge(2)", /badge\((\d)\)/, "B($1)");
    const release = shipped([{ name: "S", patches: [broken, badge] }]);
    const judge = (head: any) => judgeChannel({ base: release, head, modules, channel: "canary" });

    it("the fix of the broken patch changes only its module: ok", () => {
        const r = judge(shipped([{ name: "S", patches: [patch("postTitleReference:", /a\((\d)\)/, "A($1)"), badge] }]));
        expect(r.code.broken).toEqual(["S#0"]);
        expect(r.code.differing).toEqual(["1"]);
        expect(r.code.ok).toBe(true);
        expect(r.problems).toEqual([]);
    });
    it("a working patch changed so that its code changes (a new replace): refused, with the module and the difference", () => {
        const r = judge(shipped([{ name: "S", patches: [patch("postTitleReference:", /a\((\d)\)/, "A($1)"), patch("badge(2)", /badge\((\d)\)/, "C($1)")] }]));
        expect(r.code.ok).toBe(false);
        expect(r.code.refused.map(x => x.id)).toEqual(["2"]);
        expect(r.code.refused[0]!.base).toContain("B(2)");
        expect(r.code.refused[0]!.head).toContain("C(2)");
        expect(r.problems[0]).toContain("module 2 differs from the release");
    });
    it("a working patch rewritten with the same effect (another find, the same output): ok", () => {
        const r = judge(shipped([{ name: "S", patches: [broken, patch("{badge(2)", /badge\((\d)\)/, "B($1)")] }]));
        expect(r.code.ok).toBe(true);
        expect(r.code.differing).toEqual([]);
    });
    it("a working patch moved to another place (module 3 instead of 2): refused on both modules", () => {
        const r = judge(shipped([{ name: "S", patches: [broken, patch("badge(3)", /badge\((\d)\)/, "B($1)")] }]));
        expect(r.code.ok).toBe(false);
        expect(r.code.refused.map(x => x.id).sort()).toEqual(["2", "3"]);
    });
    it("a fix that leaves the module unparsable: refused by the parse check", () => {
        const r = judge(shipped([{ name: "S", patches: [patch("postTitleReference:", /a\((\d)\)/, "A($1"), badge] }]));
        expect(r.code.ok).toBe(true);
        expect(r.parse).toEqual({ ok: false, unparsable: ["1"] });
    });
    it("patchAll applies each patch on the code the earlier ones left, the first module only unless `all`", () => {
        const { code, touched } = patchAll([{ name: "S", patches: [patch("badge(", /badge\((\d)\)/, "B($1)")] }], new Set(["S"]), modules);
        expect([...code.keys()]).toEqual(["2"]);
        expect([...touched.get("S#0")!]).toEqual(["2"]);
    });
});

describe("builtSourceDiff: the built mod differs only in patch files", () => {
    const tree = (files: Record<string, string>) => {
        const d = mkdtempSync(join(tmpdir(), "subline-built-"));
        for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
        return d;
    };
    const base = { "src/userplugins/vcTranslate/surfaces/patches.ts": "a", "src/plugins/_api/badges/index.tsx": "b", "src/main/patcher.ts": "c" };

    it("Subline's plugin and a Vencord plugin file an UPSTREAM_PATCH_FIXES entry names: ok", () => {
        const r = builtSourceDiff(tree(base), tree({ ...base, "src/userplugins/vcTranslate/surfaces/patches.ts": "a2", "src/plugins/_api/badges/index.tsx": "b2" }), ["src/plugins/_api/badges/index.tsx"]);
        expect(r.ok).toBe(true);
        expect(r.differing).toHaveLength(2);
    });
    it("a Vencord plugin no entry names, or the desktop loader: refused", () => {
        expect(builtSourceDiff(tree(base), tree({ ...base, "src/plugins/_api/badges/index.tsx": "b2" }), []).refused).toEqual(["src/plugins/_api/badges/index.tsx"]);
        expect(builtSourceDiff(tree(base), tree({ ...base, "src/main/patcher.ts": "c2" }), ["src/main/patcher.ts"]).refused).toEqual(["src/main/patcher.ts"]);
    });
});

describe("refusalOf names the first refused gate the way the fix agent and the owner page read it", () => {
    const ch = (o: Record<string, unknown> = {}) => ({ ok: true, failed: [], code: { ok: true, refused: [] }, parse: { ok: true, unparsable: [] }, ...o });
    it("scope, then built, then each channel's patch check, code and parse", () => {
        expect(refusalOf({ scope: { ok: false, problems: ["the set of plugins changed"] }, built: { ok: false, problems: ["x"] }, channels: {} }).gate).toBe("Restores existing features only");
        expect(refusalOf({ scope: { ok: true, problems: [] }, built: { ok: false, problems: ["x"] }, channels: {} }).gate).toBe("Built mod differs only in patch files");
        expect(refusalOf({ channels: { stable: ch(), canary: ch({ ok: false, failed: [{ plugin: "S", find: "f", why: "find matches no module" }] }) } })).toMatchObject({ gate: "canary patch check", channel: "canary" });
        const r = refusalOf({ channels: { ptb: ch({ code: { ok: false, refused: [{ id: "2", patches: ["S#1"], base: "B(2)", head: "C(2)" }] } }) } });
        expect(r).toMatchObject({ gate: "ptb code unchanged outside the fixed patches", channel: "ptb" });
        expect(r.detail).toContain("--- release:\nB(2)");
    });
});

describe("parses and patchOutput", () => {
    it("method-shaped runtime modules parse; broken code does not", () => {
        expect(parses("123(e,t,n){return 1}")).toBe(true);
        expect(parses("(e,t)=>{t.x=1}")).toBe(true);
        expect(parses("function(){x(")).toBe(false);
    });
    it("patchOutput applies replacements in order and marks function replaces", () => {
        const out = patchOutput({ find: "x", replacement: [{ match: /a/, replace: "b" }, { match: /b/, replace: (m: string) => m }] }, mods({ 1: "x a", 2: "y a" }));
        expect([...out]).toEqual([["1", "x b/*checkPatches*/"]]);
    });
});

/**
 * THE COMPAT GATE (owner, 2026-12-18: every path through the same behavioural
 * gate). A compat candidate is the live release on a newer Vencord: Vencord's
 * own patches change with it, Subline's must not, and every patched module
 * must still parse. Worst cases first.
 */
describe("the compat gate: Subline's patches unchanged and hitting the same code, every patched module parsing", () => {
    const sub = (patches: any[]) => ({ name: "Subline", subline: true, patches });
    const ven = (patches: any[]) => ({ name: "BadgeAPI", patches });
    const modules = mods({ 1: "function(){chat(1)}", 2: "function(){badge(2)}", 3: "function(){chat(3)}" });
    const chat = patch("chat(1)", /chat\((\d)\)/, "C($1)");
    const badgeOld = patch("badge(2)", /badge\((\d)\)/, "B($1)");
    const release = shipped([ven([badgeOld]), sub([chat])]);

    it("C1 the honest candidate: Vencord's patch changed, Subline's the same: passes", () => {
        const cand = shipped([ven([patch("badge(2)", /badge\((\d)\)/, "B2($1)")]), sub([chat])]);
        expect(judgeSubline(release, cand).ok).toBe(true);
        expect(judgeCompatChannel({ base: release, head: cand, modules, channel: "stable" })).toMatchObject({ subline: { ok: true }, parse: { ok: true }, problems: [] });
    });

    it("C2 Subline's patch edited, added, dropped or switched off in the candidate: refused", () => {
        expect(judgeSubline(release, shipped([ven([badgeOld]), sub([patch("chat(1)", /chat\((\d)\)/, "X($1)")])])).ok).toBe(false);
        expect(judgeSubline(release, shipped([ven([badgeOld]), sub([chat, chat])])).ok).toBe(false);
        expect(judgeSubline(release, shipped([ven([badgeOld]), sub([])])).ok).toBe(false);
        expect(judgeSubline(release, shipped([ven([badgeOld]), sub([chat])], ["BadgeAPI"])).ok).toBe(false);
        expect(judgeSubline(release, shipped([ven([badgeOld])])).ok).toBe(false);
    });

    it("C3 Subline's built source differs from the release (the stamp aside): refused", () => {
        const a = new Map([["index.tsx", "x"], ["engines/relay.ts", "y"]]);
        expect(judgeSubline(release, release, a, new Map(a)).ok).toBe(true);
        expect(judgeSubline(release, release, a, new Map([...a, ["engines/relay.ts", "y2"]])).problems[0]).toContain("engines/relay.ts");
        expect(judgeSubline(release, release, a, new Map([["index.tsx", "x"]])).ok).toBe(false);
    });

    it("C4 a new Vencord patch running first moves Subline's find to another module: refused (same patch, different code hit)", () => {
        // The candidate's Vencord rewrites module 1 so Subline's find no longer hits it there.
        const cand = shipped([ven([badgeOld, patch("chat(1)", /chat\(1\)/, "gone()")]), sub([chat])]);
        const r = judgeCompatChannel({ base: release, head: cand, modules, channel: "canary 1" });
        expect(r.subline.ok).toBe(false);
        expect(r.problems[0]).toContain("Subline's patch Subline#0");
    });

    it("C5 a Vencord patch that leaves a module unparsable: refused; a module Discord itself shipped unparsable is not the candidate's", () => {
        const cand = shipped([ven([patch("badge(2)", /badge\((\d)\)/, "B($1")]), sub([chat])]);
        const r = judgeCompatChannel({ base: release, head: cand, modules, channel: "ptb" });
        expect(r.parse).toEqual({ ok: false, unparsable: ["2"] });
        const own = mods({ 1: "function(){chat(1)}", 2: "function(){badge(2) ((" });
        expect(judgeCompatChannel({ base: release, head: cand, modules: own, channel: "ptb" }).parse.ok).toBe(true);
    });

    it("C6 a Subline patch already broken in the release on this channel is not compared (the candidate exists to fix such breaks)", () => {
        const brokenChat = patch("chatGone(", /chat\((\d)\)/, "C($1)");
        const rel = shipped([ven([badgeOld]), sub([brokenChat])]);
        expect(judgeCompatChannel({ base: rel, head: rel, modules, channel: "stable" }).subline.ok).toBe(true);
    });
});
