#!/usr/bin/env node
/**
 * DISCORD HOST WATCH (discord-host-watch.yml, every 15 minutes): every new
 * Discord app (host) version on Stable, PTB or Canary, macOS or Windows, gets
 * a real first-start check (discord-update-first-start.yml, that system, every
 * update path: cold, running, tray, killed, and the model's reading of what
 * the update changed). All new hosts are started at once, in parallel. No
 * budget (owner 2026-12-21: the public CI repo's runners have no minute cap).
 * ONE WAIT: while a release's first-start run (release-publish.yml, titled
 * "first start stable <full sha>") is queued or running, a macOS host is not
 * started yet (DEFERRED, no attempt counted); the next watch run after it
 * starts it. GitHub gave release case jobs no macOS runner on 2026-12-22, and
 * every macOS host check asks for 4 more. Windows hosts start as always.
 *
 *   node discordHostWatch.mjs [--dry-run]
 *   env: GH_TOKEN (actions read/write on this repo), REPO, WORKFLOW_REF,
 *        HARNESS_REF (the dev repo ref of the check's own scripts, default main),
 *        DEV_CHECKOUT (the dev repo checkout with its tags), FEED_URL,
 *        EVENTS_OUT (a file for the relay events of hosts given up on)
 *
 * THE CODE UNDER TEST is the LIVE code: the commit of the dev repo's tag
 * v<version> for the version the update feed serves, and only when that
 * commit's build id is the feed's (scripts/patchCheckReport.mjs liveLine, the
 * same rule as the patch check; scripts/publish-release.sh and
 * release-publish.yml push the tag). No live code found: the watch fails (its
 * workflow tells the relay), it never falls back to a branch.
 *
 * MEMORY: the check runs this repo already has. The key of a check is
 * <channel>-<os>-<host>+<live Subline version>: a new Subline release checks
 * every host that is out again, on every channel and system. A key is
 *   checked   when a run titled "host watch [<key>]" judged it (PASS or FAIL)
 *             AND told the relay: its verdict job uploads the artifact
 *             watch-told-pass or watch-told-fail only after the relay
 *             answered (a FAIL already went to the relay from that job);
 *   running   when such a run is queued or in progress (younger than 6 h);
 *   retried   when its runs all ended without that: cancelled, crashed, the
 *             verdict script or the relay call failed (no watch-told-*), or
 *             the check could not tell (watch-told-unsure: CRASHED,
 *             SETUP-FAILED, JUDGE-FAILED, OTHER-HOST, ...; each told to the
 *             relay as update-unsure-*, an owner-page row, no mail);
 *   given up  after MAX_ATTEMPTS such runs: the relay event
 *             update-blind-<key> (the result repeated: the relay mails it
 *             once), sent on every watch run while the host is the newest
 *             (the relay keeps one row per id), and no more runs, so a broken
 *             check never loops.
 * A manifest with no delta is checked from "auto" (the check finds an older
 * host on Discord's CDN). A manifest that stays unreadable after three tries:
 * the readable hosts are still started, then the watch step FAILS, so the
 * workflow's last step (hostWatchBroken.mjs) tells the relay: one owner-page
 * row a week, and a mail once it repeats for an hour (the run stays green).
 *
 * ORDER OF A CHANGE (docs/RELEASING.md):
 *   1. Deploy the relay (`update-blind-*` events, and `update-unsure-*` as page rows only).
 *   2. Merge into dev `main` and push it to GitHub.
 *   3. Run `sync-subline-ci.sh` (at the repo root) right away.
 *   4. Dispatch one dry run of the host watch and check that it plans every host.
 * Between steps 2 and 3 this script refuses to start checks: the CI repo's
 * first-start workflow is older than it (no watch-told-* memory, no "+" key),
 * so the watch step fails and says so.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { liveLine, NO_CODE_SHA } from "../../scripts/patchCheckReport.mjs";

export const CHANNELS = ["stable", "canary", "ptb"];
export const SYSTEMS = { mac: { platform: "osx", arch: "arm64" }, win: { platform: "win", arch: "x64" } };
export const WORKFLOW = "discord-update-first-start.yml";
export const CASES = ["cold", "running", "tray", "killed"];
export const MAX_ATTEMPTS = 3;
export const RUNNING_MAX_MS = 6 * 3_600_000;

export const cmp = (a, b) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    return 0;
};

/** The newest host of a manifest and the one before it (its newest delta source). */
export function hostsOf(manifest) {
    const latest = manifest.full.host_version.join(".");
    const old = (manifest.deltas ?? []).map(d => d.host_version.join(".")).sort(cmp).pop() ?? null;
    return { latest, old };
}

