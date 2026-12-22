/**
 * A first-start case job that GitHub never gave a runner (release-publish.yml
 * step 8, scripts/firstStartRetry.mjs, scripts/releaseGateFirstStart.mjs).
 * Runs 51040795670, 51044416021 and 51050916531 (2026-12-22) stopped releases
 * although nothing failed: a macOS case job was "cancelled" with runner_id 0
 * and no steps ("The job was not acquired by Runner of type hosted even after
 * multiple attempts"). The fixtures below are those runs' real shapes.
 * The rules: a case that never ran NEVER passes; when every non-PASS case is
 * such a job the failed jobs are re-run; a case that ran and did not pass stops
 * at once; the gate reads the newest attempt's verdict.
 */
import { describe, expect, it } from "vitest";

import { FALLBACK_SUFFIX, MAX_RERUNS, neverStarted, retryDecision, starvedCases } from "../../scripts/firstStartRetry.mjs";
import { firstStartDecision, newestVerdictArtifact } from "../../scripts/releaseGateFirstStart.mjs";

const CASES = ["cold", "running", "tray", "killed"] as const;
const PASS4 = { cold: "PASS", running: "PASS", tray: "PASS", killed: "PASS" };
/** Run 51040795670's verdict: macOS tray MISSING (no runner), everything else PASS. */
const VERDICT = {
    channel: "stable", watchKey: null, oses: ["mac", "win"], cases: [...CASES], built: true, pass: false,
    mac: "MISSING", win: "PASS", macGuard: "PASS", winGuard: "PASS",
    macCases: { ...PASS4, tray: "MISSING" }, winCases: { ...PASS4 },
    macReading: { result: "PASS" }, winReading: { result: "PASS" },
    installerTree: "i".repeat(40), srcTree: "s".repeat(40)
};
/** The jobs API's shape for a job that never got a runner (job 157588464391, run 51040795670). */
const STARVED = (name: string) => ({ name, status: "completed", conclusion: "cancelled", runner_id: 0, runner_name: "", steps: [] as unknown[] });
const RAN = (name: string, conclusion = "success") => ({ name, status: "completed", conclusion, runner_id: 1000000903, runner_name: "GitHub Actions 1000000903", steps: [{}, {}, {}, {}, {}, {}, {}] });
const JOBS = (starved: string[] = ["mac tray"]) => [
    RAN("build"), RAN("reading mac"), RAN("reading win"), RAN("verdict"),
    ...(["mac", "win"] as const).flatMap(os => CASES.map(c => (starved.includes(`${os} ${c}`) ? STARVED(`${os} ${c}`) : RAN(`${os} ${c}`))))
];

describe("neverStarted: only a job GitHub never gave a runner", () => {
    it("cancelled, runner 0 or none, no step", () => {
        expect(neverStarted(STARVED("mac tray"))).toBe(true);
        expect(neverStarted({ ...STARVED("mac tray"), runner_id: null, steps: undefined })).toBe(true);
    });
    it("a job that ran, or was cancelled after it got a runner or ran a step, did run", () => {
        expect(neverStarted(RAN("mac tray"))).toBe(false);
        expect(neverStarted(RAN("mac tray", "failure"))).toBe(false);
        expect(neverStarted({ ...STARVED("mac tray"), runner_id: 1000000900 })).toBe(false);
        expect(neverStarted({ ...STARVED("mac tray"), steps: [{ name: "Set up job" }] })).toBe(false);
        expect(neverStarted({ ...STARVED("mac tray"), conclusion: "failure" })).toBe(false);
        expect(neverStarted({ ...STARVED("mac tray"), conclusion: "timed_out" })).toBe(false);
        expect(neverStarted(undefined)).toBe(false);
    });
});

