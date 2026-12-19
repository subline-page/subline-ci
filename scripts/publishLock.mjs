#!/usr/bin/env node
/**
 * ONE PUBLISH AT A TIME, NONE DROPPED, AND A RELEASE NEVER HOLDS BACK AN
 * AUTOFIX (2026-12-19). patch-fix-publish.yml and release-publish.yml both
 * publish a release of subline-page/subline. A GitHub concurrency group would
 * serialize them, but GitHub keeps only ONE pending run per group and cancels
 * the older pending one without a word. So neither has one; the job that
 * publishes takes this lock in its step named LOCK_STEP, right after the
 * checkout:
 *   - patch-fix-publish.yml: its only job (a drill does not take the lock);
 *   - release-publish.yml: its job "publish" only. Its job "check" (the build,
 *     the tests, the boot check, the desktop first-start run) holds nothing,
 *     so an autofix that arrives while a release is checked goes at once.
 *
 * Who waits for whom, from the jobs API (never the run's created_at: a
 * GitHub "Re-run" keeps that but gets new jobs):
 *   - a running job whose lock step passed HOLDS the lock: everyone waits;
 *   - a running job whose lock step is running waits too; of two such jobs
 *     the one that started first (started_at, then job id: one total order)
 *     goes first, so two jobs never wait for each other;
 *   - a queued job, a finished job, a job before its lock step (checkout,
 *     setup), a lock step that failed or was skipped (a drill, a dry run):
 *     no one waits for it.
 * "No one to wait for" is believed only when a second look 60 s later says
 * the same. During that minute this job's lock step is still running, so
 * every other job sees it as waiting, never as holding: a job the jobs API
 * listed late (it lags by seconds) is seen in the second look, and of two
 * such jobs only the one that started first goes. The lock step ends (and
 * the first public step can start) only after that second look.
 * A lock that gives up FAILS its step for real (no step continue-on-error,
 * the job's continue-on-error keeps the run green): its conclusion is
 * "failure", so a stopped lock never looks held; its job then ends at once.
 *
 *   node scripts/publishLock.mjs [--max-minutes N]
 *
 * Environment: GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN (actions: read).
 * Looks every 60 s (2 requests, plus one per running publish run: far below
 * the token's 1000 an hour). A GitHub API error, or this run missing from
 * the list, is retried with a growing pause (up to 5 min) until N minutes
 * (default 60) have passed. Prints one line per wait and "lock: go" (exit 0),
 * or "lock: STOP: ..." (exit 1). Never prints the token.
 *
 * BUSY OR BROKEN (review of 61e8444). A STOP because another publish run still
 * held the lock after N minutes is BUSY: nothing is wrong, the relay starts the
 * fix again later (publish-busy). It is followed by the line "lock: busy". Every
 * other STOP is BROKEN and has no such line: the runs could not be read for N
 * minutes, this run never showed up in the list, the environment is missing,
 * or the script crashed. A broken lock never gets better by waiting, so the
 * workflow reports it as publish-failed (one mail, no retry loop).
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PUBLISH_WORKFLOWS = ["patch-fix-publish.yml", "release-publish.yml"];
/** The step that takes the lock: the same name in both workflows (tests/releasePublish.test.ts). */
export const LOCK_STEP = "One publish at a time (waits for earlier publish runs)";
const ACTIVE_RUN = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

/** Total order of waiting jobs: started first, then the lower job id. */
const before = (a, b) => (a.started_at < b.started_at) || (a.started_at === b.started_at && a.job < b.job);

/**
 * The lock jobs `me` must wait for, pure. Each entry: { run, job, status,
 * started_at, lock: { status, conclusion } } (the job's lock step).
 */
export function blockers(jobs, me) {
    return jobs.filter(j => j.run !== me.run && j.status === "in_progress" && j.started_at && (
        (j.lock.status === "completed" && j.lock.conclusion === "success")   // holds it
        || (j.lock.status === "in_progress" && before(j, me))));             // waits for it, ahead of me
}

const label = j => `${j.workflow ?? "run"} ${j.run}`;

/**
 * Wait until no one is left to wait for. `list()` returns the lock jobs of
 * every active publish run (this run's included). Injectable clock for the tests.
 */
export async function acquire({ list, meRun, maxMs = 60 * 60_000, everyMs = 60_000, settleMs = 60_000, maxPauseMs = 5 * 60_000,
    sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now(), log = console.log }) {
    const start = now();
    let pause = everyMs, settled = false, problem = null, waitingFor = [];
    for (;;) {
        let jobs = null;
        try { jobs = await list(); } catch (e) { problem = `the publish lock could not read the runs (${String(e?.message ?? e).slice(0, 120)})`; }
        const me = jobs?.find(j => j.run === meRun);
        if (jobs && !me) problem = `this run (${meRun}) is not in the list of publish runs yet`;
        if (jobs && me) {
            problem = null; pause = everyMs;
            waitingFor = blockers(jobs, me);
            if (waitingFor.length === 0) {
                if (settled) return { ok: true, why: null };
                settled = true;
                await sleep(settleMs);
                continue;
            }
            settled = false;
            log(`lock: waiting for ${waitingFor.map(j => `${label(j)} (${j.lock.status === "completed" ? "publishing" : "waiting"})`).join(", ")}`);
        } else {
            settled = false;
            log(`lock: ${problem}; trying again in ${Math.round(pause / 1000)} s`);
        }
        const mins = Math.round(maxMs / 60_000);
        if (now() - start >= maxMs) {
            if (problem) return { ok: false, busy: false, why: `${problem}, for ${mins} minutes. Nothing was published; dispatch again.` };
            return { ok: false, busy: true, why: `another publish run is still running after ${mins} minutes (${waitingFor.map(label).join(", ")}). Nothing was published; dispatch again.` };
        }
        await sleep(pause);
        if (problem) pause = Math.min(pause * 2, maxPauseMs);
    }
}

async function main(argv) {
    const i = argv.indexOf("--max-minutes");
    const maxMs = (i === -1 ? 60 : Number(argv[i + 1])) * 60_000;
    const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GH_TOKEN: token } = process.env;
    if (!repo || !id || !token || !Number.isFinite(maxMs)) { console.log("lock: STOP: GITHUB_REPOSITORY, GITHUB_RUN_ID and GH_TOKEN are needed"); return 1; }
    const meRun = Number(id);
    const get = async path => {
        const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
        if (res.status === 404) return null;   // that workflow is not in this repo (yet)
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${path.split("?")[0]}`);
        return res.json();
    };
    const list = async () => {
        const out = [];
        for (const wf of PUBLISH_WORKFLOWS) {
            const runs = (await get(`actions/workflows/${wf}/runs?per_page=30`))?.workflow_runs ?? [];
            for (const run of runs) {
                if (!ACTIVE_RUN.has(run.status) && run.id !== meRun) continue;
                // The latest attempt's jobs: a "Re-run" gets new ones.
                for (const job of (await get(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`))?.jobs ?? []) {
                    const step = (job.steps ?? []).find(s => s.name === LOCK_STEP);
                    if (step) out.push({ workflow: wf, run: run.id, job: job.id, status: job.status, started_at: job.started_at, lock: { status: step.status, conclusion: step.conclusion } });
                }
            }
        }
        return out;
    };
    const r = await acquire({ list, meRun, maxMs });
    console.log(r.ok ? "lock: go" : `lock: STOP: ${r.why}`);
    if (!r.ok && r.busy) console.log("lock: busy");
    return r.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.log(`lock: STOP: ${e?.message ?? e}`); process.exit(1); });
}
