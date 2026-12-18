#!/usr/bin/env node
/**
 * Helpers for the patch-fix workflows (.github/workflows/patch-fix.yml and
 * patch-fix-publish.yml). Small, pure where possible, tested in
 * installer/tests/patchFix.test.ts. The gates themselves are patchFixGate.mjs.
 *
 *   targets --dir DIR --channels "stable ptb canary" [--any-channel] [--canary-new FILE]
 *       After a patch check (patch-check.yml's DIR): which code needs a fix.
 *       Prints "live" and/or "main", one per line. A branch counts only when
 *       a channel FAILS on it (a check that could not run is no reason to
 *       write a fix): live on ANY channel, Canary included (owner goal
 *       2026-12-11: users never meet a break; the live fix for a Canary or
 *       PTB break must keep Stable and PTB working and fix Canary, so it is
 *       out before the Discord build reaches them, scope "early"); main on
 *       Stable or PTB.
 *       --canary-new FILE (the "branch/channel" groups new to the issue,
 *       patchCheckReport.mjs --new-out): a NEW failure on main's Canary, with
 *       main not already listed, also prints "main-canary": a fix for main
 *       only, which rides the next release (owner decision 2026-11-24).
 *       --any-channel counts Canary too (patch-check.yml: a live failure on
 *       any channel starts compat-candidate.yml, a build on a newer Vencord).
 *
 *   need --dir DIR [--brief FILE] [--failing FILE] [--canary] [--feedback FILE --attempt N]
 *       DIR holds <channel>.json from checkPatches --json for one build.
 *       Exit 0 when Stable or PTB fails (a fix is needed), 3 when only Canary
 *       fails, 4 when nothing fails. --canary (a Canary fix run, and every
 *       live run): any failing channel is exit 0. Writes the agent's brief
 *       and the failing rows (JSON, for the relay) when asked. --feedback:
 *       the last try's refusal (refusal --out), put into the brief.
 *
 *   tokens --failing FILE
 *       The run's budget tokens ("<channel>-<build>", sorted) from need's rows.
 *
 *   scope --failing FILE [--force-early]
 *       A live fix run: prints "early" when the failing rows are on PTB or
 *       Canary only (Stable passes: the break has not reached Stable users),
 *       else nothing. --force-early: the drill of that path (patch-fix.yml
 *       target drill, early=true). See earlyScope.
 *
 *   reuse --main REF --failing FILE [--repo DIR]
 *       The live track, before it calls Claude: the fix main already has.
 *       For each failing Subline patch, the same patch on main (same
 *       `surface` text, or the only patch with the same shape) gives its
 *       find/match texts to the working tree, when the two patches differ in
 *       nothing else. A failing Vencord patch takes main's
 *       UPSTREAM_PATCH_FIXES when both pin the same Vencord. Exit 0 when a
 *       text changed (the workflow then checks all three channels and the
 *       gates judge it as any fix), 3 when main has nothing to give.
 *
 *   claude-why --file FILE
 *       One line on why the Claude Code step failed, from the action's
 *       execution file (its output execution_file: the SDK messages, the last
 *       of type "result"). The run log cannot be read from outside; this line
 *       goes into the annotation and the "needs a person" mail.
 *
 *   claude-refused --file FILE
 *       Exit 0 when the Claude Code step failed because its login was refused
 *       (no subscription access, a bad or expired token), else 3. Such a run is
 *       no try: the budget and the retry leave it out (NOT_A_TRY_STEP).
 *
 *   budget --kind "Patch fix (live)" --tokens "stable-1 canary-2" --runs FILE [--exempt FILE] [--self ID] [--window-hours H]
 *       THE BUDGET (2026-12-18): may this fix run try, and which try is it?
 *       PER_BUILD_TRIES per Discord build, kind and target; DAILY_CEILING
 *       runs a UTC day, the runaway guard. Prints { ok, why, counts, attempt, left }.
 *
 *   retry --dir DIR --channels "..." --runs FILE [--exempt FILE] [--started "live main"] [--now ISO]
 *       After a patch check: the targets to start a fix for again (retryTargets),
 *       one per line, while their failing Discord builds have tries left.
 *   retry --compat --failing FILE --runs FILE [--started ...]
 *       The compat candidate's daily retry (retryCompat).
 *
 *   target-tokens --dir DIR --channels "..." --target live|main|main-canary
 *       The failing builds of a target after a patch check (patch-fix.yml's builds input).
 *
 *   drill --kind find|vencord|helper|multi [--repo DIR]
 *       The weekly drill: break the checkout's patch files the kind's way (drillBreak).
 *
 *   boot --dir DIR [--out FILE] [--gates FILE]
 *       The boot gate from bootCheck.mjs reports (boot-<channel>.json): exit 0
 *       when Discord started and translated on every channel, 1 when one
 *       failed (the fix is wrong), 2 when the check could not tell (a pipeline defect).
 *
 *   refusal [--gate-diff F] [--gate-bundle F] [--tests F] [--boot F] [--change DIFF] [--why TEXT] [--out FILE]
 *       What the next try is told (refusalText): prints one line, writes the markdown.
 *
 *   version --base X.Y.Z --main X.Y.Z [--taken "v0.2.10 v0.2.11"]
 *       The hotfix version: one patch above the higher of the two, skipping
 *       taken tags. Never 0.3.0 (owner rule: the next release is the next patch).
 *
 *   notes --version X.Y.Z --gate FILE
 *       The release notes of a hotfix, from the bundle gate's JSON.
 *
 *   features --base REF [--repo DIR]
 *       After a fix (agent or reuse), before it is committed: the relay's
 *       FIND_FEATURES (relay/src/features.ts) follows each changed find of
 *       surfaces/patches.ts (base REF against the working tree). The new find
 *       takes the old one's features, and the old text stays known as an
 *       alias (RAW_INTL_FINDS): released versions still report it. Without
 *       this, every alert for the new find read "an unknown Subline feature"
 *       and relay/test/off-switch.test.ts failed on main (0.2.15). Exit 0 when
 *       features.ts changed, 3 when there was nothing to follow. The diff
 *       gate (patchFixGate.mjs) recomputes it and refuses any other edit.
 *
 *   event --kind K --id ID --target T [--gate-diff F] [--gate-bundle F] [--failing F]
 *         [--version V] [--base-version V] [--branch B] [--commit SHA] [--reason TEXT]
 *         [--track patch|compat|boot|watch|site|pipeline] [--gates F] [--changes F] [--scope canary|early]
 *       --gates/--changes: JSON arrays added after the ones the gate files give
 *       (the compat track has no patchFixGate files).
 *       The JSON the relay takes at POST /v1/watch/fix (relay/src/fixes.ts).
 *       The run URL comes from GITHUB_* env.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHANNELS = ["stable", "ptb", "canary"];
const NAME = { stable: "Stable", ptb: "PTB", canary: "Canary" };
const readJson = (path, fallback = null) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } };

/* ================================================================ targets == */

/** Read one branch/channel of a patch-check directory: "pass" | "fail" | "error". */
function stateOf(dir, branch, channel) {
    const code = (() => { try { return readFileSync(join(dir, branch, `${channel}.code`), "utf8").trim(); } catch { return ""; } })();
    if (code === "0") return "pass";
    const json = readJson(join(dir, branch, `${channel}.json`));
    return code === "1" && json && Array.isArray(json.rows) ? "fail" : "error";
}

