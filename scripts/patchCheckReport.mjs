#!/usr/bin/env node
/**
 * The patch check's results, per branch and channel, turned into:
 *   - one Markdown report: the job summary, and the body of the "Discord
 *     patch check failing" issue (.github/workflows/patch-check.yml);
 *   - the JSON report the workflow POSTs to the relay (POST /v1/watch/report,
 *     exactly the shape relay/src/watch.ts validateCheckReport accepts);
 *   - the verdict on the relay's answer (its 5-minute timer is alive).
 *
 * Input: a directory holding
 *   branches.tsv            one `<name>\t<sha>[\t<version>]` line per checked
 *                           branch: main, and "live" (the code of the version
 *                           the update feed serves, written by --live)
 *   <branch>/<ch>.json      stdout of `checkPatches.mjs --channel <ch> --json`
 *   <branch>/<ch>.err       its stderr
 *   <branch>/<ch>.code      its exit code
 * A channel FAILS when its exit code is not 0: 1 means an active patch no
 * longer applies, 2 (or a missing code: the branch did not build) means the
 * check itself could not run. Both need the owner.
 *
 * ONE EMAIL PER NEW PROBLEM. GitHub emails the owner for every failed run,
 * and the relay dispatches up to about 14 runs a day. So the job fails only
 * when a problem is new to the open issue: the report ends with a signature
 * (an HTML comment) of what is failing, per branch and channel, and --seen
 * passes the issue's text from before this run. See signatureOf and verdict.
 *
 * Usage:
 *   node scripts/patchCheckReport.mjs --dir DIR --channels LIST [--seen FILE] [--out FILE] [--new-out FILE] [--failing-out FILE]
 *       (--new-out: the groups new to the record; --failing-out: the groups
 *       still failing, carried ones too, for the daily retry.)
 *       Markdown report to FILE (or stdout). Exit 0 when nothing is failing
 *       (close the issue), 3 when failing but nothing is new to the issue
 *       (update it quietly), 4 when something is new (update it and fail
 *       the job), 1 when the report cannot be made.
 *   node scripts/patchCheckReport.mjs --dir DIR --channels LIST --relay-payload FILE
 *       The relay report, from GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT,
 *       GITHUB_EVENT_NAME and DISPATCH_ID. Exit 1 when it cannot be built.
 *   node scripts/patchCheckReport.mjs --relay-answer FILE
 *       Exit 0 when the relay took the report and its timer is fresh.
 *   node scripts/patchCheckReport.mjs --channels LIST
 *       Prints the valid channels, space separated; exit 1 on a bad list.
 *   node scripts/patchCheckReport.mjs --list-branches DIR
 *       Prints the branches of DIR/branches.tsv to check, `<name>\t<sha>`
 *       one per line, in order (the same list the report reads).
 *   node scripts/patchCheckReport.mjs --live DIR
 *       Adds "live" to DIR/branches.tsv: the commit tagged v<version> here,
 *       for the version DIR/feed.json (the update feed's manifest) names,
 *       when that commit's build id is the feed's. Otherwise a line with
 *       NO_CODE_SHA and the reason in DIR/live-why.txt: the check then
 *       reports "check could not run" for live. Always exit 0.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHANNELS = ["stable", "ptb", "canary"];
export const ISSUE_TITLE = "Discord patch check failing";

/* The relay's limits (relay/src/watch.ts). Held equal by relay/test/workflow-report.test.ts. */
const BRANCH_RE = /^(main|live|release-[\w.-]{1,40})$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** The SHA of a "live" line whose code was not found (--live): never built, reported as "check could not run". */
export const NO_CODE_SHA = "0".repeat(40);
const PLUGIN_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const FEATURE_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const MAX_BRANCHES = 10;
export const MAX_SENT_ROWS = 50;
const MAX_ROW_FEATURES = 8;
const MAX_TEXT = 200;

