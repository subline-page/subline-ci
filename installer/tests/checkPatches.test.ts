/**
 * scripts/checkPatches.mjs: the release guard that checks every shipped
 * webpack patch against Discord's public bundle. These tests run its matcher
 * on small synthetic modules, so they need no network and no Vencord build.
 */

import { createRequire } from "node:module";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    activePlugins, buildFromHtml, canonicalize, checkOneOf, checkPatch, checkPlugins, download, DOWNLOAD_TIMEOUT_MS, GONE_SPOTS, goneSpotCovered, lazyChunkFiles, modulesFromChunk, modulesFromRuntime
} from "../../scripts/checkPatches.mjs";
import { SURFACE_PATCHES } from "../../src/userplugins/vcTranslate/surfaces/patches";

const ts = createRequire(join(import.meta.dirname, "..", "package.json"))("typescript");

const hashKey = (k: string) => `H${k.length}`;
const mods = (o: Record<string, string>) => new Map(Object.entries(o));

describe("canonicalize, as Vencord does", () => {
    it("turns \\i into an identifier pattern and keeps an escaped \\\\i literal", () => {
        const re = canonicalize(/^(\i)\.foo\(\i\)$/, hashKey) as RegExp;
        expect(re.test("aB$1.foo(x)")).toBe(true);
        expect(re.test("1a.foo(x)")).toBe(false);
        expect((canonicalize(/a\\i/, hashKey) as RegExp).source).toBe("a\\i");
    });

    it("hashes #{intl::KEY} in strings and regexes, and keeps ::raw keys", () => {
        expect(canonicalize("#{intl::HELLO}),children", hashKey)).toBe(".H5),children");
        expect(canonicalize("#{intl::abc::raw}", hashKey)).toBe(".abc");
        expect(canonicalize("#{intl::1x::raw}", hashKey)).toBe("[\"1x\"]");
        expect((canonicalize(/#{intl::HELLO}/, hashKey) as RegExp).test("a.H5")).toBe(true);
    });

    it("keeps the regex flags", () => {
        expect((canonicalize(/x/gs, hashKey) as RegExp).flags).toBe("gs");
    });
});

describe("checkPatch", () => {
    const modules = mods({
        1: "function(e,t,n){let a=renderButton(x),b=togglePopout:y}",
        2: "function(e,t,n){navId:\"a\",items:[1]}",
        3: "function(e,t,n){navId:\"b\",navId:\"c\"}",
        4: "function(e,t,n){foo();foo();}"
    });

    it("passes a find that hits exactly one module and a match that occurs once", () => {
        const rows = checkPatch({ plugin: "P", find: "togglePopout:", replacement: { match: /renderButton\((\i)\)/, replace: "X($1)" } }, modules);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ ok: true, modules: 1, count: 1 });
    });

    it("fails a find that hits no module", () => {
        const [row] = checkPatch({ plugin: "P", find: "notThere", replacement: { match: /x/, replace: "y" } }, modules);
        expect(row).toMatchObject({ ok: false, modules: 0 });
        expect(row!.why).toMatch(/no module/);
    });

    it("fails a find that hits two modules (Vencord would patch whichever loads first)", () => {
        const [row] = checkPatch({ plugin: "P", find: "navId:", replacement: { match: /items/, replace: "y" } }, modules);
        expect(row).toMatchObject({ ok: false, modules: 2 });
        expect(row!.why).toMatch(/2 modules/);
    });

    it("allows many modules for an `all` patch and counts the matches in each", () => {
        const [row] = checkPatch({ plugin: "P", find: "navId:", all: true, replacement: { match: /navId:/g, replace: "N:" } }, modules);
        expect(row).toMatchObject({ ok: true, modules: 2, count: 3 });
    });

    it("fails a non-global match that has no effect, or occurs twice", () => {
        const none = checkPatch({ plugin: "P", find: "togglePopout:", replacement: { match: /missing/, replace: "y" } }, modules);
        expect(none[0]).toMatchObject({ ok: false, count: 0 });
        const twice = checkPatch({ plugin: "P", find: "foo();foo()", replacement: { match: /foo\(\)/, replace: "bar()" } }, modules);
        expect(twice[0]).toMatchObject({ ok: false, count: 2 });
        expect(twice[0]!.why).toMatch(/2 times/);
    });

    it("passes a global match found at least once, and honours an explicit expect count", () => {
        expect(checkPatch({ plugin: "P", find: "foo();foo()", replacement: { match: /foo\(\)/g, replace: "bar()" } }, modules)[0]!.ok).toBe(true);
        expect(checkPatch({ plugin: "P", find: "foo();foo()", replacement: { match: /foo\(\)/g, replace: "b()", expect: 2 } }, modules)[0]!.ok).toBe(true);
        expect(checkPatch({ plugin: "P", find: "foo();foo()", replacement: { match: /foo\(\)/g, replace: "b()", expect: 3 } }, modules)[0]!.ok).toBe(false);
    });

    it("lets a noWarn replacement have no effect", () => {
        expect(checkPatch({ plugin: "P", find: "togglePopout:", noWarn: true, replacement: { match: /missing/, replace: "y" } }, modules)[0]!.ok).toBe(true);
    });

    it("runs replacements in order on the patched code, as Vencord does", () => {
        const rows = checkPatch({
            plugin: "P", find: "togglePopout:",
            replacement: [
                { match: /renderButton/, replace: "wrapped" },
                { match: /wrapped\(x\)/, replace: "done" }
            ]
        }, modules);
        expect(rows.map(r => r.ok)).toEqual([true, true]);
    });

    it("never calls a replace function (plugins are loaded with stubbed imports)", () => {
        let called = false;
        const rows = checkPatch({ plugin: "P", find: "togglePopout:", replacement: { match: /renderButton/, replace: () => { called = true; return "z"; } } }, modules);
        expect(rows[0]!.ok).toBe(true);
        expect(called).toBe(false);
    });

    it("canonicalises the find too (intl keys)", () => {
        const m = mods({ 9: "function(){x.H5),children:[]}" });
        expect(checkPatch({ plugin: "P", find: "#{intl::HELLO}),children", replacement: { match: /children/, replace: "c" } }, m, { hashKey })[0]!.ok).toBe(true);
    });
});

describe("reading the bundle", () => {
    it("lists every lazily loaded chunk the webpack runtime can load", () => {
        const runtime = "x;T.u=e=>\"11\"===e?\"\"+e+\".aaaaaaaaaaaaaaaa.js\":\"\"+({22:\"bbbbbbbbbbbbbbbb\",33:\"cccccccccccccccc\"})[e]+\".js\",T.g=1;";
        expect(lazyChunkFiles(runtime).sort()).toEqual(["11.aaaaaaaaaaaaaaaa.js", "bbbbbbbbbbbbbbbb.js", "cccccccccccccccc.js"]);
    });

    it("reads the chunk list whatever the runtime is named (Canary 660264 renamed T to m)", () => {
        const runtime = "x;m.u=e=>\"11\"===e?\"\"+e+\".aaaaaaaaaaaaaaaa.js\":\"\"+({22:\"bbbbbbbbbbbbbbbb\"})[e]+\".js\",m.g=(()=>{if(\"object\"==typeof globalThis)return globalThis})();";
        expect(lazyChunkFiles(runtime).sort()).toEqual(["11.aaaaaaaaaaaaaaaa.js", "bbbbbbbbbbbbbbbb.js"]);
    });

    it("takes a chunk's modules as String(factory), exactly what Vencord tests", () => {
        const src = "(this.webpackChunkdiscord_app=this.webpackChunkdiscord_app||[]).push([[5],{101(e,t,n){n.d(t,{a:()=>1})},102:function(e){e.exports=2}}]);";
        const m = modulesFromChunk(src);
        expect([...m.keys()]).toEqual(["101", "102"]);
        expect(m.get("101")).toBe("101(e,t,n){n.d(t,{a:()=>1})}");
        expect(m.get("102")).toBe("function(e){e.exports=2}");
    });

    it("cuts the runtime's inline module table out with the parser", () => {
        const src = "(()=>{var f={1(e){a()},2(e,t){b()},3:function(e){c()}},g={x:1};start()})();";
        const m = modulesFromRuntime(src, ts);
        expect([...m.keys()]).toEqual(["1", "2", "3"]);
        expect(m.get("2")).toBe("2(e,t){b()}");
    });
});

describe("which plugins run", () => {
    it("mirrors PluginManager: required, enabledByDefault, Subline, and the APIs they need", () => {
        const active = activePlugins([
            { name: "Req", required: true },
            { name: "Off" },
            { name: "MessagePopoverAPI" },
            { name: "ChatInputButtonAPI" },
            { name: "Dep" },
            { name: "Sub", subline: true, messagePopoverButton: {}, chatBarButton: {}, dependencies: ["Dep"] }
        ]);
        expect([...active].sort()).toEqual(["ChatInputButtonAPI", "Dep", "MessagePopoverAPI", "Req", "Sub"]);
    });
});

describe("the release runs it", () => {
    it("checks every patch right after build:mod, skippable only with --skip-patch-check", async () => {
        const { readFileSync } = await import("node:fs");
        const src = readFileSync(join(import.meta.dirname, "..", "scripts", "release.mjs"), "utf8");
        const build = src.indexOf("sh(\"pnpm\", [\"build:mod\"])");
        const check = src.indexOf("\"checkPatches.mjs\"");
        expect(build).toBeGreaterThan(0);
        expect(check).toBeGreaterThan(build);
        expect(src).toContain("skipPatchCheck: has(\"--skip-patch-check\")");
        expect(src.slice(check - 700, check)).toContain("if (options.skipPatchCheck)");
    });

    it("is a pnpm script at the root and in the installer", async () => {
        const { readFileSync } = await import("node:fs");
        const root = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"));
        const inst = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
        expect(root.scripts["check:patches"]).toBe("node scripts/checkPatches.mjs");
        expect(inst.scripts["check:patches"]).toBe("node ../scripts/checkPatches.mjs");
    });
});

describe("the Canary rule: alternative patches for one spot (oneOf)", () => {
    // Stable has the old shape (module 1), Canary the new one (module 2 on its own).
    const stable = mods({ 1: "function(){profile:old(a),x}", 9: "function(){other}" });
    const both = mods({ 1: "function(){profile:old(a),x}", 2: "function(){profile2:new(a),x}" });
    const neither = mods({ 9: "function(){other}" });
    const oldShape = { plugin: "VcTranslate", oneOf: "profile-line", features: ["name-profile"], find: "profile:", replacement: [{ match: /old\((\i)\)/, replace: "$self.a($1)", noWarn: true }] };
    const newShape = { plugin: "VcTranslate", oneOf: "profile-line", features: ["name-profile"], find: "profile2:", replacement: [{ match: /new\((\i)\)/, replace: "$self.a($1)", noWarn: true }] };

    it("passes when exactly one alternative applies", () => {
        const row = checkOneOf([oldShape, newShape], stable);
        expect(row).toMatchObject({ plugin: "VcTranslate", oneOf: "profile-line", ok: true, why: "", find: "profile:", features: ["name-profile"] });
        expect(row.members).toEqual(["profile:", "profile2:"]);
    });

    it("fails when no alternative applies, although each one alone is noWarn-quiet", () => {
        const loose = mods({ 1: "function(){profile:changed,x}", 2: "function(){profile2:changed,x}" });
        // Each member alone passes the old check: its only replacement is noWarn.
        expect(checkPatch(oldShape, loose).every(r => r.ok)).toBe(true);
        expect(checkPatch(newShape, loose).every(r => r.ok)).toBe(true);
        const row = checkOneOf([oldShape, newShape], loose);
        expect(row.ok).toBe(false);
        expect(row.why).toBe("no alternative applies");
        expect(checkOneOf([oldShape, newShape], neither).ok).toBe(false);
    });

    it("fails when both alternatives apply (double insert)", () => {
        const row = checkOneOf([oldShape, newShape], both);
        expect(row.ok).toBe(false);
        expect(row.why).toBe("both alternatives apply (double insert)");
    });

    it("a member whose find hits two modules counts as not applying", () => {
        const twoOld = mods({ 1: "function(){profile:old(a)}", 3: "function(){profile:old(b)}", 2: "function(){profile2:changed}" });
        const row = checkOneOf([oldShape, newShape], twoOld);
        expect(row.ok).toBe(false);
        expect(row.why).toBe("no alternative applies");
        // The same two-module member next to an applying one: exactly one applies.
        const withNew = mods({ 1: "function(){profile:old(a)}", 3: "function(){profile:old(b)}", 2: "function(){profile2:new(a)}" });
        expect(checkOneOf([oldShape, newShape], withNew).ok).toBe(true);
    });

    it("checkPlugins reports a group as ONE row and never its members alone", () => {
        const plain = { find: "other", replacement: { match: /other/, replace: "o" } };
        const { rows } = checkPlugins([{ name: "VcTranslate", patches: [oldShape, plain, newShape] }], new Set(["VcTranslate"]), mods({ 1: "function(){profile:old(a),x}", 2: "function(){profile2:new(a),x}", 9: "function(){other}" }));
        const group = rows.filter(r => r.oneOf === "profile-line");
        expect(group).toHaveLength(1);
        expect(group[0]).toMatchObject({ ok: false, active: true });
        expect(rows.filter(r => r.find === "profile2:" && !r.oneOf)).toHaveLength(0);
        expect(rows).toHaveLength(2);
    });

    it("checkPlugins carries a Subline patch's features on its rows", () => {
        const p = { features: ["topic"], find: "other", replacement: { match: /missing/, replace: "o" } };
        const { rows, failed } = checkPlugins([{ name: "VcTranslate", patches: [p] }], new Set(["VcTranslate"]), stable);
        expect(rows[0]).toMatchObject({ ok: false, features: ["topic"] });
        expect(failed).toHaveLength(1);
        const { rows: vrows } = checkPlugins([{ name: "MessagePopoverAPI", patches: [{ find: "other", replacement: { match: /other/, replace: "o" } }] }], new Set(), stable);
        expect(vrows[0]).toMatchObject({ features: [], active: false });
    });
});

describe("a spot Discord removed (GONE_SPOTS): the DM side profile's old layout", () => {
    // Excerpts of the real modules: Stable/PTB 675174 (the side panel module
    // 933428 with both layouts) and Canary 676214 (903137, the old layout and
    // the find gone, both bios through the About Me wrapper 442228).
    const ABOUT_ME = "getBoundingClientRect().height>57.75";
    const DM = "DMSidePanelWishlistItemCard";
    const plugin = [{
        name: "VcTranslate",
        patches: SURFACE_PATCHES.filter(p => p.find === ABOUT_ME || p.find === DM).map(({ find, replacement }) => ({ find, replacement }))
    }];
    const active = new Set(["VcTranslate"]);
    const aboutMe = "442228(e,n,t){var d=t(501925);let h=i.memo(function(e){let{userId:n,userBio:t}=e,P=j.current.getBoundingClientRect().height>57.75;return(0,l.jsx)(\"div\",{ref:j,children:(0,l.jsx)(d.A,{userId:n,guildId:E?.guildId,userBio:t,setLineClamp:!1,textColor:\"text-strong\",animateOnHoverOrFocusOnly:h,isHoveringOrFocusing:T})})})}";
    const renderer = "501925(e,n,t){function v(e){let{userBio:t}=e;return t}}";
    const stable = mods({
        442228: aboutMe, 501925: renderer,
        933428: "933428(e,n,t){var r$=t(900179),rq=t(501925),r1=t(442228);let C=rw(\"DMSidePanelWishlistItemCard\");function s(){let u=(0,sV.pb)({layout:\"SIDEBAR\",userId:n.id});return i?(0,l.jsx)(r1.A,{userId:n.id,userBio:o?.bio,isHoveringOrFocusing:A,animateOnHoverOrFocusOnly:!0,hideRestrictedProfile:!0}):(0,l.jsx)(r$.A,{heading:z,headingColor:\"text-strong\",children:(0,l.jsx)(rq.A,{userBio:o?.bio,userId:n.id,animateOnHoverOrFocusOnly:!0,isHoveringOrFocusing:A})})}function b(){return i?(0,l.jsx)(r1.A,{userId:n.id,userBio:i?.bio,hidePersonalInformation:p,isHoveringOrFocusing:a,animateOnHoverOrFocusOnly:!0,hideRestrictedProfile:!0}):(0,l.jsx)(r$.A,{heading:z,headingColor:\"text-strong\",children:(0,l.jsx)(rq.A,{userId:n.id,userBio:i.bio,isHoveringOrFocusing:a,animateOnHoverOrFocusOnly:!0})})}}"
    });
    const canarySidePanel = "903137(e,n,t){var sX=t(900179),sQ=t(442228);function s7(){let u=(0,sV.pb)({layout:\"SIDEBAR\",userId:n.id});return[(0,l.jsx)(sQ.A,{userId:n.id,userBio:s?.bio,isHoveringOrFocusing:A,animateOnHoverOrFocusOnly:!0,hideRestrictedProfile:!0}),(0,l.jsx)(sX.A,{heading:z,headingColor:\"text-strong\",children:(0,l.jsx)(sz.A,{userId:n.id})})]}function oN(){return(0,l.jsx)(sQ.A,{userId:n.id,userBio:i?.bio,hidePersonalInformation:m,isHoveringOrFocusing:a,animateOnHoverOrFocusOnly:!0,hideRestrictedProfile:!0})}}";
    const canary = mods({ 442228: aboutMe, 501925: renderer, 903137: canarySidePanel });
    const dmRows = (modules: Map<string, string>) => {
        const { rows, failed } = checkPlugins(plugin, active, modules);
        return { dm: rows.filter(r => r.find === DM), failed };
    };

    it("lists only patches that ship, each covered by a patch that ships", () => {
        const finds = SURFACE_PATCHES.map(p => p.find);
        expect(GONE_SPOTS.map(s => s.find)).toEqual([DM]);
        for (const s of GONE_SPOTS) {
            expect(s.plugin).toBe("VcTranslate");
            expect(finds).toContain(s.find);
            expect(finds).toContain(s.coveredBy);
            expect(s.module.length).toBeGreaterThan(8);
        }
    });

    it("on Stable's code (the find still there) checks the patch as every other: both sites once, nothing excused", () => {
        const { dm, failed } = dmRows(stable);
        expect(failed).toHaveLength(0);
        expect(dm).toHaveLength(2);
        for (const r of dm) expect(r).toMatchObject({ ok: true, applies: true, modules: 1, count: 1, why: "" });
        expect(dm.some(r => r.gone)).toBe(false);
        // A broken match there still fails: GONE_SPOTS is never asked while the find hits.
        const broken = mods({ ...Object.fromEntries(stable), 933428: stable.get("933428")!.replace("userBio:i.bio,", "userBio:i.bioText,") });
        expect(dmRows(broken).failed.map(r => r.why)).toEqual(["match had no effect"]);
    });

    it("on Canary's code (the find gone, both bios through the About Me wrapper) passes, marked gone, with the reason", () => {
        const { dm, failed } = dmRows(canary);
        expect(failed).toHaveLength(0);
        expect(dm).toHaveLength(1);
        expect(dm[0]).toMatchObject({ ok: true, gone: true, applies: false, modules: 0 });
        expect(dm[0]!.why).toBe(`gone on this build: ${GONE_SPOTS[0]!.why}; covered by ${ABOUT_ME}`);
    });

    it("fails when the find is gone but a bio is still rendered directly (Stable with only the experiment name changed)", () => {
        const renamed = mods({ ...Object.fromEntries(stable), 933428: stable.get("933428")!.replace(DM, "SidePanelWishlistCard") });
        const { failed } = dmRows(renamed);
        expect(failed).toHaveLength(1);
        expect(failed[0]!.why).toBe("find matches no module; not proven gone: 2 of the 4 userBio: in the code that replaced it are not rendered through the covering patch's module");
        // One bio of Canary's code going to another component is enough to fail.
        const oneDirect = mods({ ...Object.fromEntries(canary), 903137: canarySidePanel.replace("sQ=t(442228)", "sQ=t(442228),sL=t(501925)").replace("(0,l.jsx)(sQ.A,{userId:n.id,userBio:i?.bio", "(0,l.jsx)(sL.A,{userId:n.id,userBio:i?.bio") });
        expect(dmRows(oneDirect).failed[0]!.why).toMatch(/not proven gone: 1 of the 2 userBio:/);
        // A bio prop in a shape the proof cannot read (nested props) is not covered either.
        const nested = mods({ ...Object.fromEntries(canary), 903137: canarySidePanel.replace("hidePersonalInformation:m,", "style:{a:1},hidePersonalInformation:m,") });
        expect(dmRows(nested).failed[0]!.why).toMatch(/not proven gone: 1 of the 2 userBio:/);
    });

    it("fails when the About Me patch does not pass on that build", () => {
        const noAboutMe = mods({ ...Object.fromEntries(canary), 442228: aboutMe.replace("textColor:\"text-strong\"", "textColor:\"text-normal\"") });
        const { failed } = dmRows(noAboutMe);
        expect(failed.map(r => r.find)).toEqual([ABOUT_ME, DM]);
        expect(failed[1]!.why).toBe(`find matches no module; not proven gone: the covering patch (${ABOUT_ME}) does not pass`);
    });

    it("fails when the code that replaced it is in no module or in two", () => {
        const none = mods({ ...Object.fromEntries(canary), 903137: canarySidePanel.replace("layout:\"SIDEBAR\"", "layout:\"SIDE\"") });
        expect(dmRows(none).failed[0]!.why).toMatch(/not proven gone: the code that replaced it \(layout:"SIDEBAR"\) is in 0 modules, not 1$/);
        const two = mods({ ...Object.fromEntries(canary), 77: "77(e,n,t){let a={layout:\"SIDEBAR\"}}" });
        expect(dmRows(two).failed[0]!.why).toMatch(/is in 2 modules, not 1$/);
    });

    it("excuses no other patch whose find is gone", () => {
        const { failed } = checkPlugins([{ name: "VcTranslate", patches: [{ find: "friendsSinceDate:", replacement: [{ match: /x/, replace: "y" }] }] }], active, canary);
        expect(failed).toHaveLength(1);
        expect(failed[0]).toMatchObject({ ok: false, why: "find matches no module" });
        expect(goneSpotCovered(GONE_SPOTS[0]!, canary, [])).toEqual({ ok: false, why: `the covering patch (${ABOUT_ME}) does not pass` });
    });
});

describe("the Discord build a check read", () => {
    it("reads BUILD_NUMBER from app.html, as the relay's watch does", () => {
        expect(buildFromHtml('<script>window.GLOBAL_ENV = {"RELEASE_CHANNEL":"canary","BUILD_NUMBER":"637268","X":1}</script>')).toBe(637268);
    });

    it("is null when the page has no build number", () => {
        expect(buildFromHtml("<html></html>")).toBeNull();
        expect(buildFromHtml('"BUILD_NUMBER":"12"')).toBeNull();
    });
});

describe("a bundle download never hangs (the publish lock waits on this check)", () => {
    it("a server that accepts and never answers: each try gives up at its deadline, then a clear error", async () => {
        const { createServer } = await import("node:http");
        const { mkdtempSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const server = createServer(() => { /* never answers */ });
        await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
        const port = (server.address() as { port: number }).port;
        const t0 = Date.now();
        try {
            await expect(download(`http://127.0.0.1:${port}/a.js`, join(mkdtempSync(join(tmpdir(), "subline-dl-")), "a.js"), 300)).rejects.toThrow(/download http:\/\/127\.0\.0\.1:\d+\/a\.js failed/);
        } finally {
            server.closeAllConnections(); server.close();
        }
        expect(Date.now() - t0).toBeLessThan(10_000);
        expect(DOWNLOAD_TIMEOUT_MS).toBe(60_000);
    });
});