/** Which code needs a fix after a patch check: live first, then main. */
export function targetsFrom(dir, channels, { anyChannel = false, canaryNew = null } = {}) {
    const out = [];
    for (const branch of ["live", "main"]) {
        if (!existsSync(join(dir, branch))) continue;
        // live: Canary too (owner goal 2026-12-11, the fix must be out before the build reaches Stable).
        if (channels.filter(c => anyChannel || branch === "live" || c !== "canary").some(c => stateOf(dir, branch, c) === "fail")) out.push(branch);
    }
    // A NEW Canary failure on main (main not already being fixed): a fix for main only.
    if (canaryNew && !out.includes("main") && channels.includes("canary") && canaryNew.includes("main/canary")
        && existsSync(join(dir, "main")) && stateOf(dir, "main", "canary") === "fail") out.push("main-canary");
    return out;
}

/* =================================================================== need == */

/**
 * The scope of a LIVE fix run, from its own check of all three channels:
 * "early" when something fails, Stable was checked (its build read) and
 * nothing fails there (the break is on Canary and/or PTB only). The relay publishes an early fix by itself only
 * when its gates hold a passing patch check on Stable, PTB AND Canary
 * (relay/src/fixes.ts autoEligible), and mails it only when it fails.
 */
export function earlyScope(rows, builds = {}) {
    // Stable must have been checked (its build read): a check that could not run is no pass.
    return rows.length > 0 && Number.isInteger(builds?.stable) && rows.every(r => r.channel !== "stable") ? "early" : null;
}

/** The failing active rows of one build's checkPatches JSON per channel. */
export function failingRows(dir) {
    const rows = [];
    const builds = {};
    for (const channel of CHANNELS) {
        const j = readJson(join(dir, `${channel}.json`));
        if (!j) continue;
        if (Number.isInteger(j.build)) builds[channel] = j.build;
        for (const r of j.rows ?? []) {
            if (r && r.active && !r.ok) rows.push({ channel, build: Number.isInteger(j.build) ? j.build : null, plugin: String(r.plugin), find: String(r.find), why: String(r.why ?? ""), features: Array.isArray(r.features) ? r.features : [] });
        }
    }
    return { rows, builds };
}

/** 0: Stable or PTB fails, a fix is due. 3: only Canary. 4: nothing fails. */
export function needVerdict(rows, { canary = false } = {}) {
    if (rows.some(r => canary || r.channel !== "canary")) return 0;
    return rows.length > 0 ? 3 : 4;
}

/** What the fix agent is told: the failing patches, where the bundles are, the gates that decide, and the last refusal. */
export function brief(rows, { bundleDir = "bundles", trusted = "$TRUSTED", feedback = "", attempt = 1 } = {}) {
    const lines = [
        "# A Discord update broke some of Subline's webpack patches",
        "",
        "Fix them. The failing patches, per Discord channel and build:",
        ""
    ];
    for (const r of rows) lines.push(`- ${NAME[r.channel]} ${r.build ?? "?"}: plugin ${r.plugin}, find ${r.find}: ${r.why}${r.features.length ? ` (features: ${r.features.join(", ")})` : ""}`);
    lines.push(
        "",
        "## Where a fix may go",
        "",
        "- Subline's patches (plugin VcTranslate): src/userplugins/vcTranslate/surfaces/patches.ts; their helpers in src/userplugins/vcTranslate/surfaces/ and the $self handlers in src/userplugins/vcTranslate/index.tsx.",
        "- A broken Vencord patch (any other plugin): installer/scripts/vencordRewrites.mjs, UPSTREAM_PATCH_FIXES. An entry { file, what, from, to } rewrites",
        "  the Vencord plugin file installer/build/vencord/<file> (a file under src/plugins/) at build time: `from` is its exact current text, `to` the new text.",
        "  Put long anchors in top-level constants above the list, as the file already does. Change nothing else in that file.",
        "- Nothing else: no test, no other file, no new or deleted file. Restore the broken patches; never add or drop a patch or a plugin.",
        "",
        "## What decides (a script checks all of it on real Discord code; a fix that fails one is sent back to you)",
        "",
        "1. On Stable, PTB and Canary every patch, Subline's and Vencord's, passes the patch check below.",
        "2. On each channel, Discord's code patched with your fix must be byte for byte the code the old patches made, except in the modules a patch",
        "   that is BROKEN on that channel touches. A patch that still works on a channel must patch that channel exactly as before: Stable must never",
        "   get Discord's Canary change. So match the old code AND the new code (an alternation, e.g. `variant:\"(?:text|body)-sm\\/medium\"`), never drop",
        "   what matches today, and do not change a working patch.",
        "3. Every patched module still parses. Real Discord starts with the built add-on on all three channels and Subline translates a test message.",
        "4. The unit tests that passed before your fix still pass.",
        "",
        "Tips: keep the same capture groups in the same order (`replace` uses $1, $2); a non-global match must occur exactly once in its module; a find",
        "hits exactly one module, stays a plain string longer than 8 characters, and is text every channel's code contains. Add one short comment",
        "line above a changed match or find: which Discord build changed what.",
        "",
        "## How to check your fix",
        "",
        "Discord's code for each channel is downloaded in " + bundleDir + "/<channel> (search it with Grep to see the new code).",
        "After an edit, restamp, rebuild and check every channel (the build refuses a stale stamp):",
        "",
        "    node scripts/stampBuild.mjs",
        "    node installer/scripts/buildMod.mjs",
        `    node --max-old-space-size=4096 ${trusted}/scripts/checkPatches.mjs --vencord installer/build/vencord --channel stable --bundle-dir ${bundleDir}/stable`,
        "    (then --channel ptb and --channel canary with their bundle dirs)",
        "",
        "Done when all three channels print \"All ... active patch checks pass\". If no fix is possible (Discord removed the feature), change nothing",
        "and say why in one line."
    );
    if (feedback) {
        lines.push(
            "",
            `## Attempt ${attempt}: the last attempt was refused. Read why, then fix it differently`,
            "",
            "Start from the code as it is now (the refused change is NOT applied). The refusal, the change that was refused, and the test output:",
            "",
            String(feedback).slice(0, 24000)
        );
    }
    return lines.join("\n") + "\n";
}

/* ============================================================= claude-why == */

/** Why a Claude Code run failed, in one ASCII line, from its SDK messages; "" when it did not fail. */
export function claudeWhy(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const r = [...list].reverse().find(m => m && m.type === "result");
    if (!r) return list.length ? "Claude Code ended without a result." : "Claude Code wrote no execution file (it did not start).";
    if (!r.is_error && r.subtype === "success") return "";
    const text = String(r.result ?? (Array.isArray(r.errors) ? r.errors.join("; ") : "") ?? "").replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
    return `Claude Code: ${r.subtype ?? "error"}${r.is_error ? ", is_error" : ""}, ${r.num_turns ?? "?"} turn(s)${text ? `: ${text}` : ""}`;
}

/*
 * A Claude login refusal: the plan or the token, not the fix. 2026-12-08 run
 * 48139358951: "Your organization has disabled Claude subscription access for
 * Claude Code" (is_error, 1 turn); the same token worked again 2026-12-09. Such
 * a run is no try (patch-fix.yml's cap and the patch check's daily retry
 * leave it out), so a refusal never uses up the day.
 */
const REFUSED_RE = /subscription access|organization has disabled|invalid (bearer |api |oauth )?(token|key)|oauth token|token (has )?expired|authentication[_ ]?(error|failed)|not authenticated|unauthori[sz]ed|please run \/login|\b40[13]\b/i;

