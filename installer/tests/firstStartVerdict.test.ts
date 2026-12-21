/**
 * One verdict for a first-start run (scripts/firstStartVerdict.mjs) and the
 * relay events it makes (.github/scripts/hostWatchEvent.mjs). A system passes
 * only when every case asked for passed and the model's reading names no
 * changed path that no case covers. Every other outcome reaches the relay,
 * a failed build and a failed judge included: nothing is silently "checked".
 */
import { describe, expect, it } from "vitest";

import { hostWatchEvents } from "../../.github/scripts/hostWatchEvent.mjs";
import { combine, systemResult } from "../../scripts/firstStartVerdict.mjs";

const ALL = ["cold", "running", "tray", "killed"];
const pass = (c: string) => ({ case: c, result: "PASS", old: "1.0.9274", latestAtPin: "1.0.9275", firstNew: { version: "1.0.9275" }, path: "squirrel->squirrel", notes: [], ...(c === "cold" ? { guardResult: "PASS" } : {}) });
const reading = (mustCover: string[] = []) => ({ result: "READ", mustCover, paths: [], summary: "nothing for Subline", old: "1.0.9274", new: "1.0.9275" });
const casesOf = (over: Record<string, any> = {}) => Object.fromEntries(ALL.map(c => [c, c in over ? over[c] : pass(c)]));

describe("systemResult", () => {
    it("every case passed and nothing uncovered: PASS", () => {
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: reading(["running"]) }).result).toBe("PASS");
    });

    it("THE FIELD MISS: cold passed, the running Discord's restart did not: FAIL", () => {
        const s = systemResult({ asked: ALL, cases: casesOf({ running: { ...pass("running"), result: "FAIL" } }), reading: reading() });
        expect(s.result).toBe("FAIL");
        expect(s.byCase).toMatchObject({ cold: "PASS", running: "FAIL" });
    });

    it("a case that left no verdict is MISSING, a crash CRASHED, an unknown word CRASHED: never a pass", () => {
        expect(systemResult({ asked: ALL, cases: casesOf({ tray: null }), reading: reading() }).result).toBe("MISSING");
        expect(systemResult({ asked: ALL, cases: casesOf({ killed: { result: "CRASHED" } }), reading: reading() }).result).toBe("CRASHED");
        expect(systemResult({ asked: ALL, cases: casesOf({ killed: { result: "WEIRD" } }), reading: reading() }).result).toBe("CRASHED");
    });

    it("the reading names a changed path no case covers: NOT-COVERED (a failure); a path the run covers is fine", () => {
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: reading(["other"]) })).toMatchObject({ result: "NOT-COVERED", uncovered: ["other"] });
        expect(systemResult({ asked: ["cold"], cases: { cold: pass("cold") }, reading: reading(["running"]) })).toMatchObject({ result: "NOT-COVERED", uncovered: ["running"] });
        // A real FAIL outranks NOT-COVERED.
        expect(systemResult({ asked: ALL, cases: casesOf({ cold: { ...pass("cold"), result: "FAIL" } }), reading: reading(["other"]) }).result).toBe("FAIL");
    });

    it("a path the reading calls changed and leaves out of mustCover is still uncovered (review of 7b78ff0, a)", () => {
        const r = { ...reading([]), paths: [{ id: "other", changed: true, why: "a new start path" }, { id: "running", changed: true, why: "x" }] };
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: r })).toMatchObject({ result: "NOT-COVERED", uncovered: ["other"] });
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: { ...r, paths: [{ id: "other", changed: false, why: "" }] } }).result).toBe("PASS");
    });

    it("a case that ran another host or not its path is never a pass, and never hidden by a PASS elsewhere", () => {
        expect(systemResult({ asked: ALL, cases: casesOf({ running: { ...pass("running"), result: "OTHER-HOST" } }), reading: reading() }).result).toBe("OTHER-HOST");
        expect(systemResult({ asked: ALL, cases: casesOf({ tray: { ...pass("tray"), result: "PATH-NOT-RUN" } }), reading: reading() }).result).toBe("PATH-NOT-RUN");
    });

    it("a failed judge never counts as a pass: no reading, JUDGE-FAILED, or a reading of another update", () => {
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: null }).result).toBe("JUDGE-FAILED");
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: { result: "JUDGE-FAILED", why: "no answer" } }).result).toBe("JUDGE-FAILED");
        expect(systemResult({ asked: ALL, cases: casesOf(), reading: { ...reading(), new: "1.0.9276" } })).toMatchObject({ result: "JUDGE-FAILED", otherUpdate: true });
    });
});