describe("retryDecision: all non-pass cases never started -> re-run; a ran-and-failed case -> stop", () => {
    it("run 51040795670 / 51050916531: macOS tray never got a runner: re-run", () => {
        const d = retryDecision({ verdict: VERDICT, jobs: JOBS(), reruns: 0 });
        expect(d).toMatchObject({ retry: true, starved: ["mac tray"] });
        expect(d.line).toContain("re-run 1 of 2");
    });
    it("run 51044416021: three macOS cases never got a runner (the cold one takes the guard with it): re-run", () => {
        const v = { ...VERDICT, macGuard: "MISSING", macCases: { cold: "MISSING", running: "MISSING", tray: "MISSING", killed: "PASS" } };
        expect(retryDecision({ verdict: v, jobs: JOBS(["mac cold", "mac running", "mac tray"]) })).toMatchObject({ retry: true, starved: ["mac cold", "mac running", "mac tray"] });
    });
    it("both systems starved at once: re-run", () => {
        const v = { ...VERDICT, win: "MISSING", winCases: { ...PASS4, killed: "MISSING" } };
        expect(retryDecision({ verdict: v, jobs: JOBS(["mac tray", "win killed"]) }).retry).toBe(true);
    });
    it("a case that ran and FAILED stops at once, even beside a starved one", () => {
        for (const [v, jobs] of [
            [{ ...VERDICT, mac: "FAIL", macCases: { ...PASS4, tray: "FAIL" } }, JOBS([])],
            [{ ...VERDICT, mac: "FAIL", macCases: { ...PASS4, tray: "MISSING", killed: "FAIL" } }, JOBS(["mac tray"])],
            [{ ...VERDICT, win: "FAIL", winCases: { ...PASS4, cold: "FAIL" } }, JOBS(["mac tray"])]
        ] as const) {
            const d = retryDecision({ verdict: v, jobs: [...jobs] });
            expect(d.retry, JSON.stringify(v.macCases) + JSON.stringify(v.winCases)).toBe(false);
            expect(d.line).toContain("a real result, not re-run");
        }
    });
    it("the second queue: a case whose own job starved and whose fallback job RAN has a real result", () => {
        const fb = (c: string, ran: boolean) => (ran ? RAN(`mac ${c}${FALLBACK_SUFFIX}`) : STARVED(`mac ${c}${FALLBACK_SUFFIX}`));
        // The fallback ran and failed, or ran and left no verdict: stop at once, never a re-run.
        for (const result of ["FAIL", "MISSING", "CRASHED"]) {
            const d = retryDecision({ verdict: { ...VERDICT, mac: result, macCases: { ...PASS4, tray: result } }, jobs: [...JOBS(["mac tray"]), fb("tray", true)] });
            expect(d.retry, result).toBe(false);
            expect(d.line).toContain(`mac tray: ${result} (on the fallback runner)`);
        }
        // Neither queue gave it a machine: the case never ran, re-run.
        const both = retryDecision({ verdict: VERDICT, jobs: [...JOBS(["mac tray"]), fb("tray", false)] });
        expect(both).toMatchObject({ retry: true, starved: ["mac tray"] });
        // The fallback passed the case: the verdict has no non-PASS case left, nothing to re-run.
        const passed = { ...VERDICT, pass: true, mac: "PASS", macCases: { ...PASS4 } };
        expect(retryDecision({ verdict: passed, jobs: [...JOBS(["mac tray"]), fb("tray", true)] }).retry).toBe(false);
        // One case passed on the fallback, another got no machine on either queue: only that one is starved.
        const mixed = retryDecision({ verdict: { ...VERDICT, macCases: { ...PASS4, killed: "MISSING" } }, jobs: [...JOBS(["mac tray", "mac killed"]), fb("tray", true), fb("killed", false)] });
        expect(mixed).toMatchObject({ retry: true, starved: ["mac killed"] });
    });
    it("starvedCases: the asked cases of one system whose own job never got a runner (the second queue's list)", () => {
        expect(starvedCases({ jobs: JOBS(["mac tray", "mac killed", "win cold"]), os: "mac", cases: [...CASES] })).toEqual(["tray", "killed"]);
        expect(starvedCases({ jobs: JOBS([]), os: "mac", cases: [...CASES] })).toEqual([]);
        // Run 51078811504: all four macOS case jobs got no runner.
        expect(starvedCases({ jobs: JOBS(CASES.map(c => `mac ${c}`)), os: "mac", cases: [...CASES] })).toEqual([...CASES]);
        // Only the cases asked for; a job that is missing, skipped or ran is not starved; a fallback job is not the case's own job.
        expect(starvedCases({ jobs: JOBS(["mac tray"]), os: "mac", cases: ["cold"] })).toEqual([]);
        expect(starvedCases({ jobs: [{ name: "mac ${{ matrix.case }}", status: "completed", conclusion: "skipped", runner_id: null, steps: [] }], os: "mac", cases: [...CASES] })).toEqual([]);
        expect(starvedCases({ jobs: [STARVED(`mac tray${FALLBACK_SUFFIX}`)], os: "mac", cases: [...CASES] })).toEqual([]);
        expect(starvedCases({ jobs: [{ ...STARVED("mac tray"), steps: [{}] }, { ...STARVED("mac cold"), runner_id: 7 }, { ...STARVED("mac killed"), conclusion: "failure" }], os: "mac", cases: [...CASES] })).toEqual([]);
    });
    it("a case that RAN and left no verdict (MISSING, CRASHED) stops: MISSING alone is not 'no runner'", () => {
        expect(retryDecision({ verdict: VERDICT, jobs: JOBS([]) })).toMatchObject({ retry: false });
        expect(retryDecision({ verdict: VERDICT, jobs: JOBS([]) }).line).toContain("mac tray: MISSING");
        // Cancelled after it got a runner (a timeout, a human): it ran.
        const jobs = JOBS([]).map(j => (j.name === "mac tray" ? { ...j, conclusion: "cancelled" } : j));
        expect(retryDecision({ verdict: VERDICT, jobs }).retry).toBe(false);
        const crashed = { ...VERDICT, mac: "CRASHED", macCases: { ...PASS4, tray: "CRASHED" } };
        expect(retryDecision({ verdict: crashed, jobs: JOBS([]) }).retry).toBe(false);
        // No job of that name at all: never assumed starved.
        expect(retryDecision({ verdict: VERDICT, jobs: JOBS().filter(j => j.name !== "mac tray") }).retry).toBe(false);
    });
    it("the reading, a guard or the build not passing stops, starved case or not", () => {
        for (const v of [
            { ...VERDICT, macReading: { result: "JUDGE-FAILED" } },
            { ...VERDICT, winReading: { result: "NOT-COVERED" }, win: "NOT-COVERED" },
            { ...VERDICT, macGuard: "FAIL" },
            // Guard MISSING while the cold case ran: a real result.
            { ...VERDICT, macGuard: "MISSING" },
            { ...VERDICT, built: false, mac: "SETUP-FAILED", win: "SETUP-FAILED" }
        ]) expect(retryDecision({ verdict: v, jobs: JOBS() }).retry, JSON.stringify(v)).toBe(false);
    });
    it("nothing to re-run: a pass, no verdict, a host-watch run, a stale attempt, or a non-pass with no starved job", () => {
        expect(retryDecision({ verdict: { ...VERDICT, pass: true, mac: "PASS", macCases: PASS4 }, jobs: JOBS([]) }).retry).toBe(false);
        expect(retryDecision({ verdict: null, jobs: JOBS() }).retry).toBe(false);
        expect(retryDecision({ verdict: { ...VERDICT, watchKey: "stable-mac-0.0.429+0.2.21", oses: ["mac"] }, jobs: JOBS() }).retry).toBe(false);
        expect(retryDecision({ verdict: { ...VERDICT, channel: "canary" }, jobs: JOBS() }).retry).toBe(false);
        expect(retryDecision({ verdict: { ...VERDICT, cases: ["cold"] }, jobs: JOBS() }).retry).toBe(false);
        expect(retryDecision({ verdict: { ...VERDICT, staleAttempt: true }, jobs: JOBS() }).retry).toBe(false);
    });
    it("at most MAX_RERUNS re-runs, then 'could not tell' (never a pass)", () => {
        expect(MAX_RERUNS).toBe(2);
        expect(retryDecision({ verdict: VERDICT, jobs: JOBS(), reruns: 1 }).retry).toBe(true);
        const d = retryDecision({ verdict: VERDICT, jobs: JOBS(), reruns: 2 });
        expect(d.retry).toBe(false);
        expect(d.line).toContain("got no runner after 2 re-run(s): could not tell");
    });
    it("a case that never ran never passes the gate, whatever the re-run decides", () => {
        const want = { installerTree: VERDICT.installerTree, srcTree: VERDICT.srcTree };
        expect(firstStartDecision([{ repo: "r", run: 1, v: VERDICT }], want).ok).toBe(false);
        // Even with pass:true written on it (pass is not trusted alone).
        expect(firstStartDecision([{ repo: "r", run: 1, v: { ...VERDICT, pass: true } }], want).ok).toBe(false);
    });
});

