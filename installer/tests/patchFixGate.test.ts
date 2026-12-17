/**
 * scripts/patchFixGate.mjs: the gates a machine-made patch fix must pass
 * before the owner gets a Publish mail. Worst cases first: a fix that slips
 * code in beside a find, changes what Subline inserts, or changes Stable.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

/** The shape vencordRewrites.mjs really has: each anchor in a named constant above the list. */
const NAMED = `
import x from "y";
export const KEEP_ANCHOR = "used by code";
/** Upstream's text. */
export const N_FROM = [
    "a",
    ""
].join("\\n");
export const N_TO = \`b
\`;
export const P_FROM = \`find: "old",\`;
export const P_TO = \`find: "new",\`;
export const UPSTREAM_PATCH_FIXES = [
    { file: "src/api/Notices.tsx", what: "Notices", from: N_FROM, to: N_TO },
    { file: "src/plugins/_api/badges/index.tsx", what: "Badges", from: P_FROM, to: P_TO }
];
export function fixUpstreamPatches(file, source) { return source.replace(KEEP_ANCHOR, ""); }
`;
const withNew = (consts: string, entry: string, text = NAMED) =>
    text.replace("export const UPSTREAM_PATCH_FIXES = [\n", `${consts}\nexport const UPSTREAM_PATCH_FIXES = [\n    ${entry},\n`);
const NEW_ENTRY = `{ file: "src/plugins/_api/chatButtons.ts", what: "Chat", from: C_FROM, to: C_TO }`;
const NEW_CONSTS = "export const C_FROM = `find: '\"sticker\")',\n`;\nexport const C_TO = [\"            find: '\\\"appLauncher\\\")',\", \"\"].join(\"\\n\");";

