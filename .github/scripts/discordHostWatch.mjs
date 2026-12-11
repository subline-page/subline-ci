#!/usr/bin/env node
/**
 * DISCORD HOST WATCH (discord-host-watch.yml): a new Discord app (host)
 * version on Stable, PTB or Canary, macOS or Windows, starts ONE real-update
 * check (discord-update-first-start.yml, that OS only): old = the host before
 * it, new = the newest, Subline must load in the first start of the new one.
 *
 *   node discordHostWatch.mjs [--dry-run]
 *   env: GH_TOKEN (actions read/write), REPO, CODE_REF, WORKFLOW_REF
 *
 * MEMORY: none of its own. A version is "seen" when a run titled
 * "host watch [<channel>-<os>-<version>]" exists (any result, any age within
 * the listing), so a version is never checked twice and a failed check is
 * never retried in a loop.
 *
 * BUDGET (owner 2026-12-04: about 400-500 billed minutes a month, macOS
 * counts 10x, Windows 2x). The billed minutes of the last 30 days are summed
 * from the real jobs of the watch's own runs (titled "host watch [...]") (each job rounded up
 * to a whole minute, times its multiplier). Then:
 *   - Stable: every new host, while the 30-day sum stays under CAP.
 *   - PTB and Canary (early warning): one run per OS per EARLY_GAP_DAYS,
 *     the channel with the newest untested host first (Canary on a tie),
 *     and only while STABLE_RESERVE minutes stay free for Stable.
 *   - At most one dispatch per OS per watch run.
 * Discord's Stable host changes about weekly on macOS and every two weeks on
 * Windows (CDN dates, Oct-Dec 2026); Canary changes several times a day,
 * hence the gap.
 */
const CAP = 420;
const STABLE_RESERVE = 110;
const EARLY_GAP_DAYS = 14;
// Measured 2026-12-04: a macOS run about 4-5 job minutes (x10) plus two Linux minutes; Windows about 8 (x2).
const COST = { mac: 55, win: 18 };
const CHANNELS = ["stable", "canary", "ptb"];
const SYSTEMS = { mac: { platform: "osx", arch: "arm64" }, win: { platform: "win", arch: "x64" } };
const WORKFLOW = "discord-update-first-start.yml";

const dry = process.argv.includes("--dry-run");
const repo = process.env.REPO ?? "surfer05/subline-dev";
const codeRef = process.env.CODE_REF || "next/release-0.2.15";
const workflowRef = process.env.WORKFLOW_REF || "main";
const token = process.env.GH_TOKEN;
if (!token) throw new Error("GH_TOKEN is not set");
const DAY = 86_400_000;
const now = Date.now();

const gh = async (path, init = {}) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(init.headers ?? {}) }
    });
    if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? null : res.json();
};
const cmp = (a, b) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    return 0;
};

