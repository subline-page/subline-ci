#!/usr/bin/env node
/**
 * RELEASE GATE: a release ships only code that passed a real Discord update on
 * macOS AND Windows with Subline in the first start of the new Discord
 * (ci/public/workflows/discord-update-first-start.yml, owner rule 2026-12-04).
 *
 *   node scripts/releaseGateFirstStart.mjs [--ref SHA]   (from the dev checkout)
 *
 * Reads the newest first-start-verdict artifacts and looks for one whose
 * tested installer/ and src/ trees equal the trees of --ref (default HEAD):
 * the code that ships (the helper, the patcher and the mod). Exit 0 with
 * "first-start gate: PASS" only when that verdict passed on both systems, on
 * Stable. Since 0.2.15 the guard must also have repaired a real update and a
 * fresh Discord install on both systems (macGuard, winGuard). A verdict for
 * other trees never counts. The NEWEST verdict for these trees decides: a red
 * or "could not tell" one newer than a pass is named in the STOP.
 *
 * RE-RUN ATTEMPTS (release-publish.yml re-runs the case jobs that never got a
 * runner, scripts/firstStartRetry.mjs): a run can then hold one
 * first-start-verdict per attempt (actions/toolkit#1592: re-runs keep
 * artifacts of the same name; the workflow uploads with overwrite: true, so
 * normally only the newest is left). The newest artifact by created_at is
 * read, never by id (artifact ids of one run are not in time order). When the
 * run's newest attempt left no verdict of its own (the newest one is older
 * than that attempt's start), the run counts as NOT passed for its trees: an
 * earlier attempt's verdict never speaks for a later one.
 *
 * Used by scripts/publish-release.sh (the owner's Mac) and by
 * ci/public/workflows/release-publish.yml (a release whose app does not
 * change; there FIRST_START_REPO is the CI repo itself and its own token reads it).
 * A token from GH_TOKEN, else `gh auth token`. Never prints it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKFLOW = "discord-update-first-start.yml";

/**
 * The gate's decision, pure. `verdicts`: first-start-verdict.json contents,
 * each with the repo and run it came from and `at` (the run's created_at).
 * Only RELEASE-GATE runs count: no watchKey (a host-watch run, discordHostWatch.mjs,
 * checks one system, often on PTB or Canary, and its pass is always false),
 * channel stable, and both mac and win in oses. Of those, the NEWEST verdict
 * for exactly these trees decides: a newer red beats an older pass. PASS
 * needs it to have passed on both systems with both guards. A verdict marked
 * staleAttempt (readRunVerdict) never passes.
 */
/** Every update path passed on both systems (since 0.2.19: a verdict without the cases, or with fewer, never passes). */
export const GATE_CASES = ["cold", "running", "tray", "killed"];
export const everyCase = v => GATE_CASES.every(c => Array.isArray(v?.cases) && v.cases.includes(c) && v.macCases?.[c] === "PASS" && v.winCases?.[c] === "PASS");
export const isGateRun = v => !!v && !v.watchKey && v.channel === "stable" && Array.isArray(v.oses) && v.oses.includes("mac") && v.oses.includes("win");
export function firstStartDecision(verdicts, want) {
    const mine = verdicts.filter(({ v }) => isGateRun(v) && v.installerTree === want.installerTree && v.srcTree === want.srcTree)
        .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    if (mine.length === 0) return { ok: false, line: `first-start gate: STOP: no passing run of ${WORKFLOW} for this code (installer ${want.installerTree.slice(0, 10)}, src ${want.srcTree.slice(0, 10)})` };
    const { repo, run, v } = mine[0];
    if (v.staleAttempt !== true && v.pass === true && v.channel === "stable" && v.mac === "PASS" && v.win === "PASS" && v.macGuard === "PASS" && v.winGuard === "PASS" && everyCase(v)) {
        return { ok: true, line: `first-start gate: PASS (${repo} run ${run}, tested ${v.sha}; macOS ${v.macDetail?.from} -> ${v.macDetail?.to}, Windows ${v.winDetail?.from} -> ${v.winDetail?.to})` };
    }
    return { ok: false, line: `first-start gate: STOP: ${repo} run ${run} (the newest for this code) tested it and did not pass${v.staleAttempt === true ? ` (its newest attempt, ${v.runAttempt ?? "?"}, left no verdict; the one read is from an earlier attempt)` : ""}: ${v.channel ?? "?"}, macOS ${v.mac} (guard ${v.macGuard ?? "not run"}), Windows ${v.win} (guard ${v.winGuard ?? "not run"})${everyCase(v) ? "" : `; every update path (${GATE_CASES.join(", ")}) must pass on both systems: macOS ${JSON.stringify(v.macCases ?? null)}, Windows ${JSON.stringify(v.winCases ?? null)}`}` };
}