function readOr(path, fallback) {
    try { return existsSync(path) ? readFileSync(path, "utf8") : fallback; } catch { return fallback; }
}

/** The channels input: known names only, deduplicated, in stable, ptb, canary order. Null when empty or any name is unknown. */
export function parseChannels(text) {
    // Commas or spaces: the "Choose the channels" step prints the list space
    // separated, and every later step passes that back here.
    const names = String(text ?? "").split(/[\s,]+/).filter(Boolean);
    if (names.length === 0 || names.some(n => !CHANNELS.includes(n))) return null;
    return CHANNELS.filter(c => names.includes(c));
}

/**
 * branches.tsv: valid names with a full SHA only (the relay refuses the whole
 * report otherwise), main first, then live, then any release branches newest
 * first, at most MAX_BRANCHES (the oldest release branches are dropped). A
 * version (third column) is kept when valid.
 */
export function readBranches(dir) {
    const out = [];
    for (const line of readOr(join(dir, "branches.tsv"), "").split("\n")) {
        const [name, sha, version] = line.trim().split("\t");
        if (!name || !BRANCH_RE.test(name) || !SHA_RE.test(sha ?? "")) continue;
        if (out.some(b => b.name === name)) continue;
        out.push({ name, sha, ...(VERSION_RE.test(version ?? "") ? { version } : {}) });
    }
    const rank = n => (n === "main" ? 0 : n === "live" ? 1 : 2);
    out.sort((a, b) => rank(a.name) - rank(b.name) || b.name.localeCompare(a.name, "en", { numeric: true }));
    return out.slice(0, MAX_BRANCHES);
}

/**
 * The "live" line of branches.tsv: the commit of the version the update feed
 * serves (`feedText`, its subline-release.json). That commit is the dev
 * repo's tag v<version> (scripts/publish-release.sh pushes it at every
 * release), and its build stamp must be the feed's build id, so the check
 * reads exactly the code users run. `git(args)` runs git and returns stdout,
 * throwing on failure. Returns the line, and why the code was not found.
 */
export function liveLine(feedText, git) {
    let feed = null;
    try { feed = JSON.parse(feedText); } catch { /* below */ }
    const version = feed && VERSION_RE.test(String(feed.pluginVersion ?? "")) ? feed.pluginVersion : "";
    const none = why => ({ line: `live\t${NO_CODE_SHA}${version ? `\t${version}` : ""}`, why });
    if (!feed || feed.product !== "subline") return none("Could not read the update feed (subline-release.json), so the code users run is unknown.");
    if (!version) return none("The update feed names no valid version.");
    if (!/^[0-9a-f]{8,64}$/.test(String(feed.buildId ?? ""))) return none(`The update feed names no valid build id for ${version}.`);
    let sha;
    try { sha = git(["rev-parse", "--verify", "--quiet", `refs/tags/v${version}^{commit}`]).trim(); } catch { sha = ""; }
    if (!SHA_RE.test(sha)) return none(`The dev repo has no tag v${version}, so the code of ${version} cannot be checked. Push it: git tag v${version} <the commit released> && git push origin v${version}.`);
    let stamp = "";
    try { stamp = /BUILD_ID = "([0-9a-f]+)"/.exec(git(["show", `${sha}:src/userplugins/vcTranslate/buildStamp.ts`]))?.[1] ?? ""; } catch { /* below */ }
    if (stamp !== feed.buildId) return none(`Tag v${version} is build ${stamp || "unknown"}, but the update feed serves build ${feed.buildId}. Move the tag to the commit that was released.`);
    return { line: `live\t${sha}\t${version}`, why: "" };
}