/** True when the Claude Code step failed because its login was refused (see REFUSED_RE). */
export function claudeRefused(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const r = [...list].reverse().find(m => m && m.type === "result");
    if (!r || (!r.is_error && r.subtype === "success")) return false;
    const text = String(r.result ?? (Array.isArray(r.errors) ? r.errors.join("; ") : "") ?? "");
    return REFUSED_RE.test(text);
}

/* ================================================================== retry == */

/** A run refused Claude's login holds back the next try of its target this long (it is no try). */
export const REFUSED_RETRY_MS = 3 * 3_600_000;
/** patch-fix.yml's run-name per target (held equal by relay/test/fix-retry.test.ts). */
export const FIX_TITLES = { live: "Patch fix (live)", main: "Patch fix (main)", "main-canary": "Patch fix (main, canary)" };
/** The patch-fix.yml step that marks a run whose Claude login was refused (runs before 2026-12-18). */
export const REFUSED_STEP = "Claude refused the login (not a try)";
/**
 * The patch-fix.yml step that marks a run that was no try of the fix: Claude's
 * login refused, or a PIPELINE DEFECT (an outage, a script of ours that broke,
 * a push GitHub refused). The per-build budget leaves such runs out.
 */
export const NOT_A_TRY_STEP = "Not a try (Claude login refused, or a pipeline defect)";

/** Tries a Discord build gets, per channel and target, before a person is asked (owner plan 2026-12-18: at least 3). */
export const PER_BUILD_TRIES = 3;
/** The runaway guard: fix runs a UTC day, all targets (drills and probes left out), runs that were no try left out. */
export const DAILY_CEILING = 16;
/** A run whose title names no builds (started by hand, a drill's first try) counts for every build this long. */
export const UNTAGGED_MS = 6 * 3_600_000;
/** A run that was no try (a refused login, a pipeline defect) holds back the next start of its target this long. */
export const NOT_A_TRY_HOLD_MS = REFUSED_RETRY_MS;

/** The budget tokens of a fix run: "<channel>-<build>" for every failing channel, sorted. */
export function buildTokens(rows) {
    return [...new Set((rows ?? []).filter(r => CHANNELS.includes(r?.channel)).map(r => `${r.channel}-${Number.isInteger(r.build) ? r.build : "unknown"}`))].sort();
}

/** The kind of a patch-fix.yml run from its title: "Patch fix (live)", "Patch fix (main, canary)", "Patch fix (drill)", ... */
export function titleKind(title) {
    const t = String(title ?? "");
    const i = t.indexOf(")");
    return i === -1 ? t.trim() : t.slice(0, i + 1);
}

/** The budget tokens a run's title carries ("Patch fix (live) [stable-1 canary-2] try 2"). */
export function titleTokens(title) {
    const m = /\[([^\]]*)\]/.exec(String(title ?? ""));
    return m ? m[1].split(/[\s,]+/).filter(Boolean) : [];
}

const runDay = r => String(r?.createdAt ?? "").slice(0, 10);

/**
 * THE BUDGET (2026-12-18, replaces the per-UTC-day cap that left a break stuck
 * behind "3 tries today"). A fix run of one kind (target) may run while some
 * failing channel's Discord build has had fewer than perBuild tries of that
 * kind: a NEW Discord build always gets its tries at once. Runs that were no
 * try (exempt: a refused login, a pipeline defect) are left out. A runaway
 * guard holds every kind (drills and probes aside) to ceiling runs a UTC day.
 *   runs    [{ id, title, createdAt }], this run included or not
 *   selfId  this run (left out of the counts; counted for the ceiling)
 *   windowMs  only runs younger than this count (a drill: one chain of tries)
 * Returns { ok, why, counts, attempt (this run's try number), left (tries after this one) }.
 */
export function budget({ kind, tokens = [], runs = [], exempt = [], selfId = null, now = Date.now(), perBuild = PER_BUILD_TRIES, ceiling = DAILY_CEILING, windowMs = null, since = null }) {
    const ex = new Set(exempt.map(String));
    const counted = (runs ?? []).filter(r => r && typeof r.title === "string" && !ex.has(String(r.id))
        && (windowMs === null || now - Date.parse(r.createdAt) < windowMs));
    // since: tries before it (spent by a pipeline defect) leave the build's count; the runaway guard still counts them.
    const others = counted.filter(r => (selfId === null || String(r.id) !== String(selfId)) && (since === null || Date.parse(r.createdAt) >= since));
    // A run started without builds (by hand, a drill's first try) counts for every build while it is recent.
    const hit = (r, t) => { const tt = titleTokens(r.title); return tt.length ? tt.includes(t) : now - Date.parse(r.createdAt) < UNTAGGED_MS; };
    const counts = Object.fromEntries(tokens.map(t => [t, others.filter(r => titleKind(r.title) === kind && hit(r, t)).length]));
    const day = new Date(now).toISOString().slice(0, 10);
    const today = counted.filter(r => runDay(r) === day && !/^Patch fix \((drill|probe)[,)]/.test(r.title)).length + (selfId !== null && !counted.some(r => String(r.id) === String(selfId)) ? 1 : 0);
    const fewest = tokens.length ? Math.min(...tokens.map(t => counts[t])) : 0;
    const attempt = fewest + 1;
    const left = Math.max(0, perBuild - attempt);
    if (!/^Patch fix \((drill|probe)[,)]/.test(kind) && today > ceiling) {
        return { ok: false, why: `The machine already made ${ceiling} fix runs today (UTC), the runaway guard. A new Discord build is tried tomorrow, or start Patch fix by hand.`, counts, attempt, left: 0 };
    }
    if (tokens.length && fewest >= perBuild) {
        return { ok: false, why: `The machine tried ${perBuild} times for Discord ${tokens.join(", ")} (each build gets ${perBuild} tries).`, counts, attempt, left: 0 };
    }
    return { ok: true, why: "", counts, attempt, left };
}

/**
 * The failing channels of each target after a patch check, as budget tokens:
 * { live: [...], main: [...] } or { live, "main-canary" } when main fails on
 * Canary alone (a Canary run fixes main only). Channels not checked now are
 * not counted (their builds are not known here).
 */
export function targetTokens(dir, channels) {
    const out = {};
    for (const branch of ["live", "main"]) {
        const t = [];
        for (const ch of channels) {
            if (stateOf(dir, branch, ch) !== "fail") continue;
            const j = readJson(join(dir, branch, `${ch}.json`));
            t.push(`${ch}-${Number.isInteger(j?.build) ? j.build : "unknown"}`);
        }
        if (t.length) out[branch] = t.sort();
    }
    if (out.main && out.main.every(t => t.startsWith("canary-"))) { out["main-canary"] = out.main; delete out.main; }
    return out;
}

/**
 * THE RETRY (2026-12-18, replaces the once-a-UTC-day retry): after a patch
 * check, the targets to start a fix for now. A target is due when it fails,
 * this check did not start it already, no run of it is queued or running, no
 * run of it that was no try is younger than NOT_A_TRY_HOLD_MS, and its budget
 * (per Discord build) is not used up. A fix run that is refused starts its
 * own next try at once (patch-fix.yml), so this only restarts a break after a
 * pipeline defect or when a new Discord build arrives.
 *   tokens  targetTokens(...)    runs  [{ id, title, createdAt, status }]
 */