export const VERDICT_ARTIFACT = "first-start-verdict";

/**
 * The verdict artifact of one run (REST artifact objects, run object), pure:
 * the newest by created_at (the id breaks ties only), and whether it is stale,
 * i.e. older than the start of the run's newest attempt (run_started_at
 * resets on a re-run). null when the run has none.
 */
export function newestVerdictArtifact(artifacts, run) {
    const all = (artifacts ?? []).filter(a => a?.name === VERDICT_ARTIFACT && !a.expired)
        .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) || Number(b.id) - Number(a.id));
    if (all.length === 0) return null;
    const art = all[0];
    const attempt = Number(run?.run_attempt ?? 1);
    const stale = attempt > 1 && !!run?.run_started_at && !(Date.parse(art.created_at ?? "") >= Date.parse(run.run_started_at));
    return { art, stale, attempt };
}

/** GitHub REST through curl (it follows the system proxy); the token goes in on stdin (-H @-), never on the command line. */
export function ghApi(token) {
    return (path, repo, raw = false) => {
        const body = execFileSync("curl", ["-sSfL", "--retry", "2", "-H", "@-", "-H", "Accept: application/vnd.github+json", `https://api.github.com/repos/${repo}/${path}`],
            { input: `Authorization: Bearer ${token}\n`, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
        return raw ? body : JSON.parse(body.toString("utf8"));
    };
}

/**
 * One run's verdict: { at, v } or null (no verdict artifact). A stale one
 * (the run's newest attempt left none) comes back with pass false,
 * staleAttempt true and that attempt's number, dated at the attempt's start.
 */
export function readRunVerdict(api, repo, run, work) {
    const found = newestVerdictArtifact(api(`actions/runs/${run.id}/artifacts?per_page=100`, repo).artifacts, run);
    if (!found) return null;
    const zip = join(work, `${run.id}-${found.art.id}.zip`);
    writeFileSync(zip, api(`actions/artifacts/${found.art.id}/zip`, repo, true));
    const v = JSON.parse(execFileSync("unzip", ["-p", zip, "first-start-verdict.json"], { encoding: "utf8" }));
    if (found.stale) return { at: run.run_started_at, v: { ...v, pass: false, staleAttempt: true, runAttempt: found.attempt } };
    return { at: found.art.created_at ?? run.created_at, v };
}

async function main(argv) {
    const dev = resolve(fileURLToPath(new URL("..", import.meta.url)));
    const refArg = argv.indexOf("--ref") === -1 ? "HEAD" : argv[argv.indexOf("--ref") + 1];
    // The public CI repo first (free runners since 2026-12-11), then the private one.
    const REPOS = process.env.FIRST_START_REPO ? [process.env.FIRST_START_REPO]
        : process.env.DEV_REPO ? [process.env.DEV_REPO] : ["subline-page/subline-ci", "surfer05/subline-dev"];
    const git = args => execFileSync("git", ["-C", dev, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const stop = why => { console.error(`first-start gate: STOP: ${why}`); return 1; };
    let want;
    try {
        want = { installerTree: git(["rev-parse", `${refArg}:installer`]), srcTree: git(["rev-parse", `${refArg}:src`]) };
    } catch {
        return stop(`${refArg} is not a commit of this checkout`);
    }
    let token = process.env.GH_TOKEN;
    if (!token) {
        try { token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim(); } catch { return stop("no GitHub token (set GH_TOKEN or log in with gh)"); }
    }
    const api = ghApi(token);
    const work = mkdtempSync(join(tmpdir(), "first-start-gate-"));
    const verdicts = [];
    try {
        for (const repo of REPOS) {
            let runs;
            try { runs = api(`actions/workflows/${WORKFLOW}/runs?status=completed&per_page=30`, repo).workflow_runs ?? []; } catch (cause) {
                return stop(`GitHub API (${repo}): ${String(cause?.stderr ?? cause?.message ?? cause).trim().slice(0, 200)}`);
            }
            for (const run of runs) {
                try {
                    // The newest attempt's verdict (newestVerdictArtifact), dated when it was made.
                    const got = readRunVerdict(api, repo, run, work);
                    if (got) verdicts.push({ repo, run: run.id, ...got });
                } catch { /* an unreadable artifact counts as none */ }
            }
        }
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
    // Every repo read first: the newest verdict for these trees, wherever it ran, decides.
    const d = firstStartDecision(verdicts, want);
    if (d.ok) { console.log(d.line); return 0; }
    console.error(`${d.line}. Run it: gh workflow run ${WORKFLOW} -R ${REPOS[0]} -f code_ref=${git(["rev-parse", refArg])}`);
    return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(`first-start gate: STOP: ${e?.message ?? e}`); process.exit(1); });
}