/** One channel's outcome from its three files in `dir` (one branch's directory). */
export function channelResult(dir, channel) {
    // Strict: an empty or missing file must never read as exit code 0.
    const rawCode = readOr(join(dir, `${channel}.code`), "").trim();
    const code = /^\d+$/.test(rawCode) ? Number(rawCode) : -1;
    const err = readOr(join(dir, `${channel}.err`), "").trim();
    let rows = null;
    let build = null;
    try {
        const parsed = JSON.parse(readOr(join(dir, `${channel}.json`), ""));
        if (parsed && Array.isArray(parsed.rows)) rows = parsed.rows;
        if (parsed && Number.isInteger(parsed.build) && parsed.build >= 0 && parsed.build <= 99_999_999) build = parsed.build;
    } catch { /* no JSON: the check did not get that far */ }
    const failing = (rows ?? []).filter(r => r && r.active && !r.ok).map(r => ({
        plugin: String(r.plugin ?? ""), find: String(r.find ?? ""), why: String(r.why ?? ""),
        features: Array.isArray(r.features) ? r.features.filter(f => typeof f === "string") : []
    }));
    const ok = code === 0;
    const state = ok ? "pass" : code === 1 && rows !== null ? "fail" : "error";
    const error = ok ? "" : err ? err.split("\n").slice(-5).join("\n") : code === -1 ? "No exit code: the check never ran (did this branch build?)." : "";
    return { channel, state, failing, error, checked: (rows ?? []).filter(r => r?.active).length, build };
}

/** Every branch's results for these channels. */
export function branchResults(dir, branches, channels) {
    return branches.map(b => ({ branch: b.name, sha: b.sha, ...(b.version ? { version: b.version } : {}), results: channels.map(ch => channelResult(join(dir, b.name), ch)) }));
}

/** A branch as the report names it: "live" says which version users have. */
const branchTitle = b => (b.branch === "live" ? `live (the code of Subline ${b.version ?? "?"} that users have)` : b.branch);

const cell = s => String(s ?? "").replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 160);
const stateCell = r => (r.state === "pass" ? "pass" : r.state === "fail" ? `FAIL (${r.failing.length})` : "check could not run");

/* ============================================================ signature == */

/*
 * What is failing, as the issue records it: per "branch/channel", a sorted
 * list of short hashes, one per failing patch (plugin and find, nothing that
 * changes between runs, like the build or the why), or "E" for a check that
 * could not run. Short hashes keep the worst case (10 branches x 3 channels,
 * every patch failing) far under GitHub's 65,536-character issue body:
 * at most SIG_KEYS hashes per channel, then the total count ("+143").
 */
const SIG_RE = /<!-- patch-check-signature v1 ([^>]*) -->/;
const SIG_KEYS = 60;
const DETAIL_BUDGET = 30_000;
const patchKey = f => createHash("sha256").update(`${f.plugin}|${f.find}`).digest("hex").slice(0, 8);
const ERROR_KEY = "E";

/** This run's failing keys per "branch/channel". A pass has no entry. */
export function currentKeys(branches) {
    const out = {};
    for (const b of branches) {
        for (const r of b.results) {
            if (r.state === "pass" && r.failing.length === 0) continue;
            const keys = r.state === "error" ? [ERROR_KEY] : r.failing.length > 0 ? [...new Set(r.failing.map(patchKey))].sort() : ["U"];
            // The form the signature stores, so this run and the issue compare alike.
            out[`${b.branch}/${r.channel}`] = keys.length > SIG_KEYS ? [...keys.slice(0, SIG_KEYS), `+${keys.length}`] : keys;
        }
    }
    return out;
}

/** The signature line for these keys. */
export function signatureOf(keys) {
    const groups = Object.keys(keys).sort().map(g => {
        const k = keys[g].filter(x => !x.startsWith("+"));
        const over = keys[g].find(x => x.startsWith("+")) ?? "";
        return `${g}:${k.join(",")}${over}`;
    });
    return `<!-- patch-check-signature v1 ${groups.join(";")} -->`;
}