describe("the newest attempt's verdict wins (upload-artifact v4 on a re-run)", () => {
    const art = (id: number, created_at: string, over: Record<string, unknown> = {}) => ({ id, name: "first-start-verdict", created_at, expired: false, ...over });
    const run1 = { id: 5, run_attempt: 1, created_at: "2026-12-22T11:02:17Z", run_started_at: "2026-12-22T11:02:17Z" };
    const run2 = { ...run1, run_attempt: 2, run_started_at: "2026-12-22T11:40:00Z" };
    it("the newest by created_at, never by id (run 51040795670's artifact ids are not in time order)", () => {
        // Real ids and times from run 51040795670: host-reading-mac 17538043849 at 11:03:35 is older by id than subline-build 17540156207 at 11:02:43.
        const older = art(17540156207, "2026-12-22T11:27:29Z"), newer = art(17538043849, "2026-12-22T11:58:00Z");
        expect(newestVerdictArtifact([older, newer], run2)!.art.id).toBe(17538043849);
        expect(newestVerdictArtifact([newer, older], run2)!.art.id).toBe(17538043849);
    });
    it("an expired or other artifact never counts; none: null", () => {
        expect(newestVerdictArtifact([art(1, "2026-12-22T12:00:00Z", { expired: true }), art(2, "2026-12-22T12:00:00Z", { name: "first-start-mac-tray" })], run1)).toBeNull();
        expect(newestVerdictArtifact(undefined, run1)).toBeNull();
    });
    it("attempt 1: its verdict is current", () => {
        expect(newestVerdictArtifact([art(1, "2026-12-22T11:27:29Z")], run1)).toMatchObject({ stale: false, attempt: 1 });
    });
    it("attempt 2 that uploaded its own verdict: current; attempt 2 that left none: stale", () => {
        expect(newestVerdictArtifact([art(1, "2026-12-22T11:27:29Z"), art(2, "2026-12-22T11:55:00Z")], run2)).toMatchObject({ stale: false, attempt: 2 });
        expect(newestVerdictArtifact([art(1, "2026-12-22T11:27:29Z")], run2)).toMatchObject({ stale: true, attempt: 2 });
        // An unreadable date is never taken as current.
        expect(newestVerdictArtifact([art(1, "")], run2)!.stale).toBe(true);
    });
    it("a stale verdict never passes the gate, even an earlier attempt's PASS, and the STOP says why", () => {
        const want = { installerTree: VERDICT.installerTree, srcTree: VERDICT.srcTree };
        const passed = { ...VERDICT, pass: true, mac: "PASS", macCases: PASS4 };
        expect(firstStartDecision([{ repo: "r", run: 5, v: passed }], want).ok).toBe(true);
        const d = firstStartDecision([{ repo: "r", run: 5, v: { ...passed, pass: false, staleAttempt: true, runAttempt: 2 } }], want);
        expect(d.ok).toBe(false);
        expect(d.line).toContain("its newest attempt, 2, left no verdict");
    });
});
