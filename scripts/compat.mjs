#!/usr/bin/env node
/**
 * Helpers for the COMPATIBILITY TRACK (owner rule 2026-11-07: the Subline
 * users run must keep starting, and that never waits for feature work).
 * Pure where possible, tested in installer/tests/compat.test.ts.
 *
 *   newest-tag --tags FILE
 *       FILE: GitHub's /repos/Vendicated/Vencord/tags JSON. Prints
 *       "<tag> <version> <commit>" of the highest vX.Y.Z tag.
 *
 *   pin --file installer/vencord.pin.json --version X.Y.Z --commit SHA
 *       Rewrites the Vencord pin (the comment kept). Prints "old new".
 *
 *   bump --version X.Y.Z [--root DIR]
 *       Sets the version in package.json, installer/package.json and the
 *       add-on's ADDON_VERSION (installer/scripts/webManifest.mjs). All three
 *       must change, or nothing is written.
 *
 *   boot-decide --prev FILE --dir DIR --day YYYY-MM-DD --out FILE --alarms FILE
 *       After a live boot check: DIR holds bootCheck.mjs reports
 *       (<target>-<channel>.json). Writes the new state and the alarms
 *       (a FAIL new for that build and version; an inconclusive only when the
 *       one before was inconclusive too). Exit 0.
 *
 *   release-gate --feed FILE --zip FILE --version X.Y.Z --build ID
 *       The release gate: the feed manifest, the add-on zip and the build id
 *       must name the same version and build. Exit 1 with the reasons.
 *
 *   notes --version X.Y.Z --from A.B.C --to D.E.F
 *       The release notes of a compat release.
 *
 *   urgent-plan --urgent FILE --tag vX.Y.Z --live SHA
 *       FILE: vencordWatch.mjs decide --urgent (the upstream commits a model
 *       judged urgent, for code Subline ships). Which candidate brings the
 *       ones the live pin (SHA) lacks to users? Prints the kind, the ref and
 *       the due SHAs, one per line: "main" and the newest due commit when a
 *       due fix is in no Vencord tag yet (it must contain every due fix;
 *       0.2.12 shipped so, pin a846785), else "tag" and the tag: exit 0.
 *       None due: exit 3. GitHub unreadable, or the due fixes not on one
 *       line: exit 2. Reads GITHUB_TOKEN when set. Only such a fix starts a candidate from
 *       vencord-watch.yml (owner rule 2026-11-07: an ordinary Vencord release
 *       rides the next feature release).
 *
 *   prepared --live X.Y.Z --urgent FILE --tag vX.Y.Z --repo OWNER/NAME
 *       Is the next release (live + one patch) being prepared on branch
 *       next/release-<next> of --repo, and not yet tagged on
 *       subline-page/subline? A candidate takes that number, so none may
 *       start while it is. Every urgent fix in FILE, in a Vencord tag or
 *       not, is checked against that branch's Vencord pin; FILE lists the
 *       fixes after this checkout's pin (installer/vencord.pin.json, as
 *       vencordWatch.mjs read it). Prints the state (free, prepared,
 *       prepared-lacks, prepared-unread) and one line for the summary and
 *       the mail: exit 0. GitHub unreadable: exit 2. Reads GITHUB_TOKEN when set.
 *
 *   urgent-event --urgent FILE [--candidate TEXT]
 *       The relay event (track "watch") for the urgent fixes new to the issue.
 *       Its id hashes their SHAs, so the relay mails once. None new: exit 3.
 *
 *   fit-rewrites --rewrites FILE --main-rewrites FILE --vencord DIR [--write]
 *       THE LIVE RELEASE'S VENCORD FIXES ON A NEWER VENCORD (owner-page row
 *       31, 2026-12-18: compat 0.2.15 on v1.15.22 stopped at "Cannot rewrite
 *       chatButtons.ts ... found 0", because v1.15.22 already has that fix).
 *       FILE: the candidate's installer/scripts/vencordRewrites.mjs (the live
 *       release's). DIR: the new Vencord's untouched source. Each of FILE's
 *       UPSTREAM_PATCH_FIXES whose anchor is gone is checked: the new Vencord
 *       HAS it when the fix's result is there, or main's entry of the same
 *       file and name proves it (main's upstreamHasFix). Only those are
 *       skipped, and only on that exact file (its SHA-256): with --write a
 *       machine block (fitBlock) goes at the end of FILE. Anything else (the
 *       anchor changed, duplicated, the file gone) is left to stop the build
 *       with its cause. Prints one line per fix; exit 0.
 *       Without --write, with FILE already carrying a block: prints whether
 *       the block is exactly what this computes (the publish step's recheck),
 *       exit 1 when not.
 *
 *   test-diff --base FILE --head FILE
 *       Two vitest JSON reports (--reporter=json): the live release's and the
 *       candidate's. Exit 1 when a test fails on the candidate that did not
 *       fail on the live release, or the candidate's report is missing. A
 *       test that fails on both (some plugin tests assume macOS or Windows
 *       and fail on the Linux runner) is reported, never a reason to stop.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const NAME = { stable: "Stable", ptb: "PTB", canary: "Canary" };
const TARGET_NAME = { store: "the Chrome Web Store add-on", feed: "the update feed's build (its add-on zip)", candidate: "the candidate add-on" };
const readJson = (path, fallback = null) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } };

/* ================================================================ versions == */

