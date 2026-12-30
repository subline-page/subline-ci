#!/usr/bin/env node
/**
 * The first Discord start after a real Discord update, for one commit, from
 * start to verdict (compat-candidate.yml: a candidate whose rewrites were
 * repaired; the web boot check does not run the desktop loader that keeps
 * Subline through a Discord update).
 *
 *   node scripts/firstStartRun.mjs --ref SHA [--out FILE]
 *   env: GH_TOKEN (actions: write on GH_REPO), GH_REPO, FIRST_START_REPO (the same repo)
 *
 * A passing run for these trees counts (releaseGateFirstStart.mjs). Else it
 * starts discord-update-first-start.yml, waits, and gives a case that never
 * got a runner another one (firstStartRetry.mjs). The last line says why.
 * Exit 0: passed. 1: a real Discord update left a case, a guard or a system
 * that FAILED: the candidate is wrong. 2: it could not tell (no runner, no
 * verdict, GitHub, a Discord update that did not come): never a verdict on
 * the candidate, never a pass. --out: the run's verdict JSON.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { retryDecision } from "./firstStartRetry.mjs";
import { GATE_CASES, ghApi, readRunVerdict } from "./releaseGateFirstStart.mjs";

const WORKFLOW = "discord-update-first-start.yml";
const MINUTE = 60_000;
/** One attempt of the run, at most (release-publish.yml step 8 waits as long). */
const ATTEMPT_MS = 90 * MINUTE;

/** Does the verdict hold a real failure of the code, or only things that could not be told? */
export function realFailure(v) {
    if (!v || v.staleAttempt === true) return false;
    return ["mac", "win"].some(os => v[`${os}Guard`] === "FAIL" || GATE_CASES.some(c => v[`${os}Cases`]?.[c] === "FAIL"));
}

/**
 * The whole run, with its io injected (tested). io: gate() -> {ok, line};
 * start() ; find() -> {id, status, attempt} | null; run(id) -> the same;
 * verdict(id) -> verdict | null; jobs(id); rerun(id); sleep(ms); now().
 */
export async function firstStart(io) {
    const had = io.gate();
    if (had.ok) return { code: 0, why: had.line, verdict: null };
    const until = async (what, read, done) => {
        const deadline = io.now() + ATTEMPT_MS;
        for (;;) {
            let r = null;
            try { r = read(); } catch { /* GitHub did not answer: asked again */ }
            if (r && done(r)) return r;
            if (io.now() >= deadline) throw new Error(`${what} did not finish within ${ATTEMPT_MS / MINUTE} minutes`);
            await io.sleep(MINUTE);
        }
    };
    try {
        io.start();
        let run = await until("the first-start run", io.find, r => r.status === "completed");
        for (let reruns = 0; ; reruns++) {
            const gate = io.gate();
            const verdict = io.verdict(run.id);
            if (gate.ok) return { code: 0, why: gate.line, verdict };
            const d = retryDecision({ verdict, jobs: io.jobs(run.id), reruns });
            if (!d.retry) return { code: realFailure(verdict) ? 1 : 2, why: `${gate.line} (${d.line})`, verdict };
            await io.sleep(5 * MINUTE);
            const before = run.attempt;
            io.rerun(run.id);
            run = await until(`re-run ${reruns + 1} of the first-start run`, () => io.run(run.id), r => r.status === "completed" && r.attempt > before);
        }
    } catch (e) {
        return { code: 2, why: `the first start after a real Discord update could not be checked: ${String(e?.stderr || e?.message || e).trim().split("\n")[0].slice(0, 300)}`, verdict: null };
    }
}

async function main(argv) {
    const arg = name => (argv.indexOf(name) === -1 ? null : argv[argv.indexOf(name) + 1]);
    const ref = arg("--ref"), repo = process.env.GH_REPO, token = process.env.GH_TOKEN;
    if (!/^[0-9a-f]{40}$/.test(String(ref)) || !repo || !token) { console.error("usage: firstStartRun.mjs --ref <full sha> [--out FILE] (env GH_TOKEN, GH_REPO)"); return 2; }
    const api = ghApi(token);
    const gh = args => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const gateScript = join(fileURLToPath(new URL(".", import.meta.url)), "releaseGateFirstStart.mjs");
    const work = mkdtempSync(join(tmpdir(), "first-start-run-"));
    // Two minutes early: the runner's clock may run ahead of GitHub's.
    const since = new Date(Date.now() - 2 * MINUTE).toISOString();
    const short = r => ({ id: r.id, status: r.status, attempt: r.run_attempt ?? 1 });
    const r = await firstStart({
        gate: () => {
            const p = spawnSync(process.execPath, [gateScript, "--ref", ref], { encoding: "utf8" });
            return { ok: p.status === 0, line: `${p.stdout}${p.stderr}`.split("\n").filter(l => l.includes("first-start gate")).at(-1) ?? "the first-start gate said nothing" };
        },
        start: () => gh(["workflow", "run", WORKFLOW, "-R", repo, "-f", `code_ref=${ref}`, "-f", "channel=stable", "-f", 'oses=["mac","win"]', "-f", "strict=false"]),
        find: () => (api(`actions/workflows/${WORKFLOW}/runs?per_page=40`, repo).workflow_runs ?? [])
            .filter(x => x.display_title === `first start stable ${ref}` && Date.parse(x.created_at) >= Date.parse(since))
            .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).map(short)[0] ?? null,
        run: id => short(api(`actions/runs/${id}`, repo)),
        jobs: id => api(`actions/runs/${id}/jobs?filter=latest&per_page=100`, repo).jobs ?? [],
        verdict: id => readRunVerdict(api, repo, api(`actions/runs/${id}`, repo), work)?.v ?? null,
        rerun: id => gh(["api", "-X", "POST", `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`]),
        sleep: ms => new Promise(done => setTimeout(done, ms)),
        now: () => Date.now()
    });
    rmSync(work, { recursive: true, force: true });
    if (arg("--out") && r.verdict) writeFileSync(arg("--out"), JSON.stringify(r.verdict, null, 2));
    console.log(r.why);
    return r.code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(`firstStartRun: ${e?.message ?? e}`); process.exit(2); });
}
