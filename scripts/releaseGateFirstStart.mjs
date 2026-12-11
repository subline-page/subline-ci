#!/usr/bin/env node
/**
 * RELEASE GATE: a release ships only code that passed a real Discord update on
 * macOS AND Windows with Subline in the first start of the new Discord
 * (.github/workflows/discord-update-first-start.yml, owner rule 2026-12-04).
 *
 *   node scripts/releaseGateFirstStart.mjs            (from the dev checkout)
 *
 * Reads the newest first-start-verdict artifacts of surfer05/subline-dev and
 * looks for one whose tested installer/ and src/ trees equal THIS checkout's
 * (the code that ships: the helper, the patcher and the mod). Exit 0 with
 * "first-start gate: PASS" only when that verdict passed on both systems.
 * Since 0.2.15 the guard must also have repaired a real update and a fresh
 * Discord install on both systems (macGuard, winGuard).
 * A token from GH_TOKEN, else `gh auth token`. Never prints it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The public CI repo first (free runners since 2026-12-11), then the private one.
const REPOS = process.env.DEV_REPO ? [process.env.DEV_REPO] : ["subline-page/subline-ci", "surfer05/subline-dev"];
const REPO = REPOS[REPOS.length - 1];
const WORKFLOW = "discord-update-first-start.yml";
const dev = resolve(new URL("..", import.meta.url).pathname);
const git = args => execFileSync("git", ["-C", dev, ...args], { encoding: "utf8" }).trim();
const stop = why => {
    console.error(`first-start gate: STOP: ${why}`);
    process.exit(1);
};

const want = { installerTree: git(["rev-parse", "HEAD:installer"]), srcTree: git(["rev-parse", "HEAD:src"]) };
let token = process.env.GH_TOKEN;
if (!token) {
    try {
        token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
    } catch {
        stop("no GitHub token (set GH_TOKEN or log in with gh)");
    }
}
// curl, not fetch: it follows the system proxy, and the token goes in on
// stdin (-H @-), never on the command line.
const api = async (path, raw = false, repo = REPO) => {
    let body;
    try {
        body = execFileSync("curl", ["-sSfL", "--retry", "2", "-H", "@-", "-H", "Accept: application/vnd.github+json", `https://api.github.com/repos/${repo}/${path}`],
            { input: `Authorization: Bearer ${token}\n`, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
    } catch (cause) {
        stop(`GitHub API ${path}: ${String(cause?.stderr ?? cause?.message ?? cause).trim().slice(0, 200)}`);
    }
    return raw ? body : JSON.parse(body.toString("utf8"));
};

const work = mkdtempSync(join(tmpdir(), "first-start-gate-"));
let failed = null;
try {
    for (const repo of REPOS) for (const run of (await api(`actions/workflows/${WORKFLOW}/runs?status=completed&per_page=30`, false, repo)).workflow_runs ?? []) {
        const arts = (await api(`actions/runs/${run.id}/artifacts`, false, repo)).artifacts ?? [];
        const art = arts.find(a => a.name === "first-start-verdict" && !a.expired);
        if (!art) continue;
        const zip = join(work, `${run.id}.zip`);
        writeFileSync(zip, await api(`actions/artifacts/${art.id}/zip`, true, repo));
        const json = execFileSync("unzip", ["-p", zip, "first-start-verdict.json"], { encoding: "utf8" });
        const v = JSON.parse(json);
        if (v.installerTree !== want.installerTree || v.srcTree !== want.srcTree) continue;
        if (v.pass === true && v.mac === "PASS" && v.win === "PASS" && v.macGuard === "PASS" && v.winGuard === "PASS") {
            console.log(`first-start gate: PASS (${repo} run ${run.id}, tested ${v.sha}; macOS ${v.macDetail?.from} -> ${v.macDetail?.to}, Windows ${v.winDetail?.from} -> ${v.winDetail?.to})`);
            process.exit(0);
        }
        failed ??= `${repo} run ${run.id} tested this code and did not pass: macOS ${v.mac} (guard ${v.macGuard ?? "not run"}), Windows ${v.win} (guard ${v.winGuard ?? "not run"})`;
    }
} finally {
    rmSync(work, { recursive: true, force: true });
}
stop(failed ?? `no passing run of ${WORKFLOW} for this code (installer ${want.installerTree.slice(0, 10)}, src ${want.srcTree.slice(0, 10)}). Push this commit and run it: gh workflow run ${WORKFLOW} -R ${REPOS[0]} -f code_ref=${git(["rev-parse", "HEAD"])}`);
