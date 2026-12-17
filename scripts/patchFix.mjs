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
 *   need --dir DIR [--brief FILE] [--failing FILE] [--canary]
 *       DIR holds <channel>.json from checkPatches --json for one build.
 *       Exit 0 when Stable or PTB fails (a fix is needed), 3 when only Canary
 *       fails, 4 when nothing fails. --canary (a Canary fix run, and every
 *       live run): any failing channel is exit 0. Writes the agent's brief
 *       and the failing rows (JSON, for the relay) when asked.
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
 *       no try: the cap and the daily retry leave it out.
 *
 *   retry --failing FILE --runs FILE [--refused FILE] [--started "live main"] [--compat] [--now ISO]
 *       The daily retry of a failure still failing (retryTargets): the
 *       targets to start a fix for now, one per line (compat: "live" when a
 *       compat candidate is due). Nothing when today has a try already.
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
 *         [--track patch|compat|boot|watch|site] [--gates F] [--changes F] [--scope canary|early]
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

/** What the fix agent is told: the failing patches, where the bundles are, and its rules. */
export function brief(rows, { bundleDir = "bundles", trusted = "$TRUSTED" } = {}) {
    const lines = [
        "# A Discord update broke some of Subline's webpack patches",
        "",
        "Fix them. The failing patches, per Discord channel and build:",
        ""
    ];
    for (const r of rows) lines.push(`- ${NAME[r.channel]} ${r.build ?? "?"}: plugin ${r.plugin}, find ${r.find}: ${r.why}${r.features.length ? ` (features: ${r.features.join(", ")})` : ""}`);
    lines.push(
        "",
        "## Rules (a script checks every one; a fix that breaks one is thrown away)",
        "",
        "1. Change ONLY the text of a patch's `find` or a replacement's `match`. Never `replace`, never other code, never a test, never a new file.",
        "   Subline's patches are in src/userplugins/vcTranslate/surfaces/patches.ts (and index.tsx).",
        "   A broken Vencord patch (plugin other than VcTranslate) is fixed by an entry in UPSTREAM_PATCH_FIXES in installer/scripts/vencordRewrites.mjs:",
        "   { file, what, from, to } where `from` is the exact text in the Vencord file (installer/build/vencord/<file>) and `to` the new text. Only the find or match text may differ.",
        "   Each of file/what/from/to is a plain string or template literal without ${}, or the NAME of a new top-level constant declared ABOVE the list:",
        "   `export const NAME = \`...\`;` or `export const NAME = [\"line\", \"line\", \"\"].join(\"\\n\");` (the shape the file already uses), used only by your entry.",
        "   Outside the list and the constants only its entries use, change nothing in that file (a script compares the rest and throws the fix away).",
        "2. The fix must match the OLD code and the NEW code: Stable may never get Discord's change, so its code must patch exactly as before.",
        "   Widen the pattern with an alternation, e.g. `variant:\"(?:text|body)-sm\\/medium\"`. Never drop what matches Stable today.",
        "3. Keep the same capture groups in the same order: `replace` refers to them ($1, $2).",
        "4. A non-global match must occur exactly once in its module; a find must hit exactly one module.",
        "5. Add one short comment line above a changed match: which Discord build changed what (e.g. `// PTB 661871 renamed text-* to body-*; both match.`).",
        "6. A `find` stays a plain string, never a regex, and longer than 8 characters (the plugin's tests require it). Pick literal text that the",
        "   code of every channel contains and that hits exactly one module. Only a `match` may use a regex (rule 2).",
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
        "Done when all three channels print \"All ... active patch checks pass\". If a fix is not possible by changing find/match text only",
        "(Discord removed the feature), change nothing and say why in one line."
    );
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
/** The patch-fix.yml step that marks a run whose Claude login was refused. */
export const REFUSED_STEP = "Claude refused the login (not a try)";

/**
 * The DAILY RETRY (2026-12-10). Before it, a fix started only when the patch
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
 * patch-fix.yml's own cap (MAX_RUNS a day) still holds.
 */
export function retryTargets({ failing = [], runs = [], refused = [], started = [], now = Date.now(), compat = false }) {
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
    }
    const gates = [];
    if (diff) gates.push({ name: "Only find/match text changed", ok: !!diff.ok, detail: (diff.problems ?? []).join("; ") });
    if (bundle) {
        gates.push({ name: "Patches identical except find/match", ok: !(bundle.problems ?? []).some(p => /changes more|number of patches|set of plugins/.test(p)), detail: "" });
        const stableProblems = (bundle.problems ?? []).filter(p => /Stable/.test(p));
        gates.push({ name: "Stable code unchanged", ok: stableProblems.length === 0, detail: stableProblems.join("; ") });
        const parseProblems = (bundle.problems ?? []).filter(p => /unparsable/.test(p));
        gates.push({ name: "Patched code still parses", ok: parseProblems.length === 0, detail: parseProblems.join("; ") });
        for (const ch of CHANNELS) {
            const r = bundle.channels?.[ch];
            if (r) gates.push({ name: `${NAME[ch]} ${r.build ?? ""} patch check`.replace("  ", " "), ok: !!r.ok, detail: r.ok ? "" : `${r.failed.length} still fail` });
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

/** The changed finds of SURFACES_FILE between two texts, as values, or null when the gate would refuse the change. */
export function findChanges(ts, judgeLiterals, baseText, headText) {
    const r = judgeLiterals(ts, baseText, headText, SURFACES_FILE);
    if (!r.ok) return null;
    return r.changes.filter(c => c.name === "find").map(c => ({ old: literalText(ts, c.old), new: literalText(ts, c.new) }))
        .filter(c => c.old !== null && c.new !== null);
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
        const files = git(["ls-files", "src/userplugins/vcTranslate"]).split("\n").filter(p => p && gate.fileRule(p) === "literals");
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
        if (arg("--brief")) writeFileSync(arg("--brief"), brief(f.rows, { bundleDir: arg("--bundles") ?? "bundles", trusted: arg("--trusted") ?? "$TRUSTED" }));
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
        const list = retryTargets({
            failing: lines(arg("--failing")), runs, refused: lines(arg("--refused")),
            started: String(arg("--started") ?? "").split(/[\s,]+/).filter(Boolean),
            now: arg("--now") ? Date.parse(arg("--now")) : Date.now(), compat: rest.includes("--compat")
        });
        if (list.length) console.log(list.join("\n"));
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
        const changes = findChanges(ts, gate.judgeLiterals, base, readFileSync(join(repo, SURFACES_FILE), "utf8"));
        if (changes === null) { console.log("features: the patch file changes more than find/match text; the gate will say so."); return 3; }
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
    console.error("usage: patchFix.mjs targets|need|scope|reuse|features|version|notes|event ...");
    return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(`patchFix: ${e?.message ?? e}`); process.exit(2); });
}
