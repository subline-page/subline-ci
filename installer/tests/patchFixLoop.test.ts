/**
 * The patch-fix loop (owner plan 2026-12-18): tries per Discord build instead
 * of a UTC day, the refusal fed back to the next try, the boot gate on real
 * Discord, the drills, and the unit-test gate that only blocks on a test that
 * passed before. Worst cases first: a stuck break that never gets another try,
 * a loop that never stops, a pipeline defect counted as a try, a flaky or
 * already-failing test that refuses a good fix.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    bootSummary, budget, buildTokens, DAILY_CEILING, drillBreak, DRILL_KINDS, NOT_A_TRY_HOLD_MS, PER_BUILD_TRIES, refusalText, retryTargets, targetTokens, titleKind, titleTokens
} from "../../scripts/patchFix.mjs";
import { decideTests, filesOf } from "../../scripts/testGate.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const NOW = Date.parse("2026-12-18T08:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const run = (id: number, title: string, hoursAgo: number, status = "completed") => ({ id, title, createdAt: ago(hoursAgo), status });

describe("titles carry the kind and the failing builds", () => {
    it("buildTokens, titleKind, titleTokens", () => {
        expect(buildTokens([{ channel: "canary", build: 2 }, { channel: "stable", build: 1 }, { channel: "canary", build: 2 }, { channel: "x", build: 3 }, { channel: "ptb", build: null }]))
            .toEqual(["canary-2", "ptb-unknown", "stable-1"]);
        expect(titleKind("Patch fix (live) [stable-1 canary-2] try 2")).toBe("Patch fix (live)");
        expect(titleKind("Patch fix (drill, helper) [stable-1]")).toBe("Patch fix (drill, helper)");
        expect(titleTokens("Patch fix (live) [stable-1 canary-2] try 2")).toEqual(["stable-1", "canary-2"]);
        expect(titleTokens("Patch fix (live)")).toEqual([]);
    });
});

describe("budget: 3 tries per Discord build, kind and target; a new build gets its tries at once", () => {
    const live = (id: number, tokens: string, h = 1) => run(id, `Patch fix (live) [${tokens}]`, h);
    it("tries 1, 2, 3, then a person", () => {
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: [], now: NOW })).toMatchObject({ ok: true, attempt: 1, left: 2 });
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: [live(1, "canary-9")], now: NOW })).toMatchObject({ ok: true, attempt: 2, left: 1 });
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: [live(1, "canary-9"), live(2, "canary-9")], now: NOW })).toMatchObject({ ok: true, attempt: 3, left: 0 });
        const out = budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: [live(1, "canary-9"), live(2, "canary-9"), live(3, "canary-9")], now: NOW });
        expect(out.ok).toBe(false);
        expect(out.why).toContain(`tried ${PER_BUILD_TRIES} times for Discord canary-9`);
    });
    it("a new Discord build is tried at once, though the old one used its tries (the 2026-12-08 stall)", () => {
        const runs = [live(1, "canary-9"), live(2, "canary-9"), live(3, "canary-9")];
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-10"], runs, now: NOW })).toMatchObject({ ok: true, attempt: 1 });
        // A break that spreads to Stable: Stable's build is new, so the run goes on.
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9", "stable-5"], runs, now: NOW })).toMatchObject({ ok: true, attempt: 1 });
    });
    it("runs that were no try (a refused login, a pipeline defect) count for nothing; this run never counts itself", () => {
        const runs = [live(1, "canary-9"), live(2, "canary-9"), live(3, "canary-9")];
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs, exempt: ["2", 3], now: NOW })).toMatchObject({ ok: true, attempt: 2 });
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs, selfId: 3, now: NOW })).toMatchObject({ ok: true, attempt: 3 });
    });
    it("a run started without builds (by hand, a drill's first try) counts for every build for 6 hours (the 2026-12-18 double try 2)", () => {
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: [run(1, "Patch fix (live)", 1)], now: NOW }).attempt).toBe(2);
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: [run(1, "Patch fix (live)", 7)], now: NOW }).attempt).toBe(1);
    });
    it("since (by hand): tries before it leave the build's count, the runaway guard still counts them", () => {
        const runs = [run(1, "Patch fix (live) [canary-9] try 3", 3), run(2, "Patch fix (live) [canary-9] try 2", 3.5), run(3, "Patch fix (live) [canary-9]", 4)];
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs, now: NOW }).ok).toBe(false);
        const r = budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs, now: NOW, since: NOW - 2 * 3_600_000 });
        expect([r.ok, r.attempt]).toEqual([true, 1]);
        const many = Array.from({ length: 17 }, (_, i) => run(10 + i, `Patch fix (live) [canary-${i}]`, 3));
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: many, now: NOW, since: NOW - 3_600_000 }).ok).toBe(false);
    });
    it("each kind has its own count: live, main, main Canary, each drill kind", () => {
        const runs = [run(1, "Patch fix (main) [canary-9]", 1), run(2, "Patch fix (main, canary) [canary-9]", 1), run(3, "Patch fix (drill, find) [canary-9]", 1)];
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs, now: NOW }).attempt).toBe(1);
        expect(budget({ kind: "Patch fix (main, canary)", tokens: ["canary-9"], runs, now: NOW }).attempt).toBe(2);
        expect(budget({ kind: "Patch fix (drill, helper)", tokens: ["canary-9"], runs, now: NOW }).attempt).toBe(1);
    });
    it("a drill counts only its own chain (a window), so last week's drill leaves this week's its tries", () => {
        const runs = [run(1, "Patch fix (drill, find) [stable-1]", 24 * 7 - 1), run(2, "Patch fix (drill, find) [stable-1]", 24 * 7 - 2), run(3, "Patch fix (drill, find) [stable-1]", 24 * 7 - 3)];
        expect(budget({ kind: "Patch fix (drill, find)", tokens: ["stable-1"], runs, now: NOW }).ok).toBe(false);
        expect(budget({ kind: "Patch fix (drill, find)", tokens: ["stable-1"], runs, now: NOW, windowMs: 12 * 3_600_000 })).toMatchObject({ ok: true, attempt: 1 });
    });
    it("the runaway guard: past DAILY_CEILING runs today (drills and probes aside), nothing more", () => {
        const runs = Array.from({ length: DAILY_CEILING }, (_, i) => run(100 + i, `Patch fix (main) [ptb-${i}]`, 1));
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs, now: NOW, selfId: 999 }).why).toContain("runaway guard");
        const drills = Array.from({ length: DAILY_CEILING }, (_, i) => run(100 + i, `Patch fix (drill, find) [ptb-${i}]`, 1));
        expect(budget({ kind: "Patch fix (live)", tokens: ["canary-9"], runs: drills, now: NOW, selfId: 999 }).ok).toBe(true);
    });
});

describe("retryTargets: the patch check restarts a break while its build has tries left", () => {
    const tokens = { live: ["canary-9"], main: ["stable-5"] };
    it("nothing ran yet: both", () => {
        expect(retryTargets({ tokens, runs: [], now: NOW })).toEqual(["live", "main"]);
    });
    it("a run queued or running: not again; started by this check: not again", () => {
        expect(retryTargets({ tokens, runs: [run(1, "Patch fix (live) [canary-9]", 0, "in_progress")], now: NOW })).toEqual(["main"]);
        expect(retryTargets({ tokens, runs: [], started: ["main"], now: NOW })).toEqual(["live"]);
    });
    it("a pipeline defect holds its target NOT_A_TRY_HOLD_MS, then the break is tried again", () => {
        const runs = [run(1, "Patch fix (live) [canary-9]", 1)];
        expect(retryTargets({ tokens, runs, exempt: [1], now: NOW })).toEqual(["main"]);
        expect(retryTargets({ tokens, runs, exempt: [1], now: NOW + NOT_A_TRY_HOLD_MS })).toEqual(["live", "main"]);
    });
    it("a build whose tries are used up: nothing (the loop already told a person); a new build: again", () => {
        const runs = [1, 2, 3].map(i => run(i, "Patch fix (live) [canary-9]", i));
        expect(retryTargets({ tokens, runs, now: NOW })).toEqual(["main"]);
        expect(retryTargets({ tokens: { live: ["canary-10"] }, runs, now: NOW })).toEqual(["live"]);
    });
    it("targetTokens: the failing builds of each target from the patch check's files; Canary alone on main is main-canary", () => {
        const dir = mkdtempSync(join(tmpdir(), "subline-tokens-"));
        const put = (b: string, ch: string, code: number, build: number) => {
            mkdirSync(join(dir, b), { recursive: true });
            writeFileSync(join(dir, b, `${ch}.code`), `${code}\n`);
            writeFileSync(join(dir, b, `${ch}.json`), JSON.stringify({ build, rows: [] }));
        };
        put("live", "stable", 0, 1); put("live", "canary", 1, 9); put("live", "ptb", 1, 7);
        put("main", "stable", 0, 1); put("main", "canary", 1, 9);
        expect(targetTokens(dir, ["stable", "ptb", "canary"])).toEqual({ live: ["canary-9", "ptb-7"], "main-canary": ["canary-9"] });
        // A channel this check did not check has no known build: left out.
        expect(targetTokens(dir, ["canary"])).toEqual({ live: ["canary-9"], "main-canary": ["canary-9"] });
    });
});

describe("drills: every kind breaks the live code (and main's) exactly as meant", () => {
    const show = (ref: string, file: string) => execFileSync("git", ["-C", ROOT, "show", `${ref}:${file}`], { encoding: "utf8" });
    const files = (ref: string) => ({ patches: show(ref, "src/userplugins/vcTranslate/surfaces/patches.ts"), rewrites: show(ref, "installer/scripts/vencordRewrites.mjs") });
    it("find, vencord, helper and multi on the live release (v0.2.15) and on main", () => {
        expect(DRILL_KINDS).toEqual(["find", "vencord", "helper", "multi"]);
        for (const ref of ["v0.2.15", "HEAD"]) {
            const f = files(ref);
            const find = drillBreak("find", f);
            expect(find.patches).toContain('find: "postTitleReference:",');
            expect(find.rewrites).toBe(f.rewrites);
            const vencord = drillBreak("vencord", f);
            expect(vencord.patches).toBe(f.patches);
            expect(vencord.rewrites).toContain("onResizeSublineDrill");
            const helper = drillBreak("helper", f);
            expect(helper.patches).toContain("function\\(\\)\\{sublineDrill[^{}]*\\}");
            expect(drillBreak("multi", f).what).toHaveLength(3);
        }
    });
    it("an anchor that is not there exactly once stops the drill (a pipeline defect), never a silent no-op", () => {
        expect(() => drillBreak("find", { patches: "", rewrites: "" })).toThrow(/0 times/);
        expect(() => drillBreak("nope", { patches: "", rewrites: "" })).toThrow(/unknown kind/);
    });
});

describe("bootSummary: real Discord with the candidate, per channel", () => {
    const rep = (channel: string, verdict: string, build = 1, translate = true) => ({ channel, verdict, why: verdict === "pass" ? "" : "x", withAddon: { buildNumber: build, errors: ["boom"] }, ...(translate ? { translate: { ok: verdict === "pass" } } : {}) });
    it("all pass: ok, one gate per channel that says it translated", () => {
        const s = bootSummary([rep("stable", "pass", 660103), rep("ptb", "pass", 661871), rep("canary", "pass", 661900)]);
        expect(s.ok).toBe(true);
        expect(s.gates.map(g => g.name)).toEqual(["Stable 660103 Discord starts and translates", "PTB 661871 Discord starts and translates", "Canary 661900 Discord starts and translates"]);
    });
    it("a FAIL refuses the fix; could-not-tell or a missing report is a pipeline defect, never a refusal", () => {
        const fail = bootSummary([rep("stable", "pass"), rep("ptb", "fail"), rep("canary", "inconclusive")]);
        expect(fail).toMatchObject({ ok: false, pipeline: false });
        expect(fail.errors).toEqual(["ptb: boom"]);
        expect(bootSummary([rep("stable", "pass"), rep("ptb", "inconclusive")])).toMatchObject({ ok: false, pipeline: true });
    });
    it("a report without the translation step never claims it", () => {
        expect(bootSummary([rep("stable", "pass", 1, false)], ["stable"]).gates[0]!.name).toBe("Stable 1 Discord starts");
    });
});

describe("refusalText: what the next try is told", () => {
    it("the refused gate, the channel, the patched code that differs, the change", () => {
        const r = refusalText({
            bundle: { ok: false, problems: ["canary: module 2 differs"], refusal: { gate: "canary code unchanged outside the fixed patches", channel: "canary", detail: "module 2\n--- release:\nB(2)\n--- candidate:\nC(2)" } },
            change: "diff --git a/x b/x"
        });
        expect(r.line).toContain("canary code unchanged outside the fixed patches (canary)");
        expect(r.text).toContain("### Refused by: canary code unchanged outside the fixed patches on canary");
        expect(r.text).toContain("--- candidate:\nC(2)");
        expect(r.text).toContain("diff --git a/x b/x");
    });
    it("the tests and the boot verdicts", () => {
        const r = refusalText({ tests: { ok: false, blocking: ["installer/tests/a.test.ts > x"], output: "AssertionError" }, boot: { ok: false, why: "Discord with the candidate's add-on failed on ptb", channels: [], errors: [] } });
        expect(r.text).toContain("installer/tests/a.test.ts > x");
        expect(r.text).toContain("failed on ptb");
    });
});

describe("decideTests: only a test that passed before and fails with the fix blocks", () => {
    const report = (tests: Record<string, string>) => ({
        testResults: [{ name: "/w/installer/tests/a.test.ts", status: "x", assertionResults: Object.entries(tests).map(([fullName, status]) => ({ fullName, status })) }]
    });
    it("a test failing before never blocks; a newly failing one does", () => {
        const d = decideTests({ before: report({ t1: "passed", t2: "failed" }), after: report({ t1: "failed", t2: "failed" }) });
        expect(d).toMatchObject({ ok: false, newly: ["installer/tests/a.test.ts > t1"], failingBefore: ["installer/tests/a.test.ts > t2"] });
    });
    it("a pass in any rerun is a flake", () => {
        const d = decideTests({ before: report({ t1: "passed" }), after: report({ t1: "failed" }), reruns: [report({ t1: "failed" }), report({ t1: "passed" })] });
        expect(d).toMatchObject({ ok: true, flaky: ["installer/tests/a.test.ts > t1"] });
    });
    it("no report before is a pipeline defect; a file that did not load after is a failure", () => {
        expect(decideTests({ before: null, after: report({}) })).toMatchObject({ ok: false, pipeline: true });
        const gone = { testResults: [{ name: "/w/installer/tests/a.test.ts", status: "failed", assertionResults: [] }] };
        expect(decideTests({ before: report({ t1: "passed" }), after: gone }).newly).toEqual(["installer/tests/a.test.ts > t1"]);
        expect(filesOf(["installer/tests/a.test.ts > t1", "installer/tests/b.test.ts (did not load)"])).toEqual(["installer/tests/a.test.ts", "installer/tests/b.test.ts"]);
    });
});