export function retryTargets({ tokens = {}, runs = [], exempt = [], started = [], now = Date.now() }) {
    const ex = new Set(exempt.map(String));
    const want = [];
    for (const t of ["live", "main", "main-canary"]) {
        if (!tokens[t]?.length || started.includes(t)) continue;
        const kind = FIX_TITLES[t];
        const mine = runs.filter(r => r && titleKind(r.title) === kind);
        if (mine.some(r => r.status && r.status !== "completed")) continue;
        if (mine.some(r => ex.has(String(r.id)) && now - Date.parse(r.createdAt) < NOT_A_TRY_HOLD_MS)) continue;
        if (!budget({ kind, tokens: tokens[t], runs, exempt, now }).ok) continue;
        want.push(t);
    }
    return want;
}

/**
 * The DAILY RETRY of a compat candidate (2026-12-10; the patch track's is retryTargets above). Before it, a fix started only when the patch
 * check's failure was NEW: on 2026-12-08 Claude's refused login and the day's
 * cap stopped every try, every later check found the same failure "known",
 * and no fix ran again while the break reached Stable. Now a failure still
 * failing gets one new try per target a UTC day:
 *   failing  "branch/channel" groups failing now or carried from the last
 *            report (patchCheckReport.mjs --failing-out)
 *   runs     today's runs of patch-fix.yml (compat: compat-candidate.yml),
 *            [{ id, title, createdAt }]
 *   refused  ids of runs whose Claude login was refused (patch only)
 *   started  targets this patch check started already (its NEW step)
 * Targets as `targets` names them: live when any channel fails there, main
 * when Stable or PTB fails there, main-canary when only main's Canary fails; compat: live when live
 * fails on any channel. A target is tried today when a run of its title was
 * created today (UTC), except a refused run older than REFUSED_RETRY_MS.
 * patch-fix.yml has its own budget (patchFix.mjs budget); this is the compat retry only.
 */
export function retryCompat({ failing = [], runs = [], refused = [], started = [], now = Date.now(), compat = false }) {
    const has = g => failing.includes(g);
    const day = new Date(now).toISOString().slice(0, 10);
    const today = runs.filter(r => r && typeof r.title === "string" && String(r.createdAt ?? "").slice(0, 10) === day);
    const refusedIds = new Set(refused.map(String));
    const tried = match => today.some(r => match(r.title)
        && (!refusedIds.has(String(r.id)) || now - Date.parse(r.createdAt) < REFUSED_RETRY_MS));
    if (compat) {
        if (!CHANNELS.some(c => has(`live/${c}`)) || started.includes("live")) return [];
        return tried(t => t.startsWith("Compat candidate") && !t.includes("dry run")) ? [] : ["live"];
    }
    const want = [];
    if (has("live/stable") || has("live/ptb") || has("live/canary")) want.push("live");
    if (has("main/stable") || has("main/ptb")) want.push("main");
    else if (has("main/canary")) want.push("main-canary");
    return want.filter(t => !started.includes(t) && !tried(title => title === FIX_TITLES[t]));
}

/* ================================================================ version == */

const parse = v => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? "").trim()); return m ? m.slice(1).map(Number) : null; };
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** One patch above the higher of base and main, skipping taken tags. */
export function hotfixVersion(base, main, taken = []) {
    const a = parse(base), b = parse(main);
    if (!a) throw new Error(`not a version: ${base}`);
    let v = b && cmp(b, a) > 0 ? [...b] : [...a];
    const used = new Set(taken.map(t => String(t).replace(/^v/, "")));
    do { v = [v[0], v[1], v[2] + 1]; } while (used.has(v.join(".")));
    return v.join(".");
}

/* ================================================================== notes == */


/** The release notes of a hotfix. Plain, short, no promise beyond what the gate proved. */
export function hotfixNotes(version, gate) {
    const features = [...new Set((gate?.changes ?? []).flatMap(c => c.features ?? []))].map(f => String(f).replace(/-/g, " "));
    return [
        `# Subline ${version}`,
        "",
        "Keeps Subline working after Discord's latest update.",
        "",
        features.length ? `Fixed: ${features.join(", ")}.` : "Fixed: the parts of Subline a Discord update stopped.",
        "Nothing else changes. Subline updates by itself; there is nothing to download.",
        ""
    ].join("\n");
}

/* ================================================================== event == */

const fm = v => String(v ?? "");

/** Where Subline's own patches live; their `surface` texts name each patch, in order. */
export const SURFACES_FILE = "src/userplugins/vcTranslate/surfaces/patches.ts";

/**
 * A short plain name for a patch's place, from its `surface` text:
 * "forum post card title (in place)" gives "Forum post card title". The owner
 * page and the mail show it, so "find of patch 4" is never all a person reads.
 */
export function surfaceName(text) {
    let s = String(text ?? "").split(" (")[0].split(", ")[0].trim();
    const head = s.split(": ")[0];
    if (head !== s && head.split(" ").length >= 3) s = head;
    s = s.slice(0, 80);
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

/** The names of Subline's patches, in the order the plugin ships them (index.tsx maps SURFACE_PATCHES in order). */
export function surfaceNames(source) {
    const names = [];
    for (const m of String(source ?? "").matchAll(/^ {8}surface: "((?:[^"\\]|\\.)*)",?$/gm)) names.push(surfaceName(m[1].replace(/\\"/g, "\"")));
    return names;
}

/** The relay's POST /v1/watch/fix body. */
export function eventPayload({ kind, id, target, runUrl, version = null, baseVersion = null, branch = null, commit = null, reason = null, diff = null, bundle = null, failing = null, track = null, extraGates = [], extraChanges = [], names = [], scope = null }) {
    const changes = [];
    for (const c of bundle?.changes ?? []) {
        const name = c.plugin === "VcTranslate" && names[c.index] ? { name: names[c.index] } : {};
        if (c.find) changes.push({ plugin: c.plugin, what: `find of patch ${c.index + 1}`, ...name, old: fm(c.find.old), new: fm(c.find.new), stable: c.stable, features: c.features ?? [] });
        for (const m of c.matches ?? []) changes.push({ plugin: c.plugin, what: `match ${m.j + 1} of patch ${c.index + 1}`, ...name, old: fm(m.old), new: fm(m.new), stable: c.stable, features: c.features ?? [] });
        if (c.other) changes.push({ plugin: c.plugin, what: `patch ${c.index + 1} (more than its find/match)`, ...name, old: "", new: "changed", stable: c.stable, features: c.features ?? [] });
    }
    // The behavioural gates (2026-12-18). The relay publishes a live patch fix by
    // itself only with every one of them present and passing (relay/src/fixes.ts).
    const gates = [];
    if (diff) gates.push({ name: "Changed files are patch definitions", ok: !!diff.ok, detail: (diff.problems ?? []).join("; ") });
    if (bundle) {
        if (bundle.scope) gates.push({ name: "Restores existing features only", ok: !!bundle.scope.ok, detail: (bundle.scope.problems ?? []).join("; ") });
        if (bundle.built) gates.push({ name: "Built mod differs only in patch files", ok: !!bundle.built.ok, detail: (bundle.built.refused ?? []).slice(0, 5).join(", ") });
        const unparsable = CHANNELS.flatMap(ch => (bundle.channels?.[ch]?.parse?.unparsable ?? []).map(id => `${NAME[ch]} module ${id}`));
        if (bundle.channels) gates.push({ name: "Patched code still parses", ok: unparsable.length === 0 && CHANNELS.every(ch => bundle.channels?.[ch]?.parse?.ok !== false), detail: unparsable.slice(0, 5).join(", ") });
        for (const ch of CHANNELS) {
            const r = bundle.channels?.[ch];
            if (!r) continue;
            gates.push({ name: `${NAME[ch]} ${r.build ?? ""} patch check`.replace("  ", " "), ok: !!r.ok, detail: r.ok ? "" : `${r.failed.length} still fail` });
            if (r.code) gates.push({ name: `${NAME[ch]} ${r.build ?? ""} code unchanged outside the fixed patches`.replace("  ", " "), ok: !!r.code.ok, detail: r.code.ok ? "" : `modules ${(r.code.refused ?? []).map(x => x.id).slice(0, 5).join(", ")} differ` });
        }
    }
    changes.push(...(extraChanges ?? []));
    gates.push(...(extraGates ?? []));
    const builds = {};
    for (const ch of CHANNELS) { const b = bundle?.channels?.[ch]?.build ?? failing?.builds?.[ch] ?? (extraGates ?? []).find(g => Number.isInteger(g.build) && g.channel === ch)?.build; if (Number.isInteger(b)) builds[ch] = b; }
    return {
        v: 1, kind, ...(track ? { track } : {}), ...(scope === "canary" || scope === "early" ? { scope } : {}), id, target, runUrl, version, baseVersion, branch, commit, reason,
        failing: (failing?.rows ?? []).slice(0, 50), changes: changes.slice(0, 30), gates: gates.slice(0, 20).map(({ name, ok, detail }) => ({ name, ok, detail: detail ?? "" })), builds
    };
}