export const parseVersion = v => { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? "").trim()); return m ? m.slice(1).map(Number) : null; };
export const cmpVersion = (a, b) => { const x = parseVersion(a), y = parseVersion(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

/** The highest vX.Y.Z tag (Vencord publishes tags, not GitHub releases), or null. */
export function newestTag(tags) {
    const ok = (Array.isArray(tags) ? tags : []).filter(t => t && /^v\d+\.\d+\.\d+$/.test(String(t.name)) && /^[0-9a-f]{40}$/.test(String(t.commit?.sha)));
    if (!ok.length) return null;
    const best = ok.sort((a, b) => cmpVersion(b.name, a.name))[0];
    return { tag: best.name, version: best.name.slice(1), commit: best.commit.sha };
}

/** The pin file with a new commit and version; everything else kept. */
export function renderPin(text, { commit, version }) {
    if (!/^[0-9a-f]{40}$/.test(commit) || !parseVersion(version) || /^v/.test(version)) throw new Error("pin: a 40-hex commit and an X.Y.Z version are needed");
    const pin = JSON.parse(text);
    if (typeof pin.commit !== "string" || typeof pin.version !== "string") throw new Error("pin: the file has no commit and version");
    return { old: pin.version, text: JSON.stringify({ ...pin, commit, version }, null, 4) + "\n" };
}

export const BUMP_FILES = ["package.json", "installer/package.json", "installer/scripts/webManifest.mjs"];

/** New texts for the three version places, or throws when one does not change. */
export function bumpTexts(texts, version) {
    if (!parseVersion(version) || /^v/.test(version)) throw new Error(`not a version: ${version}`);
    const out = {};
    for (const f of BUMP_FILES) {
        const s = texts[f];
        const n = f.endsWith(".mjs")
            ? s.replace(/(export const ADDON_VERSION = ")[^"]+(";)/, `$1${version}$2`)
            : s.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`);
        if (n === s) throw new Error(`${f}: the version did not change (already ${version}, or not found)`);
        out[f] = n;
    }
    return out;
}

/* ============================================================ boot decide == */

/**
 * The live boot check's memory and its alarms. State keys "<target>:<channel>".
 *   pass          clears the key.
 *   fail          alarms once per (target, channel, build, version).
 *   inconclusive  alarms only from the second in a row, then once a UTC day.
 * Keys not checked this run are kept as they were.
 */
export function bootDecide(prev, results, day) {
    const keys = { ...(prev && typeof prev.keys === "object" && prev.keys ? prev.keys : {}) };
    const alarms = [];
    for (const r of results) {
        const k = `${r.target}:${r.channel}`;
        const p = keys[k] ?? { streak: 0, alarmed: null };
        const base = { verdict: r.verdict, build: r.build ?? null, version: r.version ?? null, day };
        if (r.verdict === "pass") { keys[k] = { ...base, streak: 0, alarmed: null }; continue; }
        if (r.verdict === "fail") {
            const id = `boot-fail-${r.target}-${r.channel}-${r.build ?? 0}-${r.version ?? "0"}`;
            if (p.alarmed !== id) alarms.push({ kind: "fail", id, ...r });
            keys[k] = { ...base, streak: 0, alarmed: id };
            continue;
        }
        const streak = (p.streak ?? 0) + 1;
        const id = `boot-unsure-${r.target}-${r.channel}-${day}`;
        // An inconclusive right after a FAIL of the same build keeps that alarm: no second mail.
        const failStands = String(p.alarmed ?? "").startsWith(`boot-fail-${r.target}-${r.channel}-${r.build ?? 0}-`);
        let alarmed = p.alarmed ?? null;
        if (streak >= 2 && !failStands && p.alarmed !== id) { alarms.push({ kind: "unsure", id, ...r }); alarmed = id; }
        keys[k] = { ...base, streak, alarmed };
    }
    return { state: { v: 1, keys }, alarms };
}

/** One bootCheck.mjs report as a decide row. */
export function bootRow(report) {
    return {
        target: report.label ?? "store", channel: report.channel, verdict: report.verdict, why: report.why,
        build: report.withAddon?.buildNumber ?? report.control?.buildNumber ?? null, version: report.addonVersion ?? null
    };
}

/** The relay event for this run's alarms of one kind, or null. Ids are stable, so the relay sends one mail. */
export function bootEvent(alarms, kind, runUrl, compatStarted) {
    const list = alarms.filter(a => a.kind === kind);
    if (!list.length) return null;
    const id = `boot-${kind}-${createHash("sha256").update(list.map(a => a.id).sort().join(",")).digest("hex").slice(0, 16)}`;
    const builds = {};
    for (const a of list) if (Number.isInteger(a.build)) builds[a.channel] = a.build;
    const say = a => `Discord ${NAME[a.channel]}${a.build ? ` ${a.build}` : ""} ${kind === "fail" ? "does not start" : "could not be checked twice in a row"} with Subline ${a.version ?? "?"} (${TARGET_NAME[a.target] ?? a.target}).`;
    const lines = list.map(say);
    if (kind === "fail") lines.push(compatStarted ? "A Vencord update candidate was started." : "No Vencord update candidate was started (see the run).");
    return {
        v: 1, kind: "human", track: "boot", id, target: "live", runUrl, version: null, baseVersion: null, branch: null, commit: null,
        reason: lines.join(" | ").slice(0, 2000), failing: [], changes: [],
        gates: list.slice(0, 20).map(a => ({ name: `${NAME[a.channel]} ${a.build ?? ""}, ${a.target} ${a.version ?? ""}`.replace(/ +/g, " ").trim(), ok: false, detail: String(a.why ?? "").slice(0, 400) })),
        builds
    };
}

/* ================================================================ urgent == */

/** GitHub compare statuses that mean the head commit contains the base commit. */
export const CONTAINS = new Set(["ahead", "identical"]);

/**
 * The candidate that brings the urgent fixes the live pin lacks to users.
 * `has(sha, ref)` answers whether ref contains sha (it throws when GitHub
 * cannot tell). A due fix in no Vencord tag (the newest, `tag`) makes a
 * candidate on Vencord main at the newest due fix, which must contain every
 * other due fix (else it throws: never a candidate that drops one); else the
 * tag. Every urgent fix counts: the list holds the fixes after main's pin
 * that a model judged urgent one by one, so it is short.
 *   { kind: "none", due: [] }
 *   { kind: "main", ref: <sha>, due }
 *   { kind: "tag", ref: <tag>, due }
 */
export async function urgentPlan(urgent, tag, liveCommit, has) {
    const due = [];
    for (const u of Array.isArray(urgent) ? urgent : []) {
        const sha = String(u?.sha ?? "");
        if (!/^[0-9a-f]{40}$/.test(sha) || due.includes(sha)) continue;
        if (!(await has(sha, liveCommit))) due.push(sha);
    }
    if (!due.length) return { kind: "none", due };
    const untagged = [];
    for (const sha of due) if (!(typeof tag === "string" && tag !== "" && await has(sha, tag))) untagged.push(sha);
    if (!untagged.length) return { kind: "tag", ref: tag, due };
    const ref = untagged[untagged.length - 1];
    for (const sha of due) {
        if (sha !== ref && !(await has(sha, ref))) throw new Error(`the urgent fixes are not on one line: ${ref.slice(0, 7)} does not contain ${sha.slice(0, 7)}`);
    }
    return { kind: "main", ref, due };
}

/* ======================================================= prepared release == */

/** The next patch: 0.2.11 -> 0.2.12 (owner rule: the next release is the next patch, never 0.3.0). */
export function nextPatch(v) {
    const p = parseVersion(v);
    if (!p) throw new Error(`not a version: ${v}`);
    return `${p[0]}.${p[1]}.${p[2] + 1}`;
}

export const PUBLIC_REPO = "subline-page/subline";

/**
 * Is the next release (live + one patch) being prepared? A candidate takes that
 * number, so none may start while next/release-<next> exists and v<next> is not
 * out (2026-11-17: a machine "Subline 0.2.12" with a Publish button would have
 * clashed with the real 0.2.12). io.branch and io.released answer true or
 * false and throw when GitHub cannot tell; io.pin gives the branch's
 * installer/vencord.pin.json text, null when it has none.
 *
 * EVERY urgent fix in `urgent` is checked against the branch's pin, in a
 * Vencord tag or not (2026-11-20: Vencord's Notices fix 4611397 was in no tag,
 * the 0.2.12 pin lacked it, and the old check, which looked only at the
 * newest tag's fixes, said 0.2.12 "already has these fixes"). `urgent` lists
 * the urgent fixes after `basePin` (the pin vencordWatch.mjs compared from),
 * so a branch pin that does not contain basePin could lack a fix the list
 * never holds: then nothing is claimed.
 *   free             no such branch, or v<next> is out: a candidate may start
 *   prepared         its pin has every urgent fix: no candidate
 *   prepared-lacks   its pin lacks some (lacking; tagged: those in `tag`): no candidate
 *   prepared-unread  no readable pin, or one older than basePin (why): no candidate
 */
export async function preparedRelease({ live, urgent, tag, io, basePin = null }) {
    const next = nextPatch(live);
    const branch = `next/release-${next}`;
    if (!(await io.branch(branch))) return { state: "free", next, branch, why: `no branch ${branch}` };
    if (await io.released(`v${next}`)) return { state: "free", next, branch, why: `v${next} is out already` };
    const text = await io.pin(branch);
    let pin = null;
    try { pin = text == null ? null : JSON.parse(text); } catch { pin = null; }
    if (!/^[0-9a-f]{40}$/.test(String(pin?.commit))) {
        return { state: "prepared-unread", next, branch, why: text == null ? "the branch has no installer/vencord.pin.json" : "its installer/vencord.pin.json has no 40-hex commit" };
    }
    const pinned = { commit: pin.commit, version: String(pin.version ?? "?") };
    if (basePin !== null && !(await io.has(basePin, pin.commit))) {
        return { state: "prepared-unread", next, branch, pin: pinned, why: `its Vencord pin ${pin.commit.slice(0, 7)} is older than main's ${String(basePin).slice(0, 7)}, so the urgent fixes between them are not checked` };
    }
    // The fixes the prepared release LACKS: every urgent one not in its pin,
    // and of those, the ones a Vencord release (the newest tag) has.
    const lacking = [];
    const tagged = [];
    for (const u of Array.isArray(urgent) ? urgent : []) {
        const sha = String(u?.sha ?? "");
        if (!/^[0-9a-f]{40}$/.test(sha) || lacking.includes(sha)) continue;
        if (await io.has(sha, pin.commit)) continue;
        lacking.push(sha);
        if (typeof tag === "string" && tag !== "" && await io.has(sha, tag)) tagged.push(sha);
    }
    return { state: lacking.length ? "prepared-lacks" : "prepared", next, branch, pin: pinned, lacking, tagged };
}

/** One line (it goes through GITHUB_OUTPUT) for the summary and the relay mail. */
export function preparedText(r, tag, urgent = []) {
    const title = new Map((Array.isArray(urgent) ? urgent : []).map(u => [u?.sha, String(u?.title ?? "")]));
    let s;
    if (r.state === "free") s = `No Subline ${r.next} is being prepared (${r.why}): a candidate may start.`;
    else if (r.state === "prepared") s = `Subline ${r.next} is being prepared (${r.branch}) and already has these fixes: no candidate.`;
    else if (r.state === "prepared-lacks") {
        const tagged = new Set(Array.isArray(r.tagged) ? r.tagged : []);
        const names = r.lacking.slice(0, 4).map(sha => {
            const t = (title.get(sha) || "").slice(0, 80);
            return `${sha.slice(0, 7)}${t ? ` '${t}'` : ""} (${tagged.has(sha) ? `in Vencord ${tag}` : "not in a Vencord release yet"})`;
        });
        if (r.lacking.length > 4) names.push(`and ${r.lacking.length - 4} more`);
        const one = r.lacking.length === 1;
        s = `Subline ${r.next} is being prepared but lacks Vencord fix${one ? "" : "es"} ${names.join(", ")}: put ${one ? "it" : "them"} in ${r.next} (installer/vencord.pin.json on ${r.branch}).`;
    } else s = `Subline ${r.next} is being prepared (${r.branch}) but whether it has the urgent Vencord fixes is not known (${r.why}): no candidate. Check installer/vencord.pin.json on ${r.branch}.`;
    return s.replace(/\s+/g, " ").trim();
}

/** The relay event for urgent fixes new to the issue, or null. */
export function urgentEvent(urgent, runUrl, candidate) {
    const fresh = (Array.isArray(urgent) ? urgent : []).filter(u => u && u.isNew && /^[0-9a-f]{40}$/.test(String(u.sha)));
    if (!fresh.length) return null;
    const id = `watch-urgent-${createHash("sha256").update(fresh.map(u => u.sha).sort().join(",")).digest("hex").slice(0, 16)}`;
    // The model's reason (vencordWatch.mjs decide): what users see without the fix.
    const why = u => { const w = String(u.why ?? "").replace(/\s+/g, " ").trim().slice(0, 300); return w ? ` Why urgent: ${w}` : ""; };
    const lines = fresh.slice(0, 8).map(u => `${u.sha.slice(0, 7)} ${String(u.title ?? "").slice(0, 160)} (https://github.com/Vendicated/Vencord/commit/${u.sha}).${why(u)}`);
    if (fresh.length > 8) lines.push(`and ${fresh.length - 8} more (the issue lists them)`);
    lines.push(candidate || "No Vencord release has the fix yet: a candidate starts by itself when one does.");
    return {
        v: 1, kind: "human", track: "watch", id, target: "live", runUrl, version: null, baseVersion: null, branch: null, commit: null,
        reason: lines.join(" | ").slice(0, 2000), failing: [], changes: [], gates: [], builds: {}
    };
}

/* ============================================================ release gate == */

/** Every reason the feed, the add-on and the build id disagree. Empty: they agree. */
export function releaseGateProblems({ feed, version, buildId, addonManifest, vencordJs }) {
    const p = [];
    if (!feed) p.push("the feed manifest (subline-release.json) cannot be read");
    else {
        if (feed.pluginVersion !== version) p.push(`the feed manifest is version ${feed.pluginVersion}, not ${version}`);
        if (feed.buildId !== buildId) p.push(`the feed manifest is build ${feed.buildId}, not ${buildId}`);
    }
    if (!addonManifest) p.push("the add-on zip has no readable manifest.json");
    else if (addonManifest.version !== version) p.push(`the add-on zip is version ${addonManifest.version}, not ${version}`);
    if (typeof vencordJs !== "string") p.push("the add-on zip has no dist/Vencord.js");
    else if (!/^[0-9a-f]{16}$/.test(buildId) || !vencordJs.includes(buildId)) p.push(`the add-on zip is not build ${buildId}`);
    return p;
}

/* ================================================================== notes == */

export function compatNotes(version, from, to) {
    return [
        `# Subline ${version}`,
        "",
        "Keeps Subline working after Discord's latest update.",
        "",
        `Subline now runs on Vencord ${to} (was ${from}). Nothing else changes.`,
        "Subline updates by itself; there is nothing to download.",
        ""
    ].join("\n");
}

/* ============================================================== test diff == */

/** Failing test names of a vitest JSON report, or null when it cannot be read. */
export function failingTests(report) {
    if (!report || !Array.isArray(report.testResults)) return null;
    const out = [];
    for (const f of report.testResults) {
        const file = String(f.name ?? "").replace(/^.*\/(src|installer)\//, "$1/");
        const asserts = Array.isArray(f.assertionResults) ? f.assertionResults : [];
        for (const a of asserts) if (a.status === "failed") out.push(`${file} > ${a.fullName ?? a.title}`);
        // A file that failed to load has no assertions: the file itself fails.
        if (f.status === "failed" && asserts.length === 0) out.push(`${file} (did not load)`);
    }
    return out.sort();
}

/** New failures on the candidate, the failures both share, and whether it may go on. */
export function testDiff(base, head) {
    const h = failingTests(head);
    if (h === null) return { ok: false, added: ["the candidate's test report is missing"], shared: [] };
    const b = new Set(failingTests(base) ?? []);
    const added = h.filter(t => !b.has(t));
    return { ok: added.length === 0 && (head.numTotalTests ?? 1) > 0, added, shared: h.filter(t => b.has(t)) };
}

/* =========================================================== fit-rewrites == */

/** The first line of the machine block fit-rewrites appends; nothing after it is the live release's own. */
export const FIT_BLOCK_START = "// ==== Subline compat: fixes the new Vencord already has (machine block: scripts/compat.mjs fit-rewrites) ====";

const occurrences = (text, sub) => { if (!sub) return 0; let n = 0; for (let i = text.indexOf(sub); i !== -1; i = text.indexOf(sub, i + sub.length)) n++; return n; };
export const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Which of the live release's UPSTREAM_PATCH_FIXES does the new Vencord
 * already have? fixes: the live entries; mainFixes: main's; read(file): the
 * new Vencord's untouched file, or null. Skipped only on proof: the anchor is
 * gone AND the fix's result is in the file (a non-empty `to`), or main's
 * entry of the same file and name has its anchor gone and its result there.
 * Everything else stays, so the build stops with its cause.
 */
export function fitRewrites(fixes, mainFixes, read) {
    const has = [], rows = [];
    for (const fix of fixes) {
        const src = read(fix.file);
        const row = { file: fix.file, what: fix.what };
        if (typeof src !== "string") { rows.push({ ...row, skip: false, why: "the file is gone from the new Vencord: the build stops" }); continue; }
        const n = occurrences(src, fix.from);
        if (n === 1) { rows.push({ ...row, skip: false, why: "applies (its anchor is there once)" }); continue; }
        if (n > 1) { rows.push({ ...row, skip: false, why: `its anchor is there ${n} times: the build stops` }); continue; }
        const own = fix.to !== "" && src.includes(fix.to);
        const main = !own && (mainFixes ?? []).find(m => m.file === fix.file && m.what === fix.what && m.to !== "" && occurrences(src, m.from) === 0 && src.includes(m.to));
        if (own || main) {
            const why = own ? "the new Vencord has its result" : "the new Vencord has it (main's same fix proves it)";
            has.push({ file: fix.file, what: fix.what, sha256: sha256(src) });
            rows.push({ ...row, skip: true, why });
        } else {
            rows.push({ ...row, skip: false, why: "its anchor is gone and the new Vencord does not have the fix: the build stops" });
        }
    }
    return { has, rows };
}

/**
 * The machine block for `has` (fitRewrites). It wraps the live release's
 * fixUpstreamPatches: on a file whose SHA-256 is one proven, the fixes proven
 * there are skipped and every other fix applies exactly as before; any other
 * source (another Vencord, a test's fixture) goes to the live function
 * unchanged, so the live release's own tests keep their results.
 */
export function fitBlock(has) {
    if (has.length === 0) return "";
    return [
        "",
        FIT_BLOCK_START,
        "// The pinned Vencord already has these fixes; on exactly these files (SHA-256) they are skipped.",
        "// Anything else goes to the live release's fixUpstreamPatches unchanged.",
        'import { createHash as sublineCompatHash } from "node:crypto";',
        `const SUBLINE_COMPAT_HAS = ${JSON.stringify(has)};`,
        "const sublineLiveFixUpstreamPatches = fixUpstreamPatches;",
        "// eslint-disable-next-line no-func-assign",
        "fixUpstreamPatches = function (file, source, ...rest) {",
        '    const sha = sublineCompatHash("sha256").update(source, "utf8").digest("hex");',
        "    const skip = SUBLINE_COMPAT_HAS.filter(h => h.file === file && h.sha256 === sha).map(h => h.what);",
        "    if (skip.length === 0) return sublineLiveFixUpstreamPatches(file, source, ...rest);",
        "    let out = source;",
        "    for (const fix of UPSTREAM_PATCH_FIXES) {",
        "        if (fix.file === file && !skip.includes(fix.what)) out = rewriteExactlyOnce(out, fix.from, fix.to, { file, what: fix.what });",
        "    }",
        "    return out;",
        "};",
        ""
    ].join("\n");
}

/** FILE's text without a machine block (the live release's own), and the block found, or "". */
export function splitFitBlock(text) {
    const i = text.indexOf("\n" + FIT_BLOCK_START);
    return i === -1 ? { own: text, block: "" } : { own: text.slice(0, i), block: text.slice(i) };
}

/* =================================================================== main == */

function ghHeaders() {
    const headers = { accept: "application/vnd.github+json", "user-agent": "subline-compat" };
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    return headers;
}

async function compareHas(sha, ref) {
    const res = await fetch(`https://api.github.com/repos/Vendicated/Vencord/compare/${sha}...${encodeURIComponent(ref)}?per_page=1`, { headers: ghHeaders() });
    if (!res.ok) throw new Error(`compare ${sha.slice(0, 7)}...${ref}: HTTP ${res.status}`);
    return CONTAINS.has((await res.json()).status);
}

/** This checkout's Vencord pin commit: the one vencordWatch.mjs listed the urgent fixes after. Unreadable: throws. */
function basePinCommit() {
    const pin = readJson(join(ROOT, "installer", "vencord.pin.json"));
    if (!/^[0-9a-f]{40}$/.test(String(pin?.commit))) throw new Error("this checkout's installer/vencord.pin.json has no 40-hex commit");
    return pin.commit;
}

/** preparedRelease's io on GitHub. Only a 404 means "not there"; any other error throws (could not check). */
function preparedIo(repo) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error(`--repo is not OWNER/NAME: ${repo}`);
    const get = async (what, path) => {
        const res = await fetch(`https://api.github.com/repos/${path}`, { headers: ghHeaders() });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
        return res.json();
    };
    return {
        branch: async name => (await get(`branch ${name} of ${repo}`, `${repo}/branches/${encodeURIComponent(name)}`)) !== null,
        released: async tag => (await get(`tag ${tag} of ${PUBLIC_REPO}`, `${PUBLIC_REPO}/git/ref/tags/${encodeURIComponent(tag)}`)) !== null,
        pin: async ref => {
            const j = await get(`the pin on ${ref}`, `${repo}/contents/installer/vencord.pin.json?ref=${encodeURIComponent(ref)}`);
            return j === null ? null : Buffer.from(String(j.content ?? ""), "base64").toString("utf8");
        },
        has: compareHas
    };
}

function runUrlFromEnv() {
    const env = process.env;
    return `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY ?? "surfer05/subline-dev"}/actions/runs/${env.GITHUB_RUN_ID ?? "0"}`;
}

async function fitRewritesCli(arg, write) {
    const file = resolve(arg("--rewrites")), mainFile = resolve(arg("--main-rewrites")), dir = resolve(arg("--vencord"));
    const text = readFileSync(file, "utf8");
    const { own, block } = splitFitBlock(text);
    // The live release's module, as it was (a copy without any block), and main's.
    const tmp = join(dirname(file), `.compat-live-${process.pid}.mjs`);
    writeFileSync(tmp, own);
    let live, mainMod;
    try {
        live = await import(`${pathToFileURL(tmp).href}?t=${Date.now()}`);
        mainMod = await import(`${pathToFileURL(mainFile).href}?t=${Date.now()}`);
    } finally {
        try { unlinkSync(tmp); } catch { /* gone */ }
    }
    const read = f => { const p = join(dir, f); return existsSync(p) ? readFileSync(p, "utf8") : null; };
    const { has, rows } = fitRewrites(live.UPSTREAM_PATCH_FIXES ?? [], mainMod.UPSTREAM_PATCH_FIXES ?? [], read);
    for (const r of rows) console.log(`${r.skip ? "SKIP" : "keep"}  ${r.file}: ${r.what} — ${r.why}`);
    const want = fitBlock(has);
    if (write) {
        if (block !== "") { console.error("compat: the file already has a machine block"); return 2; }
        if (want !== "") writeFileSync(file, own + want);
        console.log(want === "" ? "Nothing to skip: the file is unchanged." : `Machine block written: ${has.length} fix(es) skipped on the proven files.`);
        return 0;
    }
    if (block === want) { console.log(block === "" ? "No machine block, and none is due." : "The machine block is exactly the proven one."); return 0; }
    console.log("The machine block is NOT the proven one.");
    return 1;
}

function main(argv) {
    const [cmd, ...rest] = argv;
    const arg = name => { const i = rest.indexOf(name); return i === -1 ? null : rest[i + 1]; };
    if (cmd === "urgent-plan") {
        return urgentPlan(readJson(arg("--urgent"), []), arg("--tag"), arg("--live"), compareHas)
            .then(p => {
                if (p.kind === "none") return 3;
                console.log(p.kind);
                console.log(p.ref);
                for (const s of p.due) console.log(s);
                return 0;
            }, e => { console.error(`compat: ${e?.message ?? e}`); return 2; });
    }
    if (cmd === "prepared") {
        const urgent = readJson(arg("--urgent"), []);
        return Promise.resolve().then(() => preparedRelease({ live: arg("--live"), urgent, tag: arg("--tag"), io: preparedIo(arg("--repo")), basePin: basePinCommit() }))
            .then(r => { console.log(r.state); console.log(preparedText(r, arg("--tag"), urgent)); return 0; }, e => { console.error(`compat: ${e?.message ?? e}`); return 2; });
    }
    if (cmd === "urgent-event") {
        const e = urgentEvent(readJson(arg("--urgent"), []), runUrlFromEnv(), arg("--candidate"));
        if (!e) return 3;
        process.stdout.write(JSON.stringify(e));
        return 0;
    }
    if (cmd === "newest-tag") {
        const t = newestTag(readJson(arg("--tags"), []));
        if (!t) { console.error("compat: no vX.Y.Z tag found"); return 2; }
        console.log(`${t.tag} ${t.version} ${t.commit}`);
        return 0;
    }
    if (cmd === "pin") {
        const file = arg("--file");
        const r = renderPin(readFileSync(file, "utf8"), { commit: arg("--commit"), version: arg("--version") });
        writeFileSync(file, r.text);
        console.log(`${r.old} ${arg("--version")}`);
        return 0;
    }
    if (cmd === "bump") {
        const root = resolve(arg("--root") ?? ".");
        const texts = Object.fromEntries(BUMP_FILES.map(f => [f, readFileSync(join(root, f), "utf8")]));
        const out = bumpTexts(texts, arg("--version"));
        for (const [f, s] of Object.entries(out)) writeFileSync(join(root, f), s);
        return 0;
    }
    if (cmd === "boot-decide") {
        const dir = arg("--dir");
        const rows = existsSync(dir) ? readdirSync(dir).filter(f => /^[a-z]+-(stable|ptb|canary)\.json$/.test(f)).map(f => readJson(join(dir, f))).filter(Boolean).map(bootRow) : [];
        const { state, alarms } = bootDecide(readJson(arg("--prev"), null), rows, arg("--day"));
        writeFileSync(arg("--out"), JSON.stringify(state, null, 2));
        writeFileSync(arg("--alarms"), JSON.stringify(alarms, null, 2));
        for (const r of rows) console.log(`${r.target} ${r.channel} ${r.build ?? "?"} ${r.version ?? "?"}: ${r.verdict}`);
        console.log(alarms.length ? `Alarms: ${alarms.map(a => a.id).join(", ")}` : "No alarm.");
        return 0;
    }
    if (cmd === "boot-event") {
        const e = bootEvent(readJson(arg("--alarms"), []), arg("--kind"), runUrlFromEnv(), arg("--compat") === "true");
        if (!e) return 3;
        process.stdout.write(JSON.stringify(e));
        return 0;
    }
    if (cmd === "release-gate") {
        const zip = arg("--zip");
        const unz = file => { try { return execFileSync("unzip", ["-p", zip, file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); } catch { return null; } };
        const manifestText = existsSync(zip) ? unz("manifest.json") : null;
        let addonManifest = null;
        try { addonManifest = manifestText ? JSON.parse(manifestText) : null; } catch { addonManifest = null; }
        const problems = releaseGateProblems({
            feed: readJson(arg("--feed")), version: arg("--version"), buildId: arg("--build"),
            addonManifest, vencordJs: existsSync(zip) ? unz("dist/Vencord.js") : null
        });
        if (problems.length) { console.error(`release gate: ${problems.join("; ")}`); return 1; }
        console.log(`release gate: feed, add-on and build agree (${arg("--version")}, build ${arg("--build")})`);
        return 0;
    }
    if (cmd === "notes") {
        process.stdout.write(compatNotes(arg("--version"), arg("--from"), arg("--to")));
        return 0;
    }
    if (cmd === "fit-rewrites") return fitRewritesCli(arg, rest.includes("--write"));
    if (cmd === "test-diff") {
        const r = testDiff(readJson(arg("--base")), readJson(arg("--head")));
        for (const t of r.shared) console.log(`fails on the live release too (not counted): ${t}`);
        for (const t of r.added) console.log(`NEW failure: ${t}`);
        console.log(r.ok ? `No new test failure (${r.shared.length} shared with the live release).` : `${r.added.length} new test failure(s).`);
        return r.ok ? 0 : 1;
    }
    console.error("usage: compat.mjs newest-tag|pin|bump|boot-decide|boot-event|urgent-plan|prepared|urgent-event|release-gate|notes|fit-rewrites|test-diff ...");
    return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { Promise.resolve(main(process.argv.slice(2))).then(code => process.exit(code)); } catch (e) { console.error(`compat: ${e?.message ?? e}`); process.exit(2); }
}
