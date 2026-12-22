#!/usr/bin/env node
/**
 * RE-RUN ONLY WHAT NEVER RAN (release-publish.yml step 8). GitHub sometimes
 * gives a macOS case job of discord-update-first-start.yml no runner at all
 * ("The job was not acquired by Runner of type hosted even after multiple
 * attempts"): the job ends "cancelled" with runner_id 0 and no steps, and the
 * verdict counts that case MISSING, so the release stops although nothing
 * failed (runs 51040795670, 51044416021, 51050916531, 2026-12-22).
 *
 *   node scripts/firstStartRetry.mjs --run <run id> --reruns <re-runs done so far>
 *   env: GH_TOKEN, FIRST_START_REPO (or GH_REPO)
 *   exit 0 + a line: re-run the failed jobs of that run (POST .../rerun-failed-jobs);
 *   exit 1 + a line: do not; the release stops with the gate's STOP.
 *
 * A case that never ran NEVER counts as passed: a re-run only gives it its
 * runner; the gate (scripts/releaseGateFirstStart.mjs) then reads the newest
 * attempt's verdict as before. Anything else that is not PASS (a case that ran
 * and failed or left no verdict, the reading, a guard, the build) stops at
 * once, with no re-run.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GATE_CASES, ghApi, isGateRun, readRunVerdict } from "./releaseGateFirstStart.mjs";

/** Re-runs of one first-start run at most (each waits for macOS runners again). */
export const MAX_RERUNS = 3;

/** A job GitHub never gave a runner: cancelled, runner_id 0 (or none), no step ran. */
export const neverStarted = job => !!job && job.conclusion === "cancelled" && !job.runner_id && (job.steps ?? []).length === 0;

/**
 * The decision, pure. `verdict`: the run's newest first-start-verdict.json
 * (readRunVerdict; a stale one carries staleAttempt), or null. `jobs`: the
 * run's jobs, newest execution of each (GET .../jobs?filter=latest).
 * `reruns`: re-runs already done. Re-run only when the verdict is a
 * release-gate verdict that did not pass, the build ran, and EVERY case that
 * is not PASS belongs to a job that never started; the reading must be PASS
 * on both systems and a guard may be missing only when its cold case never
 * started.
 */
export function retryDecision({ verdict, jobs, reruns = 0, max = MAX_RERUNS }) {
    const no = line => ({ retry: false, starved: [], line });
    if (!verdict) return no("no verdict in the run: nothing to re-run");
    if (verdict.staleAttempt === true) return no("the run's newest attempt left no verdict: not re-run again");
    if (verdict.pass === true) return no("the run passed: nothing to re-run");
    if (!isGateRun(verdict)) return no("not a release-gate run (Stable, macOS and Windows, no watch key)");
    if (verdict.built !== true) return no("the code under test did not build: a real failure, not re-run");
    if (!GATE_CASES.every(c => Array.isArray(verdict.cases) && verdict.cases.includes(c))) return no(`the run did not ask for every update path (${GATE_CASES.join(", ")})`);
    const starved = [];
    const ran = [];
    for (const os of ["mac", "win"]) {
        const mine = [];
        for (const c of GATE_CASES) {
            const result = verdict[`${os}Cases`]?.[c];
            if (result === "PASS") continue;
            const job = (jobs ?? []).find(j => j?.name === `${os} ${c}`);
            if (neverStarted(job)) mine.push(c);
            else ran.push(`${os} ${c}: ${result ?? "no result"}${job ? "" : " (no such job)"}`);
        }
        starved.push(...mine.map(c => `${os} ${c}`));
        const reading = verdict[`${os}Reading`]?.result;
        if (reading !== "PASS") ran.push(`${os} reading: ${reading ?? "none"}`);
        const guard = verdict[`${os}Guard`];
        if (guard !== "PASS" && !(guard === "MISSING" && mine.includes("cold"))) ran.push(`${os} guard: ${guard ?? "none"}`);
        if (verdict[os] !== "PASS" && !(verdict[os] === "MISSING" && mine.length > 0)) ran.push(`${os}: ${verdict[os] ?? "none"}`);
    }
    if (ran.length > 0) return no(`a real result, not re-run: ${[...new Set(ran)].join("; ")}`);
    if (starved.length === 0) return no("no case job went without a runner: nothing to re-run");
    if (reruns >= max) return no(`${starved.join(", ")} got no runner after ${reruns} re-run(s): could not tell`);
    return { retry: true, starved, line: `${starved.join(", ")} never got a runner (cancelled, runner 0, no step): re-run ${reruns + 1} of ${max}` };
}

async function main(argv) {
    const arg = name => (argv.indexOf(name) === -1 ? undefined : argv[argv.indexOf(name) + 1]);
    const runId = arg("--run");
    const reruns = Number(arg("--reruns") ?? 0);
    const repo = process.env.FIRST_START_REPO || process.env.GH_REPO;
    const token = process.env.GH_TOKEN;
    const say = (code, line) => { (code === 0 ? console.log : console.error)(`first-start retry: ${line}`); return code; };
    if (!/^\d+$/.test(String(runId)) || !Number.isInteger(reruns) || reruns < 0) return say(1, "usage: --run <id> --reruns <n>");
    if (!repo || !token) return say(1, "GH_TOKEN and FIRST_START_REPO (or GH_REPO) must be set");
    const api = ghApi(token);
    const work = mkdtempSync(join(tmpdir(), "first-start-retry-"));
    try {
        const run = api(`actions/runs/${runId}`, repo);
        if (run.status !== "completed") return say(1, `run ${runId} is ${run.status}, not completed`);
        const jobs = api(`actions/runs/${runId}/jobs?filter=latest&per_page=100`, repo).jobs ?? [];
        const got = readRunVerdict(api, repo, run, work);
        const d = retryDecision({ verdict: got?.v ?? null, jobs, reruns });
        return say(d.retry ? 0 : 1, `run ${runId} (attempt ${run.run_attempt ?? 1}): ${d.line}`);
    } catch (e) {
        return say(1, `could not read run ${runId}: ${String(e?.stderr ?? e?.message ?? e).trim().slice(0, 200)}`);
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(`first-start retry: ${e?.message ?? e}`); process.exit(1); });
}