describe("combine", () => {
    const env = (over: Record<string, string> = {}) => ({ SHA: "a".repeat(40), INSTALLER_TREE: "b", SRC_TREE: "c", REF: "v0.2.17", CHANNEL: "stable", OSES: '["win"]', CASES: JSON.stringify(ALL), WATCH_KEY: "stable-win-1.0.9275", BUILT: "true", ...over });

    it("keeps the release gate's fields; one system run, the other NOT-RUN", () => {
        const store: Record<string, any> = { "host-reading-win/reading.json": reading() };
        for (const c of ALL) store[`first-start-win-${c}/verdict.json`] = pass(c);
        const v = combine({ env: env(), read: (n, f) => store[`${n}/${f}`] ?? null });
        expect(v).toMatchObject({ win: "PASS", mac: "NOT-RUN", winGuard: "PASS", winCases: { cold: "PASS", running: "PASS", tray: "PASS", killed: "PASS" }, winDetail: { from: "1.0.9274", to: "1.0.9275" }, pass: false });
    });

    it("A BUILD THAT FAILED is SETUP-FAILED on every system asked for (it used to leave no verdict and no alarm)", () => {
        const v = combine({ env: env({ BUILT: "", OSES: '["mac","win"]' }), read: () => null });
        expect(v).toMatchObject({ mac: "SETUP-FAILED", win: "SETUP-FAILED" });
        expect(hostWatchEvents(v, "https://github.com/subline-page/subline-ci/actions/runs/1", "v0.2.17").map(e => e.id)).toEqual(["update-unsure-stable-mac-unknown", "update-unsure-stable-win-1.0.9275"]);
    });

    it("a Stable pass for the release gate needs both systems, every case and both guards", () => {
        const store: Record<string, any> = {};
        for (const os of ["mac", "win"]) {
            store[`host-reading-${os}/reading.json`] = reading();
            for (const c of ALL) store[`first-start-${os}-${c}/verdict.json`] = pass(c);
        }
        const read = (n: string, f: string) => store[`${n}/${f}`] ?? null;
        expect(combine({ env: env({ OSES: '["mac","win"]', WATCH_KEY: "" }), read }).pass).toBe(true);
        store["first-start-mac-tray/verdict.json"] = { ...pass("tray"), result: "FAIL" };
        expect(combine({ env: env({ OSES: '["mac","win"]', WATCH_KEY: "" }), read })).toMatchObject({ pass: false, mac: "FAIL" });
    });

    it("a release-gate pass needs EVERY case: a run that asked for fewer never passes (review of 7b78ff0, item 7)", () => {
        const store: Record<string, any> = {};
        for (const os of ["mac", "win"]) {
            store[`host-reading-${os}/reading.json`] = reading();
            store[`first-start-${os}-cold/verdict.json`] = pass("cold");
        }
        const v = combine({ env: env({ OSES: '["mac","win"]', WATCH_KEY: "", CASES: '["cold"]' }), read: (n: string, f: string) => store[`${n}/${f}`] ?? null });
        expect(v).toMatchObject({ mac: "PASS", win: "PASS", macGuard: "PASS", winGuard: "PASS", pass: false });
    });
});