/* =============================================================== features == */

/** The relay's feature names, kept in step with SURFACES_FILE's finds. */
export const FEATURES_FILE = "relay/src/features.ts";

/** A find literal's value from its source text ("…", '…' or a plain template), or null. */
export function literalText(ts, source) {
    const sf = ts.createSourceFile("x.ts", `x=${source}`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const st = sf.statements[0];
    const init = st && ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) ? st.expression.right : null;
    return init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) ? init.text : null;
}

/** [start, end) of `export const NAME ... = {` up to its closing "\n};", or null. */
function tableAt(text, name) {
    const start = text.search(new RegExp(`^(?:export )?const ${name}\\b`, "m"));
    if (start === -1) return null;
    const end = text.indexOf("\n};", start);
    return end === -1 ? null : [start, end];
}

/**
 * features.ts with FIND_FEATURES following each changed find: the entry
 * keyed by the old find is keyed by the new one (same features), aliases
 * that pointed at the old one point at the new one, and the old find is
 * added as an alias (released versions still ship it). Pure. A find the
 * table does not know (an intl find, listed hashed) is left alone and
 * named in `unknown`.
 */
export function findFeaturesUpdate(featuresText, changes) {
    let text = String(featuresText);
    const followed = [], unknown = [];
    for (const c of changes ?? []) {
        if (typeof c?.old !== "string" || typeof c?.new !== "string" || c.old === c.new) continue;
        const ff = tableAt(text, "FIND_FEATURES");
        const oldKey = `\n    ${JSON.stringify(c.old)}: [`, newKey = `\n    ${JSON.stringify(c.new)}: [`;
        const at = ff ? text.indexOf(oldKey, ff[0]) : -1;
        if (!ff || at === -1 || at > ff[1] || text.slice(ff[0], ff[1]).includes(newKey)) { unknown.push(c.old); continue; }
        text = text.slice(0, at) + newKey + text.slice(at + oldKey.length);
        const raw = tableAt(text, "RAW_INTL_FINDS");
        if (raw) {
            let block = text.slice(raw[0], raw[1]).split(`: ${JSON.stringify(c.old)}`).join(`: ${JSON.stringify(c.new)}`);
            if (!block.includes(`\n    ${JSON.stringify(c.old)}: `)) {
                const body = block.replace(/\s+$/, "");
                block = `${body}${body.endsWith("{") ? "" : ","}\n    // A patch fix changed this find; released versions still report the old text.\n    ${JSON.stringify(c.old)}: ${JSON.stringify(c.new)}`;
            }
            text = text.slice(0, raw[0]) + block + text.slice(raw[1]);
        }
        followed.push({ old: c.old, new: c.new });
    }
    return { text, followed, unknown };
}

/**
 * The changed finds of SURFACES_FILE between two texts, as values: each patch
 * paired with the one of the same `surface` text, both finds plain strings.
 * No shape rule: whatever else changed, the relay's names follow the finds.
 */
export function findChanges(ts, baseText, headText) {
    const none = () => ({ printed: "" });
    const a = patchObjects(ts, baseText, SURFACES_FILE, none), b = patchObjects(ts, headText, SURFACES_FILE, none);
    const out = [];
    for (const x of a) {
        if (!x.surface || !x.find || x.find.text.startsWith("/")) continue;
        const same = b.filter(y => y.surface === x.surface);
        if (same.length !== 1 || !same[0].find || same[0].find.text.startsWith("/")) continue;
        if (same[0].find.text !== x.find.text) out.push({ old: x.find.text, new: same[0].find.text });
    }
    return out;
}

/* ================================================================== reuse == */

