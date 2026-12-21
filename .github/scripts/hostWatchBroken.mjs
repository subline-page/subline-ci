#!/usr/bin/env node
/**
 * The relay event for a Discord host watch run that could not look
 * (discord-host-watch.yml, its last step). Owner rule 2026-12-05: mail only
 * for real harm. One failed run (the update feed or GitHub did not answer
 * three tries) is an owner-page row, never a mail: update-unsure-watch-<week>.
 * When the watch could not look in this run AND in the runs before it, for an
 * hour and more (REPEATS runs in a row, 15 minutes apart), new Discord
 * versions go unchecked: update-blind-watch-<day> (the relay mails it once).
 *
 *   node hostWatchBroken.mjs   env: GH_TOKEN, REPO, RUN_URL, GITHUB_RUN_ID
 */
import { fileURLToPath } from "node:url";

export const REPEATS = 4;
export const STEP = "Look for new Discord hosts and start their checks";

/**
 * failedBefore: for the runs before this one, newest first, whether the
 * watch's own step failed (true), passed (false) or is unknown (null).
 */
export function brokenEvent(failedBefore, now, runUrl, history = true) {
    const d = new Date(now);
    const week = Math.floor((d - new Date(Date.UTC(d.getUTCFullYear(), 0, 1))) / 604800000);
    const firstOk = failedBefore.findIndex(f => f !== true);
    const streak = 1 + (firstOk === -1 ? failedBefore.length : firstOk);
    const blind = streak >= REPEATS;
    return {
        v: 1, kind: "human", track: "update", target: "main", runUrl,
        id: blind ? `update-blind-watch-${d.toISOString().slice(0, 10)}` : `update-unsure-watch-${d.getUTCFullYear()}-w${week}`,
        reason: blind
            ? `the host watch itself | The Discord host watch could not look ${streak} runs in a row (about ${streak * 15} minutes): new Discord versions are NOT being checked. See the run.`
            : `the host watch itself | A Discord host watch run could not look everywhere (the update feed, a Discord manifest or GitHub did not answer${history ? "" : "; the earlier runs could not be read either"}). The next run, 15 minutes later, looks again. See the run.`,
        gates: [{ name: "The Discord host watch looked", ok: false, detail: `${streak} run(s) in a row could not look` }]
    };
}

async function main() {
    const repo = process.env.REPO ?? "subline-page/subline-ci";
    const token = process.env.GH_TOKEN;
    const gh = async path => {
        const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" } });
        if (!res.ok) throw new Error(`GitHub ${path}: HTTP ${res.status}`);
        return res.json();
    };
    const failedBefore = [];
    let history = false;
    // GitHub's API with tries: one failed read never decides.
    for (let attempt = 1; attempt <= 4 && !history; attempt++) {
        failedBefore.length = 0;
        try {
            const runs = ((await gh("actions/workflows/discord-host-watch.yml/runs?per_page=10")).workflow_runs ?? [])
                .filter(r => String(r.id) !== String(process.env.GITHUB_RUN_ID) && r.status === "completed");
            for (const r of runs.slice(0, REPEATS)) {
                const jobs = (await gh(`actions/runs/${r.id}/jobs`)).jobs ?? [];
                const step = jobs.flatMap(j => j.steps ?? []).find(s => s.name === STEP);
                failedBefore.push(step ? step.conclusion === "failure" : null);
            }
            history = true;
        } catch {
            if (attempt < 4) await new Promise(r => setTimeout(r, 20_000));
        }
    }
    // GitHub's API down for over a minute: the earlier runs cannot be read, so
    // this run is told as one (a page row). A long outage stops the watch from
    // reading Discord's hosts' runs too; it shows on the owner page each week.
    process.stdout.write(JSON.stringify(brokenEvent(failedBefore, Date.now(), process.env.RUN_URL, history)) + "\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
