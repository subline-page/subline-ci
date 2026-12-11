#!/usr/bin/env node
/**
 * Twice a day (.github/workflows/vencord-watch.yml): has upstream Vencord changed code that Subline ships, since our pin?
 * And does a live Subline user need that change NOW?
 *
 * WHY. Discord changes its app at any time. Vencord usually adapts within a
 * day or two, but only builds from a newer Vencord get the fix. On
 * 2026-10-13 every toast crashed Discord (Discord changed createToast's
 * arguments). Vencord had fixed it on 2026-10-09 (017d8b1); our pin was older.
 * The daily patch check could not see it: no patch broke, an API changed.
 * This script is that missing guard.
 *
 * WHAT IS SHIPPED (a build fact, shipCheck). A commit after the pin
 * (installer/vencord.pin.json) on upstream main that changes a file the
 * desktop or browser build includes: under src/, browser/ or packages/,
 * except plugins Subline drops (only KEPT_PLUGIN_DIRS of vencordSource.mjs
 * are built) and plugin files of a build flavour Subline does not build.
 * Vencord's globPlugins (scripts/build/common.mjs) reads a flavour from the
 * plugin's name (foo.vesktop.tsx, bar.web/): Subline builds the Discord
 * desktop flavour (pnpm build, its patcher/preload/renderer) and the web
 * flavour (pnpm buildWeb), never with --dev, so .dev. and .vesktop. plugins
 * are never in it (2026-11-21: bb38ebd and d350ab4 touched only
 * vesktopPatches.vesktop.tsx and mailed the owner at 2 AM).
 *
 * WHAT IS URGENT. No title regex (owner order 2026-11-22). A model (Claude
 * Code, read-only, vencord-watch.yml) READS each shipped commit not judged
 * yet: its message, its diff, its files and whether each is in a Subline
 * build, with Subline's code and Vencord's source at our pin to grep. It
 * answers, per commit, whether a person running live Subline today hits a
 * crash or a broken feature without it, in one plain sentence.
 *
 * THE RECORD. The open issue's body ends with a hidden JSON record: each
 * judged commit's verdict and reason, the failed judging tries of the others,
 * and the urgent commits the owner was mailed. A commit is judged once.
 * Rows marked URGENT were mailed too (also in an issue written before the
 * record existed). The issue is written only after the relay took the mail,
 * so a mail that did not go out is tried again next run.
 *
 * A JUDGE THAT FAILS (an action error, no or bad JSON, a commit missing from
 * its answer) never counts as "not urgent" and never mails the first time:
 * those commits stay unjudged, their failed tries are counted, and the next
 * run judges them again. Only when a commit failed on JUDGE_TRIES runs is the
 * owner mailed once that a person must read it (it is still retried).
 *
 * Usage:
 *   node scripts/vencordWatch.mjs collect --dir DIR [--seen FILE] [--shas SHA,SHA]
 *       Reads upstream, writes DIR/commits.json, DIR/commits.md (each commit
 *       to judge: message, files, diff), DIR/before/<sha>/ (each shipped
 *       file it changes, as it was before it) and DIR/brief.md (the judge's task,
 *       empty when there is nothing to judge). --seen: the open issue's body
 *       before this run. --shas: a replay, the given commits are judged
 *       whether shipped or not, and nothing is recorded.
 *       Exit 0, or 2 when the check could not run.
 *   node scripts/vencordWatch.mjs discord --dir DIR
 *       Discord's current Stable web client (checkPatches.mjs fetchBundle),
 *       broken into short lines for the judge to grep. Exit 2 on failure.
 *   node scripts/vencordWatch.mjs decide --dir DIR --verdicts FILE [--seen FILE] --out FILE --urgent FILE --giveup FILE
 *       Merges the judge's answer (vencord-watch.yml: the action's
 *       structured_output) into the record. --out: the Markdown report (the
 *       issue body and the job summary). --urgent: the urgent shipped
 *       commits {sha, title, why, isNew} (the relay mail, and whether a
 *       candidate is due). --giveup: {id, reason} when a commit reached
 *       JUDGE_TRIES failed tries this run, else an empty file.
 *       Exit 0: nothing shipped changed (the workflow closes the issue).
 *       Exit 3: shipped changes exist, no urgent one is new (update the issue only).
 *       Exit 4: an urgent commit is new (one relay mail, then update the issue).
 *       Exit 2: the decision could not run. A replay always exits 0.
 * Reads GITHUB_TOKEN when set (higher API limit).
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { KEPT_PLUGIN_DIRS } from "../installer/scripts/vencordSource.mjs";

export const ISSUE_TITLE = "Vencord has changes Subline does not ship";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.github.com/repos/Vendicated/Vencord";

/** Failed judging runs of one commit before the owner is told a person must read it. */
export const JUDGE_TRIES = 3;
/** Commits judged in one run (oldest first); the rest wait for the next run. */
export const MAX_JUDGE = 12;
/** Diff text per file and per commit handed to the judge. */
const PATCH_FILE_MAX = 20_000;
const PATCH_COMMIT_MAX = 60_000;