export const titleOf = key => `host watch [${key}]`;
/** The key of one check: the host and the live Subline version it is checked with. */
export const keyOf = (channel, os, host, liveVersion) => `${channel}-${os}-${host}+${liveVersion}`;
/** The run outcome its verdict job left, from its artifact names (null: none, so not told). */
export const outcomeOf = names => (names.includes("watch-told-fail") ? "fail" : names.includes("watch-told-pass") ? "pass" : names.includes("watch-told-unsure") ? "unsure" : null);

/**
 * Where a key stands, from this repo's runs (any order) and each completed
 * run's outcome (Map run id -> "pass" | "fail" | "unsure" | null).
 */
export function hostStatus(key, runs, outcomes, now = Date.now()) {
    const mine = runs.filter(r => r.display_title === titleOf(key));
    const judged = mine.filter(r => ["pass", "fail"].includes(outcomes.get(r.id)));
    if (judged.length > 0) {
        const run = judged.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
        return { state: "checked", run, outcome: outcomes.get(run.id) };
    }
    const live = mine.find(r => r.status !== "completed" && now - Date.parse(r.created_at) < RUNNING_MAX_MS);
    if (live) return { state: "running", run: live };
    const attempts = mine.length;
    if (attempts >= MAX_ATTEMPTS) return { state: "gave-up", attempts, runs: mine.map(r => r.id), unsure: mine.filter(r => outcomes.get(r.id) === "unsure").length };
    return { state: attempts === 0 ? "new" : "retry", attempt: attempts + 1 };
}

/** A release first-start run (release-publish.yml step 8a) queued or running, younger than RUNNING_MAX_MS since its newest attempt started. */
export const RELEASE_TITLE = /^first start stable [0-9a-f]{40}$/;
export function releaseRunActive(runs, now = Date.now()) {
    return runs.find(r => RELEASE_TITLE.test(r.display_title ?? "") && r.status !== "completed" && now - Date.parse(r.run_started_at ?? r.created_at) < RUNNING_MAX_MS) ?? null;
}

/** The dispatch inputs for one host check (one system, every case, the live code). */
export function inputsFor(h, codeRef, harnessRef) {
    return {
        code_ref: codeRef, channel: h.channel, oses: JSON.stringify([h.os]), strict: "false", watch_key: h.key,
        mac_old: h.os === "mac" ? h.old ?? "auto" : "auto", mac_base: h.os === "mac" ? "auto" : "none",
        win_old: h.os === "win" ? h.old ?? "auto" : "auto",
        cases: JSON.stringify(CASES), harness_ref: harnessRef
    };
}

const CH_NAME = { stable: "Stable", ptb: "PTB", canary: "Canary" };
const relayId = s => s.toLowerCase().replace(/[^a-z0-9.-]/g, "-").slice(0, 80);

