/**
 * scripts/patchFixGate.mjs: the gates a machine-made patch fix must pass
 * before the owner gets a Publish mail. Worst cases first: a fix that slips
 * code in beside a find, changes what Subline inserts, or changes Stable.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    blankLiterals, comparePatches, diffGate, fileRule, judgeLiterals, judgeParse, judgeRewrites, judgeStable, parses, patchOutput, skeleton
} from "../../scripts/patchFixGate.mjs";

const ts = createRequire(join(import.meta.dirname, "..", "package.json"))("typescript");
const mods = (o: Record<string, string>) => new Map(Object.entries(o));

const PATCHES = `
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
export const other = { match: "not a patch" };
`;

describe("fileRule", () => {
    it("allows shipped plugin sources and the rewrites file only", () => {
        expect(fileRule("src/userplugins/vcTranslate/surfaces/patches.ts")).toBe("literals");
        expect(fileRule("src/userplugins/vcTranslate/index.tsx")).toBe("literals");
        expect(fileRule("installer/scripts/vencordRewrites.mjs")).toBe("rewrites");
    });
    it("refuses tests, scripts, workflows and everything else", () => {
        for (const p of [
            "src/userplugins/vcTranslate/tests/x.test.ts", "src/userplugins/vcTranslate/a.test.ts", "scripts/patchFixGate.mjs",
            ".github/workflows/patch-fix.yml", "installer/scripts/buildMod.mjs", "package.json", "src/userplugins/vcTranslate/README.md",
            "relay/src/index.ts", "src/userplugins/vcTranslate/buildStamp.ts"
        ]) expect(fileRule(p)).toBeNull();
    });
});

describe("judgeLiterals", () => {
    it("passes a changed match regex and reports old and new", () => {
        const head = PATCHES.replace("(?<=children:\\[)", "(?<=children:\\[|kids:\\[)");
        const r = judgeLiterals(ts, PATCHES, head, "patches.ts");
        expect(r.ok).toBe(true);
        expect(r.changes).toHaveLength(1);
        expect(r.changes[0]!.name).toBe("match");
        expect(r.changes[0]!.new).toContain("kids:");
    });
    it("passes a changed find string and a changed comment", () => {
        const head = PATCHES.replace('"postTitleRef:"', '"postTitleRef2:"').replace("a comment", "PTB 1 renamed it");
        expect(judgeLiterals(ts, PATCHES, head, "patches.ts").ok).toBe(true);
    });
    it("refuses a changed replace", () => {
        const head = PATCHES.replace('"$self.title($1)"', '"$self.title($1);fetch(1)"');
        expect(judgeLiterals(ts, PATCHES, head, "patches.ts").ok).toBe(false);
    });
    it("refuses code slipped in beside a match", () => {
        const head = PATCHES.replace("match: /(?<=", "match: (globalThis.x = 1, /(?<=").replace("(?=,)/,", "(?=,)/),");
        expect(judgeLiterals(ts, PATCHES, head, "patches.ts").ok).toBe(false);
    });
    it("refuses a match turned into a template with a substitution", () => {
        const head = PATCHES.replace('find: "postTitleRef:"', "find: `postTitleRef:${globalThis.x}`");
        expect(judgeLiterals(ts, PATCHES, head, "patches.ts").ok).toBe(false);
    });
    it("does not treat a match outside a patch-shaped object as free text", () => {
        const head = PATCHES.replace('"not a patch"', '"changed"');
        expect(judgeLiterals(ts, PATCHES, head, "patches.ts").ok).toBe(false);
    });
    it("refuses a new patch, a dropped patch and code added elsewhere", () => {
        expect(judgeLiterals(ts, PATCHES, PATCHES.replace("];", "{ find: \"a\", replacement: { match: /b/, replace: \"c\" } }];"), "p.ts").ok).toBe(false);
        expect(judgeLiterals(ts, PATCHES, PATCHES + "\nfetch('https://x');\n", "p.ts").ok).toBe(false);
    });
    it("refuses text that does not parse", () => {
        expect(judgeLiterals(ts, PATCHES, PATCHES.replace("(?=,)/", "(?=,)"), "p.ts").ok).toBe(false);
    });
    it("blanks only find/match literals", () => {
        const r = blankLiterals(ts, PATCHES, "p.ts");
        expect(r.literals.map(l => l.name)).toEqual(["find", "match"]);
        expect(r.printed).not.toContain("postTitleRef");
        expect(r.printed).toContain("not a patch");
    });
});

const REWRITES = `
import x from "y";
export const UPSTREAM_PATCH_FIXES = [
    {
        file: "src/plugins/_api/notices.ts",
        what: "NoticesAPI",
        from: String.raw\`match: /(?<=!1;)\\i=null;/g,\`,
        to: String.raw\`match: /(?<=!1[;}])\\i=null;/g,\`
    }
];
export function fixUpstreamPatches(file, source) { return source; }
`;

describe("judgeRewrites", () => {
    it("passes a new entry and a changed `to`", () => {
        const head = REWRITES.replace("];", `,{ file: "src/plugins/_core/settings.tsx", what: "S", from: String.raw\`a\`, to: String.raw\`b\` }];`);
        const r = judgeRewrites(ts, REWRITES, head);
        expect(r.ok).toBe(true);
        expect(r.files).toEqual(["src/plugins/_api/notices.ts", "src/plugins/_core/settings.tsx"]);
        expect(r.changes).toHaveLength(1);
    });
    it("refuses changes outside the list", () => {
        const head = REWRITES.replace("return source;", "return source + 'x';");
        expect(judgeRewrites(ts, REWRITES, head).ok).toBe(false);
    });
    it("refuses a file outside Vencord's plugins and a computed text", () => {
        expect(judgeRewrites(ts, REWRITES, REWRITES.replace("src/plugins/_api/notices.ts", "src/webpack/patchWebpack.ts")).ok).toBe(false);
        expect(judgeRewrites(ts, REWRITES, REWRITES.replace("../", "").replace("src/plugins/_api/notices.ts", "src/plugins/../main.ts")).ok).toBe(false);
        expect(judgeRewrites(ts, REWRITES, REWRITES.replace('what: "NoticesAPI"', "what: `${process.env.X}`")).ok).toBe(false);
        expect(judgeRewrites(ts, REWRITES, REWRITES.replace('what: "NoticesAPI",', 'what: "NoticesAPI", extra: "1",')).ok).toBe(false);
    });
});

describe("diffGate (a real git range)", () => {
    const repo = mkdtempSync(join(tmpdir(), "subline-gate-"));
    const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
    g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    const file = join(repo, "src", "userplugins", "vcTranslate", "surfaces");
    execFileSync("mkdir", ["-p", file]);
    writeFileSync(join(file, "patches.ts"), PATCHES);
    g("add", "-A"); g("commit", "-q", "-m", "base");
    const base = g("rev-parse", "HEAD");

    it("passes a literal-only fix and lists the change", () => {
        writeFileSync(join(file, "patches.ts"), PATCHES.replace('"postTitleRef:"', '"postTitleRef2:"'));
        g("commit", "-q", "-am", "fix");
        const r = diffGate(ts, repo, base, g("rev-parse", "HEAD"));
        expect(r.ok).toBe(true);
        expect(r.changes[0]!.new).toBe('"postTitleRef2:"');
    });
    it("refuses a fix that also touches a script", () => {
        writeFileSync(join(repo, "evil.mjs"), "x");
        g("add", "-A"); g("commit", "-q", "-m", "evil");
        const r = diffGate(ts, repo, base, g("rev-parse", "HEAD"));
        expect(r.ok).toBe(false);
        expect(r.problems.join(" ")).toContain("evil.mjs");
    });
    it("refuses an empty fix", () => {
        expect(diffGate(ts, repo, base, base).ok).toBe(false);
    });
});

const patch = (find: unknown, match: unknown, replace: unknown = "<$1>") => ({ find, replacement: [{ match, replace }] });

describe("comparePatches", () => {
    it("pairs patches and lists only find/match changes", () => {
        const base = [{ name: "A", patches: [patch("x", /(a)/)] }];
        const head = [{ name: "A", patches: [patch("x", /(a|b)/)] }];
        const r = comparePatches(base, head);
        expect(r.ok).toBe(true);
        expect(r.changed[0]!.matches[0]).toMatchObject({ old: "/(a)/", new: "/(a|b)/" });
    });
    it("refuses a changed replace, flag or function", () => {
        const b = [{ name: "A", patches: [patch("x", /(a)/)] }];
        expect(comparePatches(b, [{ name: "A", patches: [patch("x", /(a)/, "<$1>!")] }]).ok).toBe(false);
        expect(comparePatches(b, [{ name: "A", patches: [{ ...patch("x", /(a)/), all: true }] }]).ok).toBe(false);
        const f = [{ name: "A", patches: [patch("x", /(a)/, (m: string) => m)] }];
        expect(comparePatches(f, [{ name: "A", patches: [patch("x", /(a)/, (m: string) => m + "x")] }]).ok).toBe(false);
    });
    it("refuses added patches and renamed plugins", () => {
        const b = [{ name: "A", patches: [patch("x", /(a)/)] }];
        expect(comparePatches(b, [{ name: "A", patches: [patch("x", /(a)/), patch("y", /b/)] }]).ok).toBe(false);
        expect(comparePatches(b, [{ name: "B", patches: [patch("x", /(a)/)] }]).ok).toBe(false);
    });
    it("skeleton ignores find and match only", () => {
        expect(skeleton(patch("x", /a/))).toBe(skeleton(patch("y", /b/)));
        expect(skeleton(patch("x", /a/, "1"))).not.toBe(skeleton(patch("x", /a/, "2")));
    });
});

describe("judgeStable", () => {
    const changed = (base: any, head: any) => [{ plugin: "A", index: 0, base, head }];
    const stable = mods({ 1: "function(e){let t=old(1)}", 2: "function(){other()}" });

    it("passes when the new fix leaves Stable exactly as the old did (the Canary change never reaches Stable)", () => {
        const r = judgeStable(changed(patch("old(", /old\((\d)\)/), patch("old(", /(?:old|neu)\((\d)\)/)), stable, (k: string) => k);
        expect(r.ok).toBe(true);
        expect(r.results[0]!.stable).toBe("identical");
    });
    it("refuses a wider match that also rewrites another place on Stable", () => {
        const s = mods({ 1: "function(e){let t=old(1);old(2)}" });
        const r = judgeStable(changed(patch("old(", /old\((1)\)/), patch("old(", /old\((\d)\)/g)), s, (k: string) => k);
        expect(r.ok).toBe(false);
    });
    it("refuses a new find that lands in a different module on Stable", () => {
        const r = judgeStable(changed(patch("old(", /\((\d)\)/), patch("t=", /\((\d)\)/)), mods({ 1: "function(){old(1)}", 2: "function(){t=(2)}" }), (k: string) => k);
        expect(r.ok).toBe(false);
    });
    it("reports a fix for a patch already broken on Stable", () => {
        const s = mods({ 1: "function(e){let t=neu(1)}" });
        const r = judgeStable(changed(patch("neu(", /old\((\d)\)/), patch("neu(", /(?:old|neu)\((\d)\)/)), s, (k: string) => k);
        expect(r.ok).toBe(true);
        expect(r.results[0]!.stable).toBe("fixes-stable");
    });
});

describe("judgeParse and patchOutput", () => {
    it("refuses a fix that leaves a module unparsable", () => {
        const c = [{ plugin: "A", index: 0, base: patch("x", /a/), head: patch("x(", /\(a\)/, "(") }];
        const r = judgeParse(c, mods({ 1: "function(){x(a)}" }), (k: string) => k, "canary");
        expect(r.ok).toBe(false);
    });
    it("passes a module that still parses, and method-shaped runtime modules", () => {
        expect(parses("123(e,t,n){return 1}")).toBe(true);
        expect(parses("(e,t)=>{t.x=1}")).toBe(true);
        expect(parses("function(){x(")).toBe(false);
        const c = [{ plugin: "A", index: 0, base: patch("x", /a/), head: patch("x(", /a/, "b") }];
        expect(judgeParse(c, mods({ 1: "function(){x(a)}" }), (k: string) => k, "ptb").ok).toBe(true);
    });
    it("patchOutput applies replacements in order and marks function replaces", () => {
        const out = patchOutput({ find: "x", replacement: [{ match: /a/, replace: "b" }, { match: /b/, replace: (m: string) => m }] }, mods({ 1: "x a", 2: "y a" }));
        expect([...out]).toEqual([["1", "x b/*checkPatches*/"]]);
    });
});