/* ============================================================ the build == */

/** The Vencord build flavours Subline ships: `pnpm build` (its Discord desktop files) and `pnpm buildWeb`. */
export const BUILT_KINDS = ["discordDesktop", "web"];

/** Vencord's getPluginTarget (scripts/utils.mjs) for one plugin entry: "foo.vesktop.tsx" -> "vesktop", "foo" -> null. */
export function pluginTarget(entry) {
    const bits = String(entry).replace(/\.tsx?$/, "").split(".");
    return bits.length === 1 ? null : bits.at(-1);
}

/** Vencord's globPlugins exclusion (scripts/build/common.mjs), with IS_DEV and IS_REPORTER false as in Subline's builds. */
export function targetInKind(target, kind) {
    if (!target) return true;
    if (target === "dev") return false;
    if (target === "web" && kind === "discordDesktop") return false;
    if (target === "browser" && kind !== "web") return false;
    if (target === "desktop" && kind === "web") return false;
    if (target === "discordDesktop" && kind !== "discordDesktop") return false;
    if (target === "vesktop" && kind !== "vesktop") return false;
    return true;
}

const isIndex = name => /^index\.tsx?$/.test(name);

/** Does this upstream file end up in a Subline build, and why (one phrase)? */
export function shipCheck(path) {
    if (typeof path !== "string") return { shipped: false, why: "no file name" };
    if (!/^(src|browser|packages)\//.test(path)) return { shipped: false, why: "outside src/, browser/ and packages/ (tooling, docs, CI or tests): not in any build" };
    if (path.startsWith("src/userplugins/")) return { shipped: false, why: "upstream userplugins are not in Subline's build" };
    const m = /^src\/plugins\/([^/]+)(?:\/([^/]+))?/.exec(path);
    if (!m) return { shipped: true, why: "in Subline's build" };
    let entry = m[1];
    if (entry === "_api" || entry === "_core") {
        // Folders of plugins: the plugin is the next name.
        if (!KEPT_PLUGIN_DIRS.includes(entry)) return { shipped: false, why: `src/plugins/${entry} is removed from Subline's build` };
        entry = m[2];
        // globPlugins skips index.* and names starting with _ or . as plugins; imported, they still ship.
        if (!entry || isIndex(entry) || /^[_.]/.test(entry)) return { shipped: true, why: "in Subline's build" };
    } else if (isIndex(entry)) {
        return { shipped: true, why: "in Subline's build (the plugin loader)" };
    } else if (!KEPT_PLUGIN_DIRS.includes(entry)) {
        // prunePlugins removes every src/plugins entry but index.* and KEPT_PLUGIN_DIRS.
        return { shipped: false, why: `plugin ${entry} is removed from Subline's build (only ${KEPT_PLUGIN_DIRS.join(", ")} are kept)` };
    }
    const target = pluginTarget(entry);
    const kinds = BUILT_KINDS.filter(k => targetInKind(target, k));
    if (!kinds.length) return { shipped: false, why: `only in Vencord's ${target} build (the .${target}. in its name); Subline builds the Discord desktop and web flavours` };
    return { shipped: true, why: target ? `in Subline's ${kinds.join(" and ")} build` : "in Subline's build" };
}

export const isShippedFile = path => shipCheck(path).shipped;

/** Commits (oldest first) that touch a shipped file. */
export function shippedCommits(commits) {
    return commits
        .filter(c => Array.isArray(c.files) && c.files.some(isShippedFile))
        .map(c => ({ sha: c.sha, title: c.title, date: c.date, files: c.files.filter(isShippedFile) }));
}

/* =========================================================== the record == */

const HEX40 = /^[0-9a-f]{40}$/;
const RECORD_RE = /<!-- vencord-watch-record (\{[\s\S]*?\}) -->/;

/** Every full commit SHA in a previous report (the open issue's body). */
export function seenShas(text) {
    return new Set(String(text ?? "").toLowerCase().match(/\b[0-9a-f]{40}\b/g) ?? []);
}

/** One plain line, safe in a table cell, an HTML comment and a mail. */
export function plain(text, max = 300) {
    return String(text ?? "").replace(/\s+/g, " ").replace(/-->/g, "- ->").trim().slice(0, max);
}

/**
 * The record in a previous report: verdicts {sha: {urgent, why}}, failures
 * {sha: n}, mailed (Set). Unreadable or missing: nothing judged. The SHAs on
 * rows marked URGENT count as mailed in any case (the issue is written only
 * after the mail; an issue from before the record marked mailed rows so).
 */
export function readRecord(body) {
    const text = String(body ?? "");
    const verdicts = {}, failures = {}, mailed = new Set();
    const m = RECORD_RE.exec(text);
    if (m) {
        let r = null;
        try { r = JSON.parse(m[1]); } catch { r = null; }
        if (r && typeof r === "object") {
            for (const [sha, v] of Object.entries(r.verdicts ?? {})) {
                if (HEX40.test(sha) && v && typeof v.urgent === "boolean" && typeof v.why === "string" && v.why.trim()) verdicts[sha] = { urgent: v.urgent, why: plain(v.why) };
            }
            for (const [sha, n] of Object.entries(r.failures ?? {})) {
                if (HEX40.test(sha) && Number.isInteger(n) && n > 0) failures[sha] = n;
            }
            for (const sha of Array.isArray(r.mailed) ? r.mailed : []) if (HEX40.test(String(sha))) mailed.add(sha);
        }
    }
    for (const line of text.split("\n")) {
        if (/^\|\s*URGENT\b/.test(line)) for (const sha of line.toLowerCase().match(/\b[0-9a-f]{40}\b/g) ?? []) mailed.add(sha);
    }
    return { verdicts, failures, mailed };
}

export function writeRecord(record) {
    const json = JSON.stringify({ v: 1, verdicts: record.verdicts, failures: record.failures, mailed: [...record.mailed].sort() });
    // No "-->" can end the comment early: every ">" is written as > (the same JSON).
    return `<!-- vencord-watch-record ${json.replace(/>/g, "\\u003e")} -->`;
}

/** Shipped commits with no verdict, oldest first, at most `max`: this run's judging. */
export function toJudge(shipped, record, max = MAX_JUDGE) {
    return shipped.filter(c => !record.verdicts[c.sha]).slice(0, max).map(c => c.sha);
}

/**
 * The judge's answer, kept only where it is whole: {sha (the full one asked,
 * or an unambiguous prefix of 7+), urgent (boolean), why (a non-empty
 * string)}. A commit answered twice with different verdicts gets none. Any
 * other shape: no verdict at all.
 */
export function parseVerdicts(raw, asked) {
    let data = raw;
    if (typeof raw === "string") { try { data = JSON.parse(raw); } catch { return new Map(); } }
    const list = Array.isArray(data) ? data : Array.isArray(data?.verdicts) ? data.verdicts : null;
    const out = new Map(), bad = new Set();
    if (!list) return out;
    for (const v of list) {
        const s = String(v?.sha ?? "").trim().toLowerCase();
        if (!/^[0-9a-f]{7,40}$/.test(s) || typeof v?.urgent !== "boolean" || typeof v?.why !== "string" || !v.why.trim()) continue;
        const hits = asked.filter(a => a.startsWith(s));
        if (hits.length !== 1) continue;
        const sha = hits[0];
        const prev = out.get(sha);
        if (prev && prev.urgent !== v.urgent) bad.add(sha);
        else if (!prev) out.set(sha, { urgent: v.urgent, why: plain(v.why) });
    }
    for (const sha of bad) out.delete(sha);
    return out;
}

/**
 * One run's decision. shipped: this run's shipped commits; record: the
 * previous report's; asked: the SHAs handed to the judge (empty when it did
 * not run); verdicts: parseVerdicts' Map.
 *   record   the new record (commits no longer shipped left out)
 *   urgent   the urgent shipped commits, isNew when never mailed
 *   giveUp   commits whose failed tries reached JUDGE_TRIES this run
 *   outcome  clean | changed | notify
 * The returned record already counts this run's urgent commits as mailed:
 * it is written only after the mail went out.
 */
export function decide({ shipped, record, asked = [], verdicts = new Map() }) {
    const next = { verdicts: {}, failures: {}, mailed: new Set() };
    const giveUp = [];
    for (const c of shipped) {
        const had = record.verdicts[c.sha];
        if (had) { next.verdicts[c.sha] = had; continue; }
        const v = asked.includes(c.sha) ? verdicts.get(c.sha) : undefined;
        if (v) { next.verdicts[c.sha] = v; continue; }
        const before = record.failures[c.sha] ?? 0;
        const n = asked.includes(c.sha) ? before + 1 : before;
        if (n > 0) next.failures[c.sha] = n;
        if (n === JUDGE_TRIES && before < JUDGE_TRIES) giveUp.push(c);
    }
    const urgent = shipped.filter(c => next.verdicts[c.sha]?.urgent)
        .map(c => ({ sha: c.sha, title: c.title, why: next.verdicts[c.sha].why, isNew: !record.mailed.has(c.sha) }));
    for (const c of shipped) if (record.mailed.has(c.sha) || next.verdicts[c.sha]?.urgent) next.mailed.add(c.sha);
    const outcome = shipped.length === 0 ? "clean" : urgent.some(u => u.isNew) ? "notify" : "changed";
    return { record: next, urgent, giveUp, outcome };
}

export const EXIT = { clean: 0, changed: 3, notify: 4 };

/** The relay event's id and reason for commits the judge failed on JUDGE_TRIES runs, or null. */
export function giveUpEvent(giveUp) {
    if (!giveUp.length) return null;
    const one = giveUp.length === 1;
    const id = `watch-judge-failed-${createHash("sha256").update(giveUp.map(c => c.sha).sort().join(",")).digest("hex").slice(0, 16)}`;
    const names = giveUp.slice(0, 6).map(c => `${c.sha.slice(0, 7)} '${plain(c.title, 100)}' (https://github.com/Vendicated/Vencord/commit/${c.sha})`);
    if (giveUp.length > 6) names.push(`and ${giveUp.length - 6} more`);
    const reason = `The model could not judge ${one ? "this upstream Vencord commit" : "these upstream Vencord commits"} on ${JUDGE_TRIES} runs in a row, so whether live Subline needs ${one ? "it" : "them"} is not known: ${names.join(", ")}. A person must read ${one ? "it" : "them"}; every run tries again. | See the run log.`;
    return { id, reason };
}

/* =========================================================== the report == */

const cell = s => plain(s).replace(/\|/g, "\\|");

/** The Markdown report: the issue body and the job summary, the record last. Commits not in `seen` are marked NEW. */
export function report(pin, upstreamHead, shipped, record, seen = new Set()) {
    if (shipped.length === 0) {
        return `Vencord main (${upstreamHead.slice(0, 7)}) has no change to shipped code since our pin ${pin.commit.slice(0, 7)} (${pin.version}).\n`;
    }
    const urgent = shipped.filter(c => record.verdicts[c.sha]?.urgent).length;
    const open = shipped.filter(c => !record.verdicts[c.sha]).length;
    const isNew = c => !seen.has(c.sha.toLowerCase());
    const fresh = shipped.filter(isNew).length;
    const lines = [
        `Upstream Vencord changed code Subline ships, after our pin ${pin.commit.slice(0, 7)} (${pin.version}).`,
        "",
        `${shipped.length} commit(s), ${urgent} urgent (read by a model: a live Subline user is hit without it), ${open} not judged yet, ${fresh} new since the last report. A fix reaches users only in a build from a newer pin: move installer/vencord.pin.json, run the suites and checkPatches, and ship through the feed.`,
        "",
        "| | Commit | Date | Title | Verdict | Shipped files |",
        "|---|---|---|---|---|---|"
    ];
    for (const c of shipped) {
        const files = c.files.slice(0, 4).join("<br>") + (c.files.length > 4 ? `<br>+${c.files.length - 4} more` : "");
        const v = record.verdicts[c.sha];
        const tries = record.failures[c.sha] ?? 0;
        const verdict = v ? cell(v.why) : `not judged yet${tries ? ` (${tries} failed ${tries === 1 ? "try" : "tries"})` : ""}`;
        const marks = [v?.urgent ? "URGENT" : "", isNew(c) ? "NEW" : ""].filter(Boolean).join(" ");
        lines.push(`| ${marks} | [${c.sha.slice(0, 7)}](https://github.com/Vendicated/Vencord/commit/${c.sha}) | ${c.date.slice(0, 10)} | ${cell(c.title)} | ${verdict} | ${files} |`);
    }
    return lines.join("\n") + "\n\n" + writeRecord(record) + "\n";
}

/** A replay's report (the job summary): each commit's verdict, or that none came. */
export function replayReport(commits, verdicts) {
    const lines = ["## Judge replay (no issue, no relay, no candidate)", "", "| Commit | Title | Urgent | Why |", "|---|---|---|---|"];
    for (const c of commits) {
        const v = verdicts.get(c.sha);
        lines.push(`| ${c.sha.slice(0, 7)} | ${cell(c.title)} | ${v ? (v.urgent ? "URGENT" : "no") : "NO VERDICT"} | ${v ? cell(v.why) : "the judge gave no valid verdict"} |`);
    }
    return lines.join("\n") + "\n";
}

/* ============================================================ the judge == */

/** DIR/commits.md: what the judge reads for each commit. */
export function commitsText(commits) {
    const out = [];
    for (const c of commits) {
        out.push(`## Commit ${c.sha}`, "", `Title: ${c.title}`, `Date: ${c.date}`, "", "Message:", "", "```", String(c.message ?? c.title).slice(0, 4000), "```", "", "Files:", "");
        for (const d of c.diffs ?? []) {
            const s = shipCheck(d.file);
            out.push(`- ${d.file} (${d.status ?? "modified"}, +${d.additions ?? 0} -${d.deletions ?? 0}): ${s.shipped ? "IN" : "NOT in"} a Subline build: ${s.why}`);
        }
        out.push("", "Diff:", "");
        let used = 0;
        for (const d of c.diffs ?? []) {
            let p = d.patch == null ? "(GitHub gave no text diff for this file)" : String(d.patch);
            if (p.length > PATCH_FILE_MAX) p = p.slice(0, PATCH_FILE_MAX) + `\n... (diff cut at ${PATCH_FILE_MAX} characters)`;
            if (used + p.length > PATCH_COMMIT_MAX) { out.push(`--- ${d.file}: diff left out (this commit's diff is over ${PATCH_COMMIT_MAX} characters; read the file in judge/vencord/)`, ""); continue; }
            used += p.length;
            out.push("```diff", `--- ${d.file}`, p, "```", "");
        }
        out.push("");
    }
    return out.join("\n");
}

/** The judge's task: the question, the facts about Subline's build, where to look, and the answer's shape. */
export function judgeBrief(commits, pin) {
    const list = commits.map(c => `- ${c.sha} ${plain(c.title, 160)}`).join("\n");
    return `You judge upstream Vencord commits for Subline. Read only; change nothing.

THE QUESTION, for each commit below: does a person running live Subline today, on Discord desktop or in the Subline browser add-on, hit a crash, a blank or non-starting Discord, or a feature that no longer works, because live Subline does NOT have this commit? Only a yes is urgent. Urgent wakes the owner and builds a new release for every user, so a yes needs evidence from the code; everything else is a no.

WHAT SUBLINE IS (facts):
- Subline is a translation plugin (src/userplugins/vcTranslate/) built into a pruned Vencord. Vencord is pinned at ${pin.commit} (${pin.version}) in installer/vencord.pin.json. judge/vencord/ holds Vencord's source at that pin, for context; it may already contain a commit below. judge/before/<sha>/ holds each file a commit changes in a Subline build, as it was just before that commit: that is the code a Subline without the commit runs. Judge each commit against its judge/before/ files, never against judge/vencord/ where they differ.
- Two builds ship: the desktop mod, injected into the normal Discord desktop app (Stable, PTB, Canary; macOS and Windows), from Vencord's \`pnpm build --standalone --disable-updater\` (only its Discord desktop files: patcher.js, preload.js, renderer.js); and the browser add-on, from \`pnpm buildWeb --standalone --skip-extension\`. Not Vesktop, never a --dev build, never the reporter.
- Only the plugin folders in KEPT_PLUGIN_DIRS (installer/scripts/vencordSource.mjs: ${KEPT_PLUGIN_DIRS.join(", ")}) are built; every other src/plugins entry is deleted before the build. Vencord leaves a plugin out of a build by the flavour in its name (foo.vesktop.tsx, bar.web/, baz.dev.ts): see globPlugins in judge/vencord/scripts/build/common.mjs. Each file below says whether it is in a Subline build; a file that is not cannot break a Subline user.
- judge/discord/ holds Discord's current web client (Stable; its build number in judge/discord/BUILD.txt), its JavaScript broken into short lines: the Discord that live Subline users run today, which the code before each commit must work with. Discord is not in Vencord's or Subline's repo, so this is the only place to see what Discord has now.
- Subline rewrites some Vencord source at build time (installer/scripts/vencordRewrites.mjs, installer/scripts/vencordSource.mjs) and patches Discord through its own plugin (src/userplugins/vcTranslate/, for example surfaces/patches.ts).

HOW TO JUDGE (principles, not keywords: a title that says "fix" proves nothing, one that does not proves nothing either):
- Read the commit's message and diff in judge/commits.md, then the code before it in judge/before/<sha>/, then whether what that code relies on in Discord (a module it finds, a store, a type or constant, a function's arguments) still exists in judge/discord/, then how Subline uses it (grep src/userplugins/vcTranslate/ and installer/scripts/ for the changed functions, APIs, stores, patches and components; judge/vencord/ shows the rest of Vencord).
- Subline calling an API correctly does not protect its users when the defect is inside Vencord's implementation of that API, or in how that implementation talks to Discord: then every Subline call reaches the defect.
- Urgent needs all three: the changed code is in a Subline build; it runs for Subline users (code every user runs, such as Vencord's startup, webpack lookups, settings, the kept _api and _core plugins and their patches, or an API Subline calls); and without the change it fails in a way a user sees (a crash, an error that stops something, a missing banner, toast, setting or translation), typically because Discord changed something the old code relies on.
- Not urgent: new features, improvements, refactors, renames, styling or wording, type declarations that change no runtime code, code only in builds Subline does not ship, plugins Subline deletes, dev tooling, the reporter, tests, CI, docs, and fixes for situations Subline users do not reach.
- Subline's repo may already mention a commit or carry its own copy of a fix. Still answer the question as asked: is a user of a Subline without this commit hit?

THE COMMITS (oldest first):
${list}

ANSWER with the structured output: {"verdicts": [{"sha": "<the full 40-character sha>", "urgent": true or false, "why": "<one plain sentence a non-programmer understands: what a Subline user sees without it, or why they see nothing>"}]}, exactly one verdict for every commit above.
`;
}

/* ============================================================== upstream == */

async function getJson(url) {
    const headers = { accept: "application/vnd.github+json", "user-agent": "subline-vencord-watch" };
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
}

async function getRaw(url) {
    const headers = { accept: "application/vnd.github.raw", "user-agent": "subline-vencord-watch" };
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.text();
}

async function fullCommit(sha) {
    const full = await getJson(`${API}/commits/${sha}`);
    const message = String(full.commit?.message ?? "");
    return {
        sha: String(full.sha),
        parent: String(full.parents?.[0]?.sha ?? ""),
        title: message.split("\n")[0],
        message,
        date: String(full.commit?.committer?.date ?? ""),
        files: (full.files ?? []).map(f => f.filename),
        diffs: (full.files ?? []).map(f => ({ file: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch ?? null }))
    };
}

/* ================================================================== main == */

async function collect(arg) {
    const dir = arg("--dir");
    if (!dir) throw new Error("collect needs --dir");
    mkdirSync(dir, { recursive: true });
    const pin = JSON.parse(readFileSync(join(ROOT, "installer", "vencord.pin.json"), "utf8"));
    const shas = arg("--shas");
    let state;
    if (shas !== null) {
        // A replay: the given commits, shipped or not, all judged; nothing is recorded.
        const list = shas.split(/[\s,]+/).filter(Boolean);
        if (!list.length || list.length > MAX_JUDGE || list.some(s => !/^[0-9a-f]{7,40}$/i.test(s))) throw new Error(`--shas is not a list of 1 to ${MAX_JUDGE} commit SHAs: ${shas}`);
        const commits = [];
        for (const s of list) commits.push(await fullCommit(s.toLowerCase()));
        state = { replay: true, pin, head: pin.commit, commits, ask: commits.map(c => c.sha) };
    } else {
        // A --seen file that cannot be read is an error (exit 2), never "nothing seen": that would email.
        const seenFile = arg("--seen");
        const record = readRecord(seenFile ? readFileSync(seenFile, "utf8") : "");
        const compare = await getJson(`${API}/compare/${pin.commit}...main`);
        const commits = [];
        if (compare.status !== "behind" && compare.status !== "identical") {
            for (const c of compare.commits ?? []) {
                if ((c.parents ?? []).length > 1) continue; // merges repeat their parents' changes
                commits.push(await fullCommit(c.sha));
            }
        }
        const head = compare.commits?.length ? compare.commits[compare.commits.length - 1].sha : pin.commit;
        const ask = toJudge(shippedCommits(commits), record);
        // Only shipped commits are kept, and only those to judge keep their message and diff.
        const kept = commits.filter(c => c.files.some(isShippedFile)).map(c => ask.includes(c.sha) ? c : { sha: c.sha, title: c.title, date: c.date, files: c.files });
        state = { replay: false, pin, head, commits: kept, ask };
    }
    const asked = state.commits.filter(c => state.ask.includes(c.sha));
    // Each shipped file a commit changes, as it was just before the commit: what a Subline without it runs.
    for (const c of asked) {
        for (const d of c.diffs ?? []) {
            if (d.status === "added" || !isShippedFile(d.file) || !/^[0-9a-f]{40}$/.test(c.parent ?? "") || d.file.split("/").includes("..")) continue;
            const text = await getRaw(`${API}/contents/${d.file.split("/").map(encodeURIComponent).join("/")}?ref=${c.parent}`);
            const to = join(dir, "before", c.sha, d.file);
            mkdirSync(dirname(to), { recursive: true });
            writeFileSync(to, text);
        }
    }
    writeFileSync(join(dir, "commits.json"), JSON.stringify(state, null, 2));
    writeFileSync(join(dir, "commits.md"), commitsText(asked));
    writeFileSync(join(dir, "brief.md"), asked.length ? judgeBrief(asked, state.pin) : "");
    console.log(`${state.commits.length} commit(s) ${state.replay ? "to replay" : "touch shipped code"}; ${asked.length} to judge now.`);
    return 0;
}

function decideCmd(arg) {
    const state = JSON.parse(readFileSync(join(arg("--dir"), "commits.json"), "utf8"));
    let raw = null;
    try { raw = readFileSync(arg("--verdicts"), "utf8"); } catch { raw = null; }
    const verdicts = raw == null || !raw.trim() ? new Map() : parseVerdicts(raw, state.ask);
    const out = arg("--out");
    if (state.replay) {
        writeFileSync(out, replayReport(state.commits, verdicts));
        for (const c of state.commits) {
            const v = verdicts.get(c.sha);
            // An annotation: readable through the check-runs API.
            const text = v ? `urgent=${v.urgent} | ${v.why}` : "NO VERDICT";
            console.log(`::notice title=Judge ${c.sha.slice(0, 7)}::${text.replace(/%/g, "%25")}`);
        }
        writeFileSync(arg("--urgent"), "[]\n");
        writeFileSync(arg("--giveup"), "");
        return 0;
    }
    const seenFile = arg("--seen");
    const body = seenFile ? readFileSync(seenFile, "utf8") : "";
    const shipped = shippedCommits(state.commits);
    const d = decide({ shipped, record: readRecord(body), asked: state.ask, verdicts });
    writeFileSync(out, report(state.pin, state.head, shipped, d.record, seenShas(body)));
    writeFileSync(arg("--urgent"), JSON.stringify(d.urgent, null, 2) + "\n");
    const g = giveUpEvent(d.giveUp);
    writeFileSync(arg("--giveup"), g ? JSON.stringify(g) + "\n" : "");
    const missing = state.ask.filter(s => !verdicts.has(s));
    if (state.ask.length) console.log(`Judged ${state.ask.length - missing.length} of ${state.ask.length}${missing.length ? `; no valid verdict for ${missing.map(s => s.slice(0, 7)).join(", ")} (left unjudged, tried again next run)` : ""}.`);
    return EXIT[d.outcome];
}

/** Discord's current web client into DIR, broken into short lines for grep (the judge's view of the Discord users run). */
async function discordCmd(arg) {
    const dir = arg("--dir");
    if (!dir) throw new Error("discord needs --dir");
    const { fetchBundle, buildFromHtml } = await import("./checkPatches.mjs");
    const raw = `${dir}.raw`;
    const { files } = await fetchBundle(raw);
    mkdirSync(dir, { recursive: true });
    for (const f of files) writeFileSync(join(dir, f), readFileSync(join(raw, f), "utf8").replace(/([;{}])/g, "$1\n"));
    const build = buildFromHtml(readFileSync(join(raw, "app.html"), "utf8"));
    writeFileSync(join(dir, "BUILD.txt"), `Discord Stable web client, build ${build ?? "unknown"}, ${files.length} scripts\n`);
    rmSync(raw, { recursive: true, force: true });
    if (readdirSync(dir).length < 2) throw new Error("no Discord scripts were written");
    console.log(`Discord build ${build ?? "unknown"}: ${files.length} scripts.`);
    return 0;
}

async function main() {
    const [cmd] = process.argv.slice(2);
    const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] ?? null : null; };
    if (cmd === "collect") return collect(arg);
    if (cmd === "decide") return decideCmd(arg);
    if (cmd === "discord") return discordCmd(arg);
    console.error("usage: vencordWatch.mjs collect|decide ...");
    return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().then(code => process.exit(code), err => { console.error(`The Vencord watch could not run: ${err.message}`); process.exit(2); });
}