/** The keys a previous report's signature holds, or null when it has none (a missing or edited issue). */
export function parseSignature(text) {
    const m = SIG_RE.exec(String(text ?? ""));
    if (!m) return null;
    const out = {};
    for (const part of m[1].split(";").filter(Boolean)) {
        const g = /^([\w.-]+\/[a-z]+):([0-9a-fEU,]*)(?:\+(\d+))?$/.exec(part);
        if (!g) return null;
        const keys = g[2].split(",").filter(Boolean);
        if (g[3]) keys.push(`+${g[3]}`);
        out[g[1]] = keys;
    }
    return out;
}

/**
 * The keys the issue should hold after this run, and whether the owner must
 * hear about them:
 *   - a channel this run did not check (a relay dispatch checks only the
 *     channels whose build changed) keeps what the issue said for it;
 *   - a check that could not run, where the issue already holds failing
 *     patches, keeps those: it tells nothing new about them, so a download
 *     blip during a known failure emails no one;
 *   - a branch this run did not list (deleted) drops out.
 * state: "clean" (nothing failing: close the issue), "known" (every key was
 * in the issue already: update it quietly), "new" (a key, or a count past
 * SIG_KEYS, the issue did not hold: fail the job once). No signature in
 * `seen` (no open issue, or its text was edited) makes everything new.
 */
export function verdict(branches, seen) {
    const prev = parseSignature(seen) ?? {};
    const now = currentKeys(branches);
    const merged = {};
    const checked = new Set(branches.flatMap(b => b.results.map(r => `${b.branch}/${r.channel}`)));
    const listed = new Set(branches.map(b => b.branch));
    // The switch from release branches to "live" (2026-11-03): until the
    // issue knows live, live inherits what it said for the release branches
    // this run no longer lists, so the same failures are not new.
    if (listed.has("live") && !Object.keys(prev).some(g => g.startsWith("live/"))) {
        for (const g of Object.keys(prev).sort()) {
            const [branch, ch] = g.split("/");
            if (branch.startsWith("release-") && !listed.has(branch)) prev[`live/${ch}`] = prev[g];
        }
    }
    for (const [g, keys] of Object.entries(prev)) {
        if (!checked.has(g) && listed.has(g.split("/")[0])) merged[g] = keys;
    }
    for (const [g, keys] of Object.entries(now)) {
        const had = prev[g] ?? [];
        merged[g] = keys.length === 1 && keys[0] === ERROR_KEY && had.some(k => k !== ERROR_KEY) ? had : keys;
    }
    const total = keys => { const over = keys.find(k => k.startsWith("+")); return over ? Number(over.slice(1)) : keys.length; };
    const isNew = Object.entries(merged).some(([g, keys]) => {
        const had = prev[g];
        if (!had) return true;
        return keys.some(k => !k.startsWith("+") && !had.includes(k)) || total(keys) > total(had);
    });
    const state = Object.keys(merged).length === 0 ? "clean" : isNew ? "new" : "known";
    return { state, keys: merged, prev, carried: Object.keys(merged).filter(g => !(g in now) || merged[g] !== now[g]) };
}

/**
 * The "branch/channel" groups that hold something the issue did not (the
 * groups that make a verdict "new"), sorted. patch-check.yml writes them
 * (--new-out) so a NEW failure on main's Canary can start a Canary fix.
 */
export function newGroups(v) {
    const total = keys => { const over = keys.find(k => k.startsWith("+")); return over ? Number(over.slice(1)) : keys.length; };
    return Object.keys(v.keys).sort().filter(g => {
        const had = v.prev[g];
        const keys = v.keys[g];
        if (!had) return true;
        return keys.some(k => !k.startsWith("+") && !had.includes(k)) || total(keys) > total(had);
    });
}

/**
 * The "branch/channel" groups still failing after this run: failing now, or
 * carried from the last report for a channel this run did not check (or whose
 * check could not run while it held failing patches). A group that only could
 * not run ("E") is no failure. patch-check.yml writes them (--failing-out) for
 * the daily retry (patchFix.mjs retry), so a relay run that checks Canary
 * alone still retries a known Stable break.
 */