describe("hostWatchEvents", () => {
    const base = { sha: "a".repeat(40), channel: "canary", watchKey: "canary-win-1.0.1441", oses: ["win"], mac: "NOT-RUN" };

    it("the watch key names the host and the Subline version: the id carries both (a new release opens new rows)", () => {
        const [e] = hostWatchEvents({ ...base, watchKey: "canary-win-1.0.1441+0.2.18", win: "FAIL" }, "u", "a".repeat(40));
        expect(e!.id).toBe("update-fail-canary-win-1.0.1441-0.2.18");
        expect(e!.reason).toContain("-> 1.0.1441");
        const [g] = hostWatchEvents({ ...base, watchKey: "canary-win-1.0.1441+0.2.18", win: "PASS", winGuard: "SETUP-FAILED" }, "u", "a".repeat(40));
        expect(g!.id).toBe("update-unsure-canary-win-1.0.1441-0.2.18-guard");
    });

    it("PASS: no event", () => {
        expect(hostWatchEvents({ ...base, win: "PASS" }, "u", "v0.2.17")).toEqual([]);
    });

    it("FAIL and NOT-COVERED are update-fail; Canary carries scope canary (the early warning)", () => {
        for (const r of ["FAIL", "NOT-COVERED"]) {
            const [e] = hostWatchEvents({ ...base, win: r, winCases: { cold: "PASS", running: "FAIL" }, winDetail: { from: "1.0.1440", to: "1.0.1441", notes: ["running: FAIL"] } }, "u", "v0.2.17");
            expect(e).toMatchObject({ id: "update-fail-canary-win-1.0.1441", track: "update", kind: "human", scope: "canary", target: "main" });
            expect(e!.reason).toContain("Cases: cold PASS, running FAIL");
        }
    });

    it("every could-not-tell outcome is update-unsure, one event per system", () => {
        for (const r of ["CRASHED", "SETUP-FAILED", "NO-UPDATE", "MISSING", "JUDGE-FAILED", "OTHER-HOST", "PATH-NOT-RUN"]) {
            expect(hostWatchEvents({ ...base, win: r }, "u", "v0.2.17")[0]!.id).toBe("update-unsure-canary-win-1.0.1441");
        }
        const two = hostWatchEvents({ ...base, channel: "stable", watchKey: null, oses: ["mac", "win"], mac: "FAIL", win: "CRASHED", macDetail: { to: "0.0.430" }, winDetail: { to: "1.0.9276" } }, "u", "main");
        expect(two.map(e => e.id)).toEqual(["update-fail-stable-mac-0.0.430", "update-unsure-stable-win-1.0.9276"]);
        expect(two.every(e => e.scope === undefined)).toBe(true);
    });

    it("every path passed but the guard failed: an event of its own; a guard not run: none", () => {
        const [e] = hostWatchEvents({ ...base, win: "PASS", winGuard: "FAIL", winDetail: { from: "1.0.1440", to: "1.0.1441" } }, "u", "v0.2.18");
        expect(e).toMatchObject({ id: "update-fail-canary-win-1.0.1441-guard", gates: [{ name: "Subline repaired after Discord was wiped and reinstalled", ok: false }] });
        expect(hostWatchEvents({ ...base, win: "PASS", winGuard: "MISSING" }, "u", "v0.2.18")[0]!.id).toBe("update-unsure-canary-win-1.0.1441-guard");
        expect(hostWatchEvents({ ...base, win: "PASS", winGuard: "NOT-RUN" }, "u", "v0.2.18")).toEqual([]);
        // A failed path reports the path, not the guard.
        expect(hostWatchEvents({ ...base, win: "FAIL", winGuard: "FAIL" }, "u", "v0.2.18").map(x => x.id)).toEqual(["update-fail-canary-win-1.0.1441"]);
    });

    it("every event fits the relay's rules (id, gate name length)", () => {
        const [e] = hostWatchEvents({ ...base, win: "FAIL", winDetail: { notes: ["x".repeat(5000)] } }, "u", "v0.2.17");
        expect(e!.id).toMatch(/^[a-z0-9][a-z0-9.-]{3,80}$/);
        expect(e!.reason.length).toBeLessThanOrEqual(2000);
        expect(e!.gates[0].name.length).toBeLessThanOrEqual(80);
    });
});