// 1. Discord's newest host per channel and OS (one small manifest each).
const hosts = [];
for (const channel of CHANNELS) {
    for (const [os, s] of Object.entries(SYSTEMS)) {
        try {
            const res = await fetch(`https://updates.discord.com/distributions/app/manifests/latest?channel=${channel}&platform=${s.platform}&arch=${s.arch}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const m = await res.json();
            const latest = m.full.host_version.join(".");
            const old = (m.deltas ?? []).map(d => d.host_version.join(".")).sort(cmp).pop() ?? null;
            hosts.push({ channel, os, latest, old, key: `${channel}-${os}-${latest}` });
        } catch (e) {
            hosts.push({ channel, os, latest: null, old: null, key: null, error: String(e?.message ?? e) });
        }
    }
}

// 2. The watch's own runs (titles) and the billed minutes of the last 30 days.
const runs = [];
for (let page = 1; page <= 5; page++) {
    const r = await gh(`actions/workflows/${WORKFLOW}/runs?per_page=100&page=${page}`);
    runs.push(...(r.workflow_runs ?? []));
    if ((r.workflow_runs ?? []).length < 100) break;
}
const titled = key => runs.find(r => (r.display_title ?? "").includes(`[${key}]`));
let billed = 0;
// The watch's own checks only: a check started by hand (a release gate run) is not the watch's budget.
for (const run of runs.filter(r => now - Date.parse(r.created_at) < 30 * DAY && (r.display_title ?? "").startsWith("host watch ["))) {
    const jobs = (await gh(`actions/runs/${run.id}/jobs?per_page=50`)).jobs ?? [];
    for (const j of jobs) {
        if (!j.started_at || j.conclusion === "skipped") continue;
        const end = j.completed_at ? Date.parse(j.completed_at) : now;
        const minutes = Math.max(1, Math.ceil((end - Date.parse(j.started_at)) / 60_000));
        const labels = (j.labels ?? []).join(" ");
        billed += minutes * (/macos/.test(labels) ? 10 : /windows/.test(labels) ? 2 : 1);
    }
}
const lastEarly = os => runs
    .filter(r => /\[(ptb|canary)-/.test(r.display_title ?? "") && (r.display_title ?? "").includes(`-${os}-`))
    .map(r => Date.parse(r.created_at)).sort((a, b) => b - a)[0] ?? 0;

// 3. Decide, at most one dispatch per OS.
const lines = [`Billed minutes of the watch's checks in the last 30 days: ${billed} (cap ${CAP}).`, ""];
const plan = [];
for (const os of Object.keys(SYSTEMS)) {
    const mine = hosts.filter(h => h.os === os);
    for (const h of mine) {
        const seen = h.key ? titled(h.key) : null;
        h.state = h.error ? `manifest unreadable: ${h.error}` : !h.old ? "no previous host in the manifest" : seen ? `checked (run ${seen.id}, ${seen.conclusion ?? seen.status})` : "NEW";
    }
    const stable = mine.find(h => h.channel === "stable" && h.state === "NEW");
    if (stable) {
        if (billed + COST[os] <= CAP) plan.push(stable);
        else stable.state = `NEW, skipped: the 30-day budget is used (${billed} + ${COST[os]} > ${CAP})`;
        continue;
    }
    const early = mine.filter(h => h.channel !== "stable" && h.state === "NEW");
    if (early.length === 0) continue;
    const gapLeft = EARLY_GAP_DAYS * DAY - (now - lastEarly(os));
    if (gapLeft > 0) {
        for (const h of early) h.state = `NEW, waits: one ${os} early-warning run per ${EARLY_GAP_DAYS} days (next in ${Math.ceil(gapLeft / 3_600_000)} h)`;
        continue;
    }
    if (billed + COST[os] + STABLE_RESERVE > CAP) {
        for (const h of early) h.state = `NEW, skipped: the budget keeps ${STABLE_RESERVE} min for Stable (${billed} used)`;
        continue;
    }
    plan.push(early.find(h => h.channel === "canary") ?? early[0]);
    billed += COST[os];
}

for (const h of hosts) lines.push(`- ${h.channel} ${h.os}: newest ${h.latest ?? "?"}, previous ${h.old ?? "?"}: ${plan.includes(h) ? "DISPATCH" : h.state}`);
lines.push("");
for (const h of plan) {
    const inputs = {
        code_ref: codeRef, channel: h.channel, oses: JSON.stringify([h.os]), strict: "false", watch_key: h.key,
        mac_old: h.os === "mac" ? h.old : "0.0.424", mac_base: h.os === "mac" ? "auto" : "none",
        win_old: h.os === "win" ? h.old : "1.0.9270"
    };
    if (dry) {
        lines.push(`DRY RUN: would start ${WORKFLOW} on ${workflowRef} with ${JSON.stringify(inputs)}`);
        continue;
    }
    await gh(`actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: workflowRef, inputs }), headers: { "content-type": "application/json" } });
    lines.push(`Started: host watch [${h.key}] (${h.old} -> ${h.latest}, code ${codeRef}).`);
}
if (plan.length === 0) lines.push("Nothing to start.");
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Discord host watch\n\n${lines.join("\n")}\n`);
}