export function failingGroups(v) {
    return Object.keys(v.keys).sort().filter(g => v.keys[g].some(k => k !== ERROR_KEY));
}

/* =============================================================== report == */

/**
 * The Markdown report: a summary line, a table per branch, then the details
 * of each failure (patches new to the issue marked NEW), then the signature.
 * `seen`: the open issue's text before this run (see verdict).
 */
export function renderReport(branches, { runUrl = "", date = new Date().toISOString().slice(0, 10), seen = null } = {}) {
    const badBranches = branches.filter(b => b.results.some(r => r.state !== "pass"));
    const channels = [...new Set(branches.flatMap(b => b.results.map(r => r.channel)))];
    const v = verdict(branches, seen);
    const lines = [];
    lines.push(badBranches.length === 0 && v.state !== "clean"
        ? `Every channel checked in this run passes on ${branches.map(b => b.branch).join(", ")} (${channels.join(", ")}; ${date}), but failures from an earlier run were not checked again (below).`
        : badBranches.length === 0
        ? `All Subline patches apply on ${branches.map(b => b.branch).join(", ")} (${channels.join(", ")}; ${date}).`
        : `Subline patches no longer apply to Discord's current web code (${date}). Failing: ${badBranches.map(b => b.branch).join(", ")}. Translations may be missing for users on the channels below.`);
    for (const b of branches) {
        lines.push("", `## Branch ${branchTitle(b)}`, "", b.sha === NO_CODE_SHA ? "Its code was not found." : `Commit \`${b.sha.slice(0, 12)}\`.`, "");
        lines.push("| Channel | Result | Active checks |", "|---|---|---|");
        for (const r of b.results) lines.push(`| ${r.channel} | ${stateCell(r)} | ${r.checked} |`);
    }
    if (v.carried.length > 0) {
        lines.push("", "## Still failing from an earlier run", "", "Not checked again in this run (another channel's build changed, or the check could not run), so the last report's failures still count:", "");
        for (const g of v.carried) lines.push(`- ${g.replace("/", ": ")}: ${v.keys[g].includes(ERROR_KEY) ? "check could not run" : `${v.keys[g].length} failing patch(es)`}`);
    }
    let budget = DETAIL_BUDGET;
    let cut = 0;
    for (const b of badBranches) {
        for (const r of b.results.filter(x => x.state !== "pass")) {
            lines.push("", `### ${b.branch}: ${r.channel}`, "");
            if (r.state === "fail") {
                const had = v.prev[`${b.branch}/${r.channel}`] ?? [];
                lines.push("| | Plugin | Find | Why |", "|---|---|---|---|");
                for (const f of r.failing) {
                    // The issue body must stay under GitHub's limit, whatever breaks.
                    const row = `| ${had.includes(patchKey(f)) ? "" : "NEW"} | ${cell(f.plugin)} | \`${cell(f.find)}\` | ${cell(f.why)} |`;
                    if (budget - row.length < 0) { cut += 1; continue; }
                    budget -= row.length;
                    lines.push(row);
                }
            } else {
                lines.push("The check itself failed. Last lines of its error output:", "", "```", r.error || "(no output)", "```");
            }
        }
    }
    if (cut > 0) lines.push("", `${cut} more failing row(s) not listed, to keep this text under GitHub's size limit. Reproduce locally for the full list.`);
    lines.push("");
    lines.push("Reproduce locally on that branch: `pnpm --dir installer build:mod && node scripts/checkPatches.mjs --channel <channel>`.");
    if (runUrl) lines.push(`Run: ${runUrl}`);
    lines.push("", signatureOf(v.keys));
    return { failed: badBranches.length > 0, state: v.state, markdown: lines.join("\n") + "\n" };
}

/* ================================================================ relay == */

/** Printable ASCII only (the relay refuses anything else), at most MAX_TEXT characters. */
const ascii = s => String(s ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, MAX_TEXT);