describe("judgeRewrites: plain-text constants only the list uses", () => {
    it("passes the list unchanged (no changes) and resolves every entry", () => {
        const r = judgeRewrites(ts, NAMED, NAMED);
        expect(r.ok).toBe(true);
        expect(r.changes).toEqual([]);
        expect(r.files).toEqual(["src/api/Notices.tsx", "src/plugins/_api/badges/index.tsx"]);
    });
    it("passes a new entry with new constants (template and [...].join(\"\\n\")), reporting their texts", () => {
        const r = judgeRewrites(ts, NAMED, withNew(NEW_CONSTS, NEW_ENTRY));
        expect(r.problem).toBe(null);
        expect(r.ok).toBe(true);
        expect(r.changes).toHaveLength(1);
        expect(r.changes[0]).toMatchObject({ what: "Chat", target: "src/plugins/_api/chatButtons.ts", old: "find: '\"sticker\")',\n", new: "            find: '\"appLauncher\")',\n" });
    });
    it("passes a changed constant that only a plugin entry uses", () => {
        const r = judgeRewrites(ts, NAMED, NAMED.replace('export const P_TO = `find: "new",`;', 'export const P_TO = `// Canary 1 moved it\nfind: "newer",`;'));
        expect(r.ok).toBe(true);
        expect(r.changes).toEqual([expect.objectContaining({ what: "Badges", new: '// Canary 1 moved it\nfind: "newer",' })]);
    });
    it("passes a plain-text entry beside named ones, and an entry naming a constant the code also uses (unchanged)", () => {
        expect(judgeRewrites(ts, NAMED, withNew("", `{ file: "src/plugins/a/b.ts", what: "A", from: "p", to: \`q\` }`)).ok).toBe(true);
        expect(judgeRewrites(ts, NAMED, withNew("", `{ file: "src/plugins/a/b.ts", what: "A", from: KEEP_ANCHOR, to: "q" }`)).ok).toBe(true);
    });
    it("refuses a changed constant that code outside the list also uses", () => {
        const base = NAMED.replace('return source.replace(KEEP_ANCHOR, "");', 'return source.replace(KEEP_ANCHOR, P_TO);');
        const r = judgeRewrites(ts, base, base.replace('export const P_TO = `find: "new",`;', 'export const P_TO = `find: "newer",`;'));
        expect(r.ok).toBe(false);
        expect(r.problem).toMatch(/changes more than UPSTREAM_PATCH_FIXES/);
        // Shadowed or not: a use of the name anywhere outside the list counts.
        const shadow = NAMED.replace("export function fixUpstreamPatches(file, source) {", "export function fixUpstreamPatches(file, source, P_TO) {");
        expect(judgeRewrites(ts, shadow, shadow.replace('export const P_TO = `find: "new",`;', 'export const P_TO = `find: "newer",`;')).ok).toBe(false);
        expect(judgeRewrites(ts, NAMED, NAMED.replace('export const KEEP_ANCHOR = "used by code";', 'export const KEEP_ANCHOR = "other";')).ok).toBe(false);
    });
    it("refuses a changed constant of an entry outside Vencord's plugins (src/api/Notices.tsx), and dropping that entry", () => {
        const r = judgeRewrites(ts, NAMED, NAMED.replace("export const N_TO = `b\n`;", "export const N_TO = `c\n`;"));
        expect(r.ok).toBe(false);
        expect(r.problem).toMatch(/src\/api\/Notices.tsx is not a Vencord plugin file/);
        const dropped = NAMED.replace('    { file: "src/api/Notices.tsx", what: "Notices", from: N_FROM, to: N_TO },\n', "").replace(/export const N_FROM[\s\S]*?export const N_TO = `b\n`;\n/, "");
        expect(judgeRewrites(ts, NAMED, dropped).problem).toMatch(/src\/api\/Notices.tsx is not a Vencord plugin file/);
    });
    it("refuses a constant whose value is not plain text", () => {
        for (const init of [
            "`find: ${process.env.X}`", "String(1)", "\"a\" + \"b\"", "[\"a\", \"b\"].join(\",\")", "[\"a\", X].join(\"\\n\")",
            "[\"a\"].join(\"\\n\").trim()", "require(\"fs\").readFileSync(\"x\", \"utf8\")", "KEEP_ANCHOR"
        ]) {
            const r = judgeRewrites(ts, NAMED, withNew(`export const C_FROM = ${init};\nexport const C_TO = "t";`, NEW_ENTRY));
            expect(r.ok, init).toBe(false);
        }
        expect(judgeRewrites(ts, NAMED, withNew("export let C_FROM = `a`;\nexport const C_TO = `t`;", NEW_ENTRY)).ok).toBe(false);
        expect(judgeRewrites(ts, NAMED, withNew("export const C_FROM = `a`, C_TO = `t`;", NEW_ENTRY)).ok).toBe(false);
    });
    it("refuses other code changed beside a good new entry", () => {
        const head = withNew(NEW_CONSTS, NEW_ENTRY).replace('return source.replace(KEEP_ANCHOR, "");', 'return source.replace(KEEP_ANCHOR, "x");');
        expect(judgeRewrites(ts, NAMED, head).problem).toMatch(/changes more than UPSTREAM_PATCH_FIXES/);
        expect(judgeRewrites(ts, NAMED, withNew(NEW_CONSTS + "\nexport const EXTRA = `unused`;", NEW_ENTRY)).ok).toBe(false);
        expect(judgeRewrites(ts, NAMED, withNew(NEW_CONSTS + "\nglobalThis.x = 1;", NEW_ENTRY)).ok).toBe(false);
    });
    it("refuses a constant declared below the list, an unknown name, and a name declared twice", () => {
        const below = withNew("", NEW_ENTRY).replace("export function fixUpstreamPatches", `${NEW_CONSTS}\nexport function fixUpstreamPatches`);
        expect(judgeRewrites(ts, NAMED, below).ok).toBe(false);
        expect(judgeRewrites(ts, NAMED, withNew("", NEW_ENTRY)).ok).toBe(false);
        expect(judgeRewrites(ts, NAMED, withNew(NEW_CONSTS + "\nexport const P_TO = `again`;", NEW_ENTRY)).problem).toMatch(/declared twice/);
        expect(judgeRewrites(ts, NAMED, withNew(NEW_CONSTS.replace("C_FROM", "x"), NEW_ENTRY.replace("C_FROM", "x"))).problem).toMatch(/declared twice/);
    });

    it("the real file: the Canary 697926 fix the machine wrote (refused before) passes, and nothing else does", () => {
        const real = readFileSync(join(import.meta.dirname, "..", "scripts", "vencordRewrites.mjs"), "utf8");
        const consts = [
            "export const BADGES_CLOSED_FIND_ANCHOR = `            find: \"badge_directory_closed\",",
            "            replacement: {",
            "                match: /(\\\\i\\\\.\\\\i\\\\.getBadges\\\\((\\\\i)\\\\))(?=:\\\\[\\\\],\\\\[\\\\2\\\\]\\\\))/,",
            "`;",
            "export const BADGES_CLOSED_FIND_FIXED = `            find: \"customize_your_badges_pressed\",",
            "            replacement: {",
            "                match: /(\\\\i\\\\.\\\\i\\\\.getBadges\\\\((\\\\i)\\\\))(?=:\\\\[\\\\],\\\\[\\\\2\\\\]\\\\),\\\\{earnable)/,",
            "`;"
        ].join("\n");
        const entry = `{\n        file: "src/plugins/_api/badges/index.tsx",\n        what: "BadgeAPI badge directory find (Canary 697926)",\n        from: BADGES_CLOSED_FIND_ANCHOR,\n        to: BADGES_CLOSED_FIND_FIXED\n    }`;
        const head = withNew(consts, entry, real);
        expect(head).not.toBe(real);
        const r = judgeRewrites(ts, real, head);
        expect(r.problem).toBe(null);
        expect(r.changes).toHaveLength(1);
        expect(r.changes[0]!.old).toContain('find: "badge_directory_closed",');
        expect(r.changes[0]!.new).toContain("getBadges\\((\\i)\\))(?=:\\[\\],\\[\\2\\]\\),\\{earnable)/,");
        expect(judgeRewrites(ts, real, head.replace("export function rewriteExactlyOnce(source, from, to, { file, what }) {", "export function rewriteExactlyOnce(source, from, to, { file, what }) { globalThis.x = 1;")).ok).toBe(false);
        expect(judgeRewrites(ts, real, real.replace('export const CHAT_BUTTONS_FIND_FIXED = `            find: \'"appLauncher")\',\\n`;', 'export const CHAT_BUTTONS_FIND_FIXED = `            find: \'"appLauncherX")\',\\n`;')).ok).toBe(true);
        expect(judgeRewrites(ts, real, real.replace('"    return FluxDispatcher.dispatch({ ...notice, type: \\"NOTICE_DISMISS\\" });",', '"    return 1;",')).ok).toBe(false);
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