/** The relay event for a key whose checks never judged it (no verdict, or "could not tell", MAX_ATTEMPTS times). */
export function gaveUpEvent(h, status, runUrl) {
    return {
        v: 1, kind: "human", track: "update", id: relayId(`update-blind-${h.key}`), target: "main", runUrl,
        reason: [`${CH_NAME[h.channel] ?? h.channel} ${h.os === "mac" ? "macOS" : "Windows"} ${h.old ?? "?"} -> ${h.latest}`,
            `The first-start check of this Discord host with Subline ${h.liveVersion ?? "?"} ran ${status.attempts} times and never judged it (${status.unsure ?? 0} could not tell, the others left no verdict or did not reach the relay; runs ${status.runs.join(", ")}). It is not started again: this host is NOT checked.`].join(" | "),
        gates: [{ name: "Subline in the first start of the new Discord, every update path", ok: false, detail: `not judged after ${status.attempts} runs` }],
        ...(h.channel === "canary" ? { scope: "canary" } : {})
    };
}

/** fetch with tries: a single failed read never decides anything. */
async function fetchTries(url, tries = 3, waitMs = 15_000) {
    let last = null;
    for (let i = 1; i <= tries; i++) {
        try {
            const res = await fetch(url);
            if (res.ok) return res;
            last = new Error(`HTTP ${res.status}`);
        } catch (e) {
            last = e;
        }
        if (i < tries) await new Promise(r => setTimeout(r, waitMs));
    }
    throw last;
}