function relayRow(f) {
    let plugin = String(f.plugin ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 40);
    if (!PLUGIN_RE.test(plugin)) plugin = "Unknown";
    const find = ascii(f.find) || "(empty)";
    const features = (Array.isArray(f.features) ? f.features : []).filter(x => typeof x === "string" && FEATURE_RE.test(x)).slice(0, MAX_ROW_FEATURES);
    return { plugin, find, why: ascii(f.why), features };
}

/** Rows that say message translation broke go first, so a cut never hides them. */
const isCore = r => r.features.includes("messages") || r.plugin === "MessageAccessoriesAPI";

/**
 * The report for POST /v1/watch/report, in exactly the shape the relay
 * validates. At most MAX_SENT_ROWS failing rows per result (core rows first,
 * which keeps the worst case under the relay's 2 MiB cap); the rest are
 * counted in `more`. Throws when there is nothing valid to send.
 */
export function relayPayload(branches, { runId, attempt, event, dispatchId, finishedAt }) {
    if (!Number.isSafeInteger(runId) || runId < 1) throw new Error("relay report: no valid run id (GITHUB_RUN_ID)");
    const results = [];
    for (const b of branches) {
        for (const r of b.results) {
            const rows = r.failing.map(relayRow);
            const sorted = [...rows.filter(isCore), ...rows.filter(x => !isCore(x))];
            const failing = sorted.slice(0, MAX_SENT_ROWS);
            const more = sorted.length - failing.length;
            // A pass never carries failing rows (the relay refuses that).
            const state = r.state === "pass" && rows.length > 0 ? "fail" : r.state;
            const build = Number.isInteger(r.build) && r.build >= 0 && r.build <= 99_999_999 ? r.build : null;
            const checked = Math.min(Math.max(0, Number.isInteger(r.checked) ? r.checked : 0), 100_000);
            results.push({ branch: b.branch, channel: r.channel, state, build, checked, failing, ...(more > 0 ? { more } : {}) });
        }
    }
    if (results.length === 0) throw new Error("relay report: no result to send");
    return {
        v: 1,
        runId,
        attempt: Number.isInteger(attempt) && attempt >= 1 && attempt <= 1000 ? attempt : 1,
        event: /^[a-z_]{1,40}$/.test(String(event ?? "")) ? event : "unknown",
        dispatchId: /^[0-9a-f]{32}$/.test(String(dispatchId ?? "")) ? dispatchId : "",
        finishedAt,
        branches: branches.map(b => ({ name: b.branch, sha: b.sha, ...(b.version ? { version: b.version } : {}) })),
        results
    };
}

/**
 * The relay's answer: { ok: true, cronAgeMs, cronStale }. A stale timer means
 * the relay's 5-minute cron (the Discord build watch) stopped: the job fails,
 * and GitHub emails the owner. Anything else unexpected fails too.
 */
export function checkRelayAnswer(text) {
    let a;
    try { a = JSON.parse(text); } catch { return { ok: false, message: "The relay's answer is not JSON." }; }
    if (!a || a.ok !== true) return { ok: false, message: `The relay refused the report: ${ascii(a?.error ?? "no reason given")}.` };
    if (typeof a.cronStale !== "boolean") return { ok: false, message: "The relay's answer has no cronStale: is the relay older than this workflow?" };
    if (a.cronStale) {
        const age = typeof a.cronAgeMs === "number" ? `has not run for ${Math.floor(a.cronAgeMs / 60_000)} min` : "has never run";
        return { ok: false, message: `The relay took the report, but its 5-minute timer (the cron that runs the Discord build watch) ${age}. Check the Worker's cron triggers (npx wrangler tail in relay/).` };
    }
    return { ok: true, message: `The relay took the report${a.duplicate ? " (it already had it)" : ""}; its timer ran ${Math.round((a.cronAgeMs ?? 0) / 1000)} s ago.` };
}

/* ================================================================= main == */