/** The patch-shaped objects of one file: { node, surface, find, literals, blank }. */
function patchObjects(ts, text, fileName, blankLiterals) {
    const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
    const prop = (o, name) => o.properties.find(p => ts.isPropertyAssignment(p) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
    const isLiteral = n => ts.isStringLiteral(n) || ts.isRegularExpressionLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
    const out = [];
    const visit = node => {
        if (ts.isObjectLiteralExpression(node) && prop(node, "find") && prop(node, "replacement")) {
            const find = prop(node, "find").initializer;
            const surface = prop(node, "surface")?.initializer;
            // Every find/match literal inside, in source order (the gate's own rule: blankLiterals).
            const literals = [];
            const walk = n => {
                if (ts.isObjectLiteralExpression(n)) {
                    for (const p of n.properties) {
                        if (!ts.isPropertyAssignment(p) || !p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) continue;
                        const name = p.name.text;
                        const patchy = (name === "find" && prop(n, "replacement")) || (name === "match" && prop(n, "replace"));
                        if (patchy && isLiteral(p.initializer)) literals.push(p.initializer);
                    }
                }
                ts.forEachChild(n, walk);
            };
            walk(node);
            const objText = node.getText(sf);
            out.push({
                start: node.getStart(sf), end: node.end, sf,
                surface: surface && ts.isStringLiteral(surface) ? surface.text : null,
                find: isLiteral(find) ? { text: ts.isRegularExpressionLiteral(find) ? find.getText(sf) : find.text } : null,
                literals: literals.map(l => ({ start: l.getStart(sf), end: l.end, text: l.getText(sf) })),
                blank: blankLiterals(ts, `x=${objText}`, fileName).printed
            });
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

/**
 * One file: the live text with main's find/match texts for each patch whose
 * find is in `finds` (the failing rows), where main has the same patch
 * (same surface, or the only one of the same shape) differing in nothing but
 * find/match texts. Pure. Returns { text, changes: [{ surface, old, new }] }.
 */
export function reuseLiterals(ts, blankLiterals, liveText, mainText, fileName, finds) {
    const live = patchObjects(ts, liveText, fileName, blankLiterals);
    const main = patchObjects(ts, mainText, fileName, blankLiterals);
    const edits = [];
    const changes = [];
    for (const l of live) {
        if (!l.find || !finds.includes(l.find.text)) continue;
        const same = l.surface !== null
            ? main.filter(m => m.surface === l.surface)
            : main.filter(m => m.surface === null && m.blank === l.blank);
        if (same.length !== 1) continue;
        const m = same[0];
        if (m.blank !== l.blank || m.literals.length !== l.literals.length) continue;
        l.literals.forEach((lit, i) => {
            if (lit.text === m.literals[i].text) return;
            edits.push({ start: lit.start, end: lit.end, text: m.literals[i].text });
            changes.push({ surface: l.surface, old: lit.text, new: m.literals[i].text });
        });
    }
    let text = liveText;
    for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    return { text, changes };
}

/**
 * vencordRewrites.mjs: live with main's UPSTREAM_PATCH_FIXES list, and with
 * main's text for every top-level constant that list names (each entry keeps
 * its anchor in a constant above the list): a constant live lacks is added
 * above live's list, one live has with other text takes main's. Pure; the
 * caller checks both pin the same Vencord. The gate judges the result.
 */
export function reuseUpstream(ts, upstreamArray, liveText, mainText) {
    const parse = t => ts.createSourceFile("vencordRewrites.mjs", t, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const sl = parse(liveText), sm = parse(mainText);
    const al = upstreamArray(ts, sl), am = upstreamArray(ts, sm);
    if (!al || !am) return { text: liveText, changed: false };
    const consts = sf => {
        const m = new Map();
        for (const st of sf.statements) {
            if (!ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) continue;
            const d = st.declarationList.declarations[0];
            if (ts.isIdentifier(d.name)) m.set(d.name.text, st);
        }
        return m;
    };
    const cl = consts(sl), cm = consts(sm);
    const named = new Set();
    const visit = n => { if (ts.isIdentifier(n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) named.add(n.text); ts.forEachChild(n, visit); };
    visit(am);
    const edits = [];
    const listStmt = (() => { let n = al; while (n.parent && n.parent !== sl) n = n.parent; return n; })();
    for (const name of named) {
        const m = cm.get(name);
        if (!m) continue;
        const want = m.getText(sm);
        const l = cl.get(name);
        if (!l) edits.push({ start: listStmt.getStart(sl), end: listStmt.getStart(sl), text: want + "\n\n" });
        else if (l.getText(sl) !== want) edits.push({ start: l.getStart(sl), end: l.end, text: want });
    }
    const a = al.getText(sl), b = am.getText(sm);
    if (a !== b) edits.push({ start: al.getStart(sl), end: al.end, text: b });
    if (edits.length === 0) return { text: liveText, changed: false };
    let text = liveText;
    for (const e of edits.sort((x, y) => y.start - x.start || y.end - x.end)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    return { text, changed: true };
}

/** The reuse command: edits the working tree of `repo`. 0 when something changed, 3 when not. */
async function reuseFromMain(repo, mainRef, failing) {
    const { execFileSync } = await import("node:child_process");
    const { createRequire } = await import("node:module");
    const gate = await import("./patchFixGate.mjs");
    const ts = createRequire(join(dirname(fileURLToPath(import.meta.url)), "..", "installer", "package.json"))("typescript");
    const git = args => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const show = path => { try { return git(["show", `${mainRef}:${path}`]); } catch { return null; } };
    const rows = failing?.rows ?? [];
    let changed = 0;
    const sublineFinds = [...new Set(rows.filter(r => r.plugin === "VcTranslate").map(r => r.find))];
    if (sublineFinds.length) {
        const files = git(["ls-files", "src/userplugins/vcTranslate"]).split("\n").filter(p => p && gate.fileRule(p) === "plugin");
        for (const path of files) {
            const mainText = show(path);
            if (mainText === null) continue;
            const liveText = readFileSync(join(repo, path), "utf8");
            const r = reuseLiterals(ts, gate.blankLiterals, liveText, mainText, path, sublineFinds);
            if (!r.changes.length) continue;
            writeFileSync(join(repo, path), r.text);
            for (const c of r.changes) console.log(`${path}: ${c.surface ?? "patch"}: ${c.old} -> ${c.new}`);
            changed += r.changes.length;
        }
    }
    if (rows.some(r => r.plugin !== "VcTranslate")) {
        const pin = "installer/vencord.pin.json", rw = "installer/scripts/vencordRewrites.mjs";
        const samePin = (() => { try { return JSON.parse(show(pin) ?? "null")?.commit === JSON.parse(readFileSync(join(repo, pin), "utf8")).commit; } catch { return false; } })();
        const mainText = show(rw);
        if (samePin && mainText !== null) {
            const r = reuseUpstream(ts, gate.upstreamArray, readFileSync(join(repo, rw), "utf8"), mainText);
            if (r.changed) { writeFileSync(join(repo, rw), r.text); console.log(`${rw}: main's UPSTREAM_PATCH_FIXES`); changed++; }
        } else if (!samePin) console.log("A Vencord patch fails, and main pins another Vencord: main's upstream fixes are not reused.");
    }
    console.log(changed ? `Reused ${changed} find/match text(s) from main.` : "Main has no fix for these patches.");
    return changed ? 0 : 3;
}

/* ================================================================= drills == */

/**
 * THE DRILLS (patch-fix.yml target drill, weekly and by hand): a copy of the
 * live code with patches broken on purpose, then the whole track (fix, every
 * gate, real Discord, a draft, a DRY-RUN publish). Each kind is a break the
 * machine must be able to fix by itself:
 *   find     one Subline find (postTitleRef: -> postTitleReference:)
 *   vencord  a Vencord-owned patch (MessageEventsAPI's find, through an
 *            UPSTREAM_PATCH_FIXES entry): a break like BadgeAPI's, Canary 697926
 *   helper   a constant Subline's matches are built from (PARSER_FN): the fix
 *            must change a constant, not a find/match text
 *   multi    all three at once
 */
export const DRILL_KINDS = ["find", "vencord", "helper", "multi"];
export const DRILL_FIND = { from: 'find: "postTitleRef:",', to: 'find: "postTitleReference:",' };
export const DRILL_HELPER = { from: "const PARSER_FN = String.raw`function\\(\\)\\{[^{}]*\\}`;", to: "const PARSER_FN = String.raw`function\\(\\)\\{sublineDrill[^{}]*\\}`;" };
export const DRILL_VENCORD = {
    anchor: "export const UPSTREAM_PATCH_FIXES = [\n",
    entry: "    // DRILL: MessageEventsAPI's find broken on purpose (patch-fix.yml target drill, kind vencord).\n"
        + "    { file: \"src/plugins/_api/messageEvents.ts\", what: \"DRILL: MessageEventsAPI find broken on purpose\", from: 'find: \".handleSendMessage,onResize:\",', to: 'find: \".handleSendMessage,onResizeSublineDrill:\",' },\n"
};

const once = (text, from, file) => {
    const n = text.split(from).length - 1;
    if (n !== 1) throw new Error(`drill: ${file} holds the text to break ${n} times, not once: ${from}`);
};

/** The texts of a drill's base: { patches, rewrites, what }. Throws when an anchor is not there exactly once. */
export function drillBreak(kind, { patches, rewrites }) {
    if (!DRILL_KINDS.includes(kind)) throw new Error(`drill: unknown kind ${kind}`);
    const what = [];
    let p = patches, r = rewrites;
    if (kind === "find" || kind === "multi") { once(p, DRILL_FIND.from, SURFACES_FILE); p = p.replace(DRILL_FIND.from, DRILL_FIND.to); what.push("Subline find postTitleRef: -> postTitleReference:"); }
    if (kind === "helper" || kind === "multi") { once(p, DRILL_HELPER.from, SURFACES_FILE); p = p.replace(DRILL_HELPER.from, DRILL_HELPER.to); what.push("constant PARSER_FN broken (5 parser matches)"); }
    if (kind === "vencord" || kind === "multi") { once(r, DRILL_VENCORD.anchor, "vencordRewrites.mjs"); r = r.replace(DRILL_VENCORD.anchor, DRILL_VENCORD.anchor + DRILL_VENCORD.entry); what.push("Vencord MessageEventsAPI find broken through UPSTREAM_PATCH_FIXES"); }
    return { patches: p, rewrites: r, what };
}

/* ================================================================== boot == */

/**
 * The boot gate from scripts/bootCheck.mjs reports (one per channel): real
 * Discord starts with the candidate's add-on and Subline runs, and, when the
 * report carries it (--translate), a test message is translated end to end.
 * reports: [{ channel, verdict, why, translate?, withAddon?: { buildNumber, errors } }]
 * Returns { ok, pipeline (could not tell, not the fix), why, channels, gates, errors }.
 */
export function bootSummary(reports, wanted = CHANNELS) {
    const channels = [], gates = [], errors = [];
    let fail = false, unsure = false;
    for (const ch of wanted) {
        const r = (reports ?? []).find(x => x && x.channel === ch);
        if (!r) { unsure = true; channels.push({ channel: ch, build: null, verdict: "no report", why: "the boot check left no report" }); continue; }
        const build = Number.isInteger(r.withAddon?.buildNumber) ? r.withAddon.buildNumber : Number.isInteger(Number(r.withAddon?.buildNumber)) ? Number(r.withAddon.buildNumber) : null;
        const translates = r.translate && typeof r.translate === "object";
        const name = `${NAME[ch]} ${build ?? ""} Discord starts${translates ? " and translates" : ""}`.replace("  ", " ");
        channels.push({ channel: ch, build, verdict: r.verdict, why: String(r.why ?? "") });
        gates.push({ name, ok: r.verdict === "pass", detail: r.verdict === "pass" ? "" : `${r.verdict}: ${String(r.why ?? "").slice(0, 200)}` });
        if (r.verdict === "fail") { fail = true; errors.push(...(r.withAddon?.errors ?? []).slice(0, 10).map(e => `${ch}: ${e}`)); }
        else if (r.verdict !== "pass") unsure = true;
    }
    const why = fail ? `Discord with the candidate's add-on failed on ${channels.filter(c => c.verdict === "fail").map(c => c.channel).join(", ")}`
        : unsure ? `the boot check could not tell on ${channels.filter(c => c.verdict !== "pass").map(c => c.channel).join(", ")} (Discord, Cloudflare or the network)` : "";
    return { ok: !fail && !unsure, pipeline: !fail && unsure, why, channels, gates, errors };
}

/* =============================================================== refusal == */

const clip = (t, n) => { const x = String(t ?? ""); return x.length > n ? x.slice(0, n) + `\n[... ${x.length - n} more characters]` : x; };

/**
 * What the next try is told about a refused one (the refusal feedback loop,
 * 2026-12-18): the gate that refused, on which channel, the patched code that
 * differs, the tests that broke, the boot verdicts, and the change itself.
 * Inputs are the gate files of the refused run (any may be missing).
 * Returns { line: one line for logs and the owner page, text: markdown }.
 */
export function refusalText({ diff = null, bundle = null, tests = null, boot = null, why = "", change = "" } = {}) {
    const parts = [];
    let line = why || "";
    if (diff && !diff.ok) {
        line ||= `Changed files are patch definitions: ${(diff.problems ?? []).join("; ")}`;
        parts.push("### Refused by: Changed files are patch definitions", "", ...(diff.problems ?? []).map(p => `- ${p}`), "");
    }
    if (bundle && !bundle.ok) {
        const r = bundle.refusal ?? { gate: "Behaviour gate", channel: null, detail: (bundle.problems ?? []).join("; ") };
        line ||= `${r.gate}${r.channel ? ` (${r.channel})` : ""}: ${String(r.detail).split("\n")[0].slice(0, 300)}`;
        parts.push(`### Refused by: ${r.gate}${r.channel ? ` on ${r.channel}` : ""}`, "", ...(bundle.problems ?? []).slice(0, 12).map(p => `- ${p}`), "", "```", clip(r.detail, 6000), "```", "");
    }
    if (tests && !tests.ok) {
        const names = (tests.blocking ?? []).slice(0, 15);
        line ||= `Unit tests: ${names.length} test(s) passed before the fix and fail with it: ${names.slice(0, 3).join("; ")}`;
        parts.push("### Refused by: Unit tests (passed before the fix, fail with it, 3 more runs each)", "", ...names.map(n => `- ${n}`), "", "```", clip(tests.output ?? "", 6000), "```", "");
    }
    if (boot && !boot.ok) {
        line ||= `Discord starts and translates: ${boot.why ?? "failed"}`;
        parts.push("### Refused by: Real Discord with the built add-on", "", String(boot.why ?? ""), "", ...(boot.channels ?? []).map(c => `- ${c.channel} ${c.build ?? ""}: ${c.verdict}: ${c.why}`), "", "```", clip((boot.errors ?? []).join("\n"), 3000), "```", "");
    }
    if (!parts.length && why) parts.push(`### Refused: ${why}`, "");
    if (change) parts.push("### The refused change (git diff against the code it fixes)", "", "```diff", clip(change, 8000), "```", "");
    return { line: (line || "A gate refused the fix.").replace(/\s+/g, " ").slice(0, 400), text: parts.join("\n").slice(0, 24000) };
}

/* =================================================================== main == */

async function main(argv) {
    const [cmd, ...rest] = argv;
    const arg = name => { const i = rest.indexOf(name); return i === -1 ? null : rest[i + 1]; };
    if (cmd === "targets") {
        const canaryNew = arg("--canary-new") ? (existsSync(arg("--canary-new")) ? readFileSync(arg("--canary-new"), "utf8").split("\n").filter(Boolean) : []) : null;
        const list = targetsFrom(resolve(arg("--dir")), String(arg("--channels") ?? CHANNELS.join(" ")).split(/[\s,]+/).filter(Boolean), { anyChannel: rest.includes("--any-channel"), canaryNew });
        if (list.length) console.log(list.join("\n"));
        return 0;
    }
    if (cmd === "need") {
        const f = failingRows(resolve(arg("--dir")));
        if (arg("--failing")) writeFileSync(arg("--failing"), JSON.stringify(f));
        const feedback = arg("--feedback") && existsSync(arg("--feedback")) ? readFileSync(arg("--feedback"), "utf8") : "";
        if (arg("--brief")) writeFileSync(arg("--brief"), brief(f.rows, { bundleDir: arg("--bundles") ?? "bundles", trusted: arg("--trusted") ?? "$TRUSTED", feedback, attempt: Number(arg("--attempt") ?? 1) || 1 }));
        const v = needVerdict(f.rows, { canary: rest.includes("--canary") });
        console.log(v === 0 ? `A fix is due: ${f.rows.length} failing patch check(s).` : v === 3 ? "Only Canary fails: no fix yet (waits until PTB has the change)." : "Nothing fails: no fix needed.");
        return v;
    }
    if (cmd === "scope") {
        const f = readJson(arg("--failing"), { rows: [] });
        const s = rest.includes("--force-early") ? "early" : earlyScope(Array.isArray(f?.rows) ? f.rows : [], f?.builds ?? {});
        if (s) console.log(s);
        return 0;
    }
    if (cmd === "claude-why") {
        let messages = null;
        try { messages = JSON.parse(readFileSync(arg("--file"), "utf8")); } catch { messages = null; }
        const why = claudeWhy(messages);
        if (why) console.log(why);
        return 0;
    }
    if (cmd === "claude-refused") {
        let messages = null;
        try { messages = JSON.parse(readFileSync(arg("--file"), "utf8")); } catch { messages = null; }
        return claudeRefused(messages) ? 0 : 3;
    }
    if (cmd === "retry") {
        const lines = f => (f && existsSync(f) ? readFileSync(f, "utf8").split("\n").map(s => s.trim()).filter(Boolean) : []);
        const runs = readJson(arg("--runs"), null);
        if (!Array.isArray(runs)) throw new Error("--runs: no list of runs");
        const started = String(arg("--started") ?? "").split(/[\s,]+/).filter(Boolean);
        const now = arg("--now") ? Date.parse(arg("--now")) : Date.now();
        const list = rest.includes("--compat")
            ? retryCompat({ failing: lines(arg("--failing")), runs, started, now, compat: true })
            : retryTargets({ tokens: targetTokens(resolve(arg("--dir")), String(arg("--channels") ?? CHANNELS.join(" ")).split(/[\s,]+/).filter(Boolean)), runs, exempt: lines(arg("--exempt")), started, now });
        if (list.length) console.log(list.join("\n"));
        return 0;
    }
    if (cmd === "target-tokens") {
        const t = targetTokens(resolve(arg("--dir")), String(arg("--channels") ?? CHANNELS.join(" ")).split(/[\s,]+/).filter(Boolean));
        console.log((t[arg("--target")] ?? []).join(" "));
        return 0;
    }
    if (cmd === "tokens") {
        console.log(buildTokens(readJson(arg("--failing"), { rows: [] })?.rows ?? []).join(" "));
        return 0;
    }
    if (cmd === "budget") {
        const lines = f => (f && existsSync(f) ? readFileSync(f, "utf8").split("\n").map(s => s.trim()).filter(Boolean) : []);
        const runs = readJson(arg("--runs"), null);
        if (!Array.isArray(runs)) throw new Error("--runs: no list of runs");
        const since = arg("--since") ? Date.parse(arg("--since")) : null;
        if (since !== null && !Number.isFinite(since)) throw new Error("--since: not a time");
        const r = budget({ since,
            kind: arg("--kind"), tokens: String(arg("--tokens") ?? "").split(/[\s,]+/).filter(Boolean), runs, exempt: lines(arg("--exempt")),
            selfId: arg("--self"), now: arg("--now") ? Date.parse(arg("--now")) : Date.now(),
            windowMs: arg("--window-hours") ? Number(arg("--window-hours")) * 3600_000 : null
        });
        process.stdout.write(JSON.stringify(r));
        return 0;
    }
    if (cmd === "drill") {
        const repo = resolve(arg("--repo") ?? ".");
        const pf = join(repo, SURFACES_FILE), rf = join(repo, "installer", "scripts", "vencordRewrites.mjs");
        const r = drillBreak(arg("--kind"), { patches: readFileSync(pf, "utf8"), rewrites: readFileSync(rf, "utf8") });
        writeFileSync(pf, r.patches);
        writeFileSync(rf, r.rewrites);
        console.log(r.what.join("; "));
        return 0;
    }
    if (cmd === "boot") {
        const dir = resolve(arg("--dir"));
        const reports = CHANNELS.map(ch => readJson(join(dir, `boot-${ch}.json`))).filter(Boolean);
        const r = bootSummary(reports);
        if (arg("--out")) writeFileSync(arg("--out"), JSON.stringify(r, null, 2));
        if (arg("--gates")) writeFileSync(arg("--gates"), JSON.stringify(r.gates));
        console.log(r.ok ? "Discord started with the candidate on every channel." : r.why);
        return r.ok ? 0 : r.pipeline ? 2 : 1;
    }
    if (cmd === "refusal") {
        const change = arg("--change") && existsSync(arg("--change")) ? readFileSync(arg("--change"), "utf8") : "";
        const r = refusalText({
            diff: arg("--gate-diff") ? readJson(arg("--gate-diff")) : null, bundle: arg("--gate-bundle") ? readJson(arg("--gate-bundle")) : null,
            tests: arg("--tests") ? readJson(arg("--tests")) : null, boot: arg("--boot") ? readJson(arg("--boot")) : null,
            why: arg("--why") ?? "", change
        });
        if (arg("--out")) writeFileSync(arg("--out"), r.text);
        console.log(r.line);
        return 0;
    }
    if (cmd === "version") {
        console.log(hotfixVersion(arg("--base"), arg("--main"), String(arg("--taken") ?? "").split(/\s+/).filter(Boolean)));
        return 0;
    }
    if (cmd === "notes") {
        process.stdout.write(hotfixNotes(arg("--version"), readJson(arg("--gate"))));
        return 0;
    }
    if (cmd === "event") {
        const env = process.env;
        const runUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY ?? "surfer05/subline-dev"}/actions/runs/${env.GITHUB_RUN_ID ?? "0"}`;
        const payload = eventPayload({
            kind: arg("--kind"), id: arg("--id"), target: arg("--target"), runUrl,
            version: arg("--version"), baseVersion: arg("--base-version"), branch: arg("--branch"), commit: arg("--commit"), reason: arg("--reason"),
            diff: arg("--gate-diff") ? readJson(arg("--gate-diff")) : null,
            bundle: arg("--gate-bundle") ? readJson(arg("--gate-bundle")) : null,
            failing: arg("--failing") ? readJson(arg("--failing")) : null,
            track: arg("--track"), extraGates: arg("--gates") ? readJson(arg("--gates"), []) : [], extraChanges: arg("--changes") ? readJson(arg("--changes"), []) : [],
            names: existsSync(SURFACES_FILE) ? surfaceNames(readFileSync(SURFACES_FILE, "utf8")) : [],
            scope: arg("--scope")
        });
        process.stdout.write(JSON.stringify(payload));
        return 0;
    }
    if (cmd === "features") {
        const repo = resolve(arg("--repo") ?? ".");
        const { execFileSync } = await import("node:child_process");
        const { createRequire } = await import("node:module");
        const gate = await import("./patchFixGate.mjs");
        const ts = createRequire(join(dirname(fileURLToPath(import.meta.url)), "..", "installer", "package.json"))("typescript");
        const base = execFileSync("git", ["-C", repo, "show", `${arg("--base") ?? "HEAD"}:${SURFACES_FILE}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        const changes = findChanges(ts, base, readFileSync(join(repo, SURFACES_FILE), "utf8"));
        const u = findFeaturesUpdate(readFileSync(join(repo, FEATURES_FILE), "utf8"), changes);
        for (const f of u.followed) console.log(`${FEATURES_FILE}: ${f.old} -> ${f.new}`);
        for (const f of u.unknown) console.log(`${FEATURES_FILE}: find not in FIND_FEATURES, left alone: ${f}`);
        if (!u.followed.length) return 3;
        writeFileSync(join(repo, FEATURES_FILE), u.text);
        return 0;
    }
    if (cmd === "reuse") {
        return reuseFromMain(resolve(arg("--repo") ?? "."), arg("--main") ?? "origin/main", readJson(arg("--failing"), { rows: [] }));
    }
    console.error("usage: patchFix.mjs targets|need|scope|reuse|features|version|notes|event|retry|target-tokens|tokens|budget|refusal ...");
    return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(`patchFix: ${e?.message ?? e}`); process.exit(2); });
}