async function main() {
    const dry = process.argv.includes("--dry-run");
    const repo = process.env.REPO ?? "subline-page/subline-ci";
    const workflowRef = process.env.WORKFLOW_REF || "main";
    const harnessRef = process.env.HARNESS_REF || "main";
    const token = process.env.GH_TOKEN;
    if (!token) throw new Error("GH_TOKEN is not set");
    const gh = async (path, init = {}) => {
        const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(init.headers ?? {}) }
        });
        if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        return res.status === 204 ? null : res.json();
    };

    // 0a. The CI repo's first-start workflow must be the one this script expects
    //     (it uploads watch-told-* and reads the "+" key); an older one would
    //     never count a host as checked and would run every case of every host
    //     again and again.
    const wf = await gh(`contents/.github/workflows/${WORKFLOW}?ref=${encodeURIComponent(workflowRef)}`);
    const wfText = Buffer.from(wf.content ?? "", "base64").toString("utf8");
    if (!wfText.includes("watch-told-") || !wfText.includes('H="${KEY%%+*}"')) {
        throw new Error(`the CI repo's ${WORKFLOW} on ${workflowRef} is older than this watch (no watch-told-* memory or no "+" key): copy ci/public/workflows to the CI repo first, then merge into the dev repo's main`);
    }

    // 0. The live code: the tag of the version the update feed serves.
    const feedUrl = process.env.FEED_URL ?? "https://github.com/subline-page/subline/releases/latest/download/subline-release.json";
    // Three tries: one failed read of the feed is not "the watch is broken".
    const feedRes = await fetchTries(feedUrl).catch(() => null);
    const feedText = feedRes ? await feedRes.text() : "";
    const git = args => execFileSync("git", ["-C", process.env.DEV_CHECKOUT ?? ".", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const { line, why } = liveLine(feedText, git);
    const [, codeRef, liveVersion] = line.split("\t");
    if (!codeRef || codeRef === NO_CODE_SHA) throw new Error(`the live code was not found, so no host can be checked: ${why}`);

    // 1. Discord's newest host per channel and system.
    const hosts = [];
    for (const channel of CHANNELS) {
        for (const [os, s] of Object.entries(SYSTEMS)) {
            try {
                const res = await fetchTries(`https://updates.discord.com/distributions/app/manifests/latest?channel=${channel}&platform=${s.platform}&arch=${s.arch}`);
                const { latest, old } = hostsOf(await res.json());
                hosts.push({ channel, os, latest, old, liveVersion, key: keyOf(channel, os, latest, liveVersion) });
            } catch (e) {
                hosts.push({ channel, os, latest: null, old: null, key: null, error: String(e?.message ?? e) });
            }
        }
    }

    // 2. This repo's check runs, and which of the runs for today's hosts left a verdict.
    const runs = [];
    for (let page = 1; page <= 10; page++) {
        const r = await gh(`actions/workflows/${WORKFLOW}/runs?per_page=100&page=${page}`);
        runs.push(...(r.workflow_runs ?? []));
        if ((r.workflow_runs ?? []).length < 100) break;
    }
    const keys = new Set(hosts.map(h => h.key).filter(Boolean));
    const outcomes = new Map();
    for (const run of runs.filter(r => r.status === "completed" && [...keys].some(k => r.display_title === titleOf(k)))) {
        const arts = (await gh(`actions/runs/${run.id}/artifacts?per_page=100`)).artifacts ?? [];
        outcomes.set(run.id, outcomeOf(arts.map(a => a.name)));
    }

    // 3. Every new host is started, all at once; a host given up on is told once.
    const runUrl = process.env.GITHUB_SERVER_URL ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : "https://github.com/subline-page/subline-ci/actions";
    const lines = [`Live code: Subline ${liveVersion} (${codeRef}). Check scripts: ${harnessRef}. Workflow: ${workflowRef}.`, ""];
    const events = [];
    const plan = [];
    const release = releaseRunActive(runs);
    for (const h of hosts) {
        if (h.error) { h.state = `MANIFEST UNREADABLE after 3 tries: ${h.error} (the watch step fails after starting the others, so the relay hears it)`; continue; }
        const st = hostStatus(h.key, runs, outcomes);
        if (st.state === "checked") h.state = `checked (run ${st.run.id}: ${st.outcome})`;
        else if (st.state === "running") h.state = `being checked (run ${st.run.id}, ${st.run.status})`;
        else if (st.state === "gave-up") { h.state = `GIVEN UP: ${st.attempts} runs never judged it (${st.runs.join(", ")}; told to the relay)`; events.push(gaveUpEvent(h, st, runUrl)); }
        else if (h.os === "mac" && release) h.state = `DEFERRED: release first-start run ${release.id} (${release.status}) needs the macOS runners; the next watch run after it starts this`;
        else { h.state = st.state === "new" ? `NEW${h.old ? "" : " (no delta in the manifest: the check finds the old host)"}` : `RETRY (attempt ${st.attempt} of ${MAX_ATTEMPTS}: earlier runs did not judge it or did not reach the relay)`; plan.push(h); }
    }
    for (const h of hosts) lines.push(`- ${h.channel} ${h.os}: newest ${h.latest ?? "?"}, previous ${h.old ?? "?"}: ${plan.includes(h) ? `DISPATCH (${h.state})` : h.state}`);
    lines.push("");
    await Promise.all(plan.map(async h => {
        const inputs = inputsFor(h, codeRef, harnessRef);
        if (dry) { lines.push(`DRY RUN: would start ${WORKFLOW} on ${workflowRef} with ${JSON.stringify(inputs)}`); return; }
        await gh(`actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: workflowRef, inputs }), headers: { "content-type": "application/json" } });
        lines.push(`Started: ${titleOf(h.key)} (${h.old} -> ${h.latest}, every case, live code ${liveVersion}).`);
    }));
    if (plan.length === 0) lines.push("Nothing to start.");
    if (events.length) lines.push(`${events.length} relay event(s) (given up, or a manifest unreadable): ${dry ? "a dry run tells nothing" : "told to the relay"}.`);
    if (process.env.EVENTS_OUT && !dry) writeFileSync(process.env.EVENTS_OUT, events.map(e => JSON.stringify(e) + "\n").join(""));
    console.log(lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Discord host watch\n\n${lines.join("\n")}\n`);
    const unreadable = hosts.filter(h => h.error);
    if (unreadable.length > 0) {
        console.error(`::error::Discord's manifest could not be read for ${unreadable.map(h => `${h.channel} ${h.os}`).join(", ")}: a new host there is not seen.`);
        process.exitCode = 1;
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