function main(argv) {
    const arg = name => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1] ?? ""; };

    const listDir = arg("--list-branches");
    if (listDir !== null) {
        const all = readOr(join(resolve(listDir), "branches.tsv"), "").split("\n").filter(l => l.trim()).length;
        const kept = readBranches(resolve(listDir));
        if (kept.length < all) console.error(`patchCheckReport: ${all - kept.length} branch(es) not checked (name outside main/live/release-*, or past ${MAX_BRANCHES} branches).`);
        if (kept.length === 0) { console.error("patchCheckReport: no branch to check"); return 1; }
        console.log(kept.map(b => `${b.name}\t${b.sha}`).join("\n"));
        return 0;
    }

    const liveDir = arg("--live");
    if (liveDir !== null) {
        const dir = resolve(liveDir);
        const git = args => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        const { line, why } = liveLine(readOr(join(dir, "feed.json"), ""), git);
        writeFileSync(join(dir, "branches.tsv"), readOr(join(dir, "branches.tsv"), "").replace(/\n?$/, "\n") + line + "\n", "utf8");
        if (why) { writeFileSync(join(dir, "live-why.txt"), why + "\n", "utf8"); console.error(`patchCheckReport: live: ${why}`); }
        else console.log(`Live release: ${line.split("\t")[2]} at ${line.split("\t")[1].slice(0, 12)}`);
        return 0;
    }

    const answerFile = arg("--relay-answer");
    if (answerFile !== null) {
        const out = checkRelayAnswer(readOr(answerFile, ""));
        (out.ok ? console.log : console.error)(out.message);
        return out.ok ? 0 : 1;
    }

    const channels = parseChannels(arg("--channels") ?? "");
    if (channels === null) {
        console.error(`patchCheckReport: --channels must list some of ${CHANNELS.join(", ")}, comma or space separated.`);
        return 1;
    }
    const dirArg = arg("--dir");
    if (dirArg === null) {
        console.log(channels.join(" "));
        return 0;
    }
    const dir = resolve(dirArg);
    const branches = readBranches(dir);
    if (branches.length === 0) {
        console.error(`patchCheckReport: no valid branch in ${join(dir, "branches.tsv")}`);
        return 1;
    }
    const results = branchResults(dir, branches, channels);

    const payloadFile = arg("--relay-payload");
    if (payloadFile !== null) {
        const payload = relayPayload(results, {
            runId: Number(process.env.GITHUB_RUN_ID),
            attempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? "1"),
            event: process.env.GITHUB_EVENT_NAME ?? "",
            dispatchId: process.env.DISPATCH_ID ?? "",
            finishedAt: new Date().toISOString()
        });
        if ((process.env.DISPATCH_ID ?? "") !== "" && payload.dispatchId === "") console.error("patchCheckReport: the dispatch_id input is not 32 hex characters; sent as none.");
        writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
        console.log(`Relay report: ${payload.branches.length} branch(es), ${payload.results.length} result(s).`);
        return 0;
    }

    const out = arg("--out");
    const seenFile = arg("--seen");
    // A --seen file that cannot be read throws (exit 1, the job fails): never "nothing seen" by accident.
    const seen = seenFile ? readFileSync(seenFile, "utf8") : null;
    const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
        ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : "";
    const { state, markdown } = renderReport(results, { runUrl, seen });
    if (out) writeFileSync(out, markdown, "utf8");
    const newOut = arg("--new-out");
    const failingOut = arg("--failing-out");
    if (failingOut) writeFileSync(failingOut, failingGroups(verdict(results, seen)).map(g => g + "\n").join(""), "utf8");
    if (newOut) writeFileSync(newOut, newGroups(verdict(results, seen)).map(g => g + "\n").join(""), "utf8");
    else process.stdout.write(markdown);
    return { clean: 0, known: 3, new: 4 }[state];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exit(main(process.argv.slice(2)));
    } catch (e) {
        console.error(`patchCheckReport: ${e?.message ?? e}`);
        process.exit(1);
    }
}
