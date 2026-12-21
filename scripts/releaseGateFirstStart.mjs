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
 * needs it to have passed on both systems with both guards.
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
    if (v.pass === true && v.channel === "stable" && v.mac === "PASS" && v.win === "PASS" && v.macGuard === "PASS" && v.winGuard === "PASS" && everyCase(v)) {
        return { ok: true, line: `first-start gate: PASS (${repo} run ${run}, tested ${v.sha}; macOS ${v.macDetail?.from} -> ${v.macDetail?.to}, Windows ${v.winDetail?.from} -> ${v.winDetail?.to})` };
    }
    return { ok: false, line: `first-start gate: STOP: ${repo} run ${run} (the newest for this code) tested it and did not pass: ${v.channel ?? "?"}, macOS ${v.mac} (guard ${v.macGuard ?? "not run"}), Windows ${v.win} (guard ${v.winGuard ?? "not run"})${everyCase(v) ? "" : `; every update path (${GATE_CASES.join(", ")}) must pass on both systems: macOS ${JSON.stringify(v.macCases ?? null)}, Windows ${JSON.stringify(v.winCases ?? null)}`}` };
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
    // curl, not fetch: it follows the system proxy, and the token goes in on
    // stdin (-H @-), never on the command line.
    const api = (path, repo, raw = false) => {
        const body = execFileSync("curl", ["-sSfL", "--retry", "2", "-H", "@-", "-H", "Accept: application/vnd.github+json", `https://api.github.com/repos/${repo}/${path}`],
            { input: `Authorization: Bearer ${token}\n`, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
        return raw ? body : JSON.parse(body.toString("utf8"));
    };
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
                    const art = (api(`actions/runs/${run.id}/artifacts`, repo).artifacts ?? []).find(a => a.name === "first-start-verdict" && !a.expired);
                    if (!art) continue;
                    const zip = join(work, `${run.id}.zip`);
                    writeFileSync(zip, api(`actions/artifacts/${art.id}/zip`, repo, true));
                    verdicts.push({ repo, run: run.id, at: run.created_at, v: JSON.parse(execFileSync("unzip", ["-p", zip, "first-start-verdict.json"], { encoding: "utf8" })) });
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
