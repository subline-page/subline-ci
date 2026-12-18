#!/usr/bin/env node
/**
 * The gates a machine-made patch fix must pass before it publishes itself
 * (.github/workflows/patch-fix.yml, patch-fix-publish.yml). Nothing here
 * trusts the agent that wrote the fix: this file runs from the workflow's own
 * checkout of main, never from the fix branch.
 *
 * THE RULE (owner, 2026-12-18; replaces the 2026-11-03 "only find/match text
 * may change"): BEHAVIOUR decides, never the shape of the edit. A fix may edit
 * any text of the files that define patches; it publishes itself only when
 * real Discord, on Stable, PTB and Canary, behaves as with the release except
 * where the broken patches were. The shape rules ("Only find/match text
 * changed", "Patches identical except find/match", the UPSTREAM_PATCH_FIXES
 * shape) refused good fixes (BadgeAPI, Canary 697926, 2026-12-17) and are gone.
 *
 *   diff    git only, before anything of the fix is built or run.
 *           (files) Every changed file is on the allow-list of files that
 *             define patches: src/userplugins/vcTranslate/index.tsx (the
 *             plugin and the $self handlers), src/userplugins/vcTranslate/
 *             surfaces/** (Subline's patches and their helpers; no tests),
 *             installer/scripts/vencordRewrites.mjs (Vencord's own patches:
 *             UPSTREAM_PATCH_FIXES), and relay/src/features.ts only exactly as
 *             patchFix.mjs features makes it for the changed finds. Files are
 *             edited, never added or deleted, and each still parses.
 *           It lists the find/match texts that changed (notes, owner page);
 *           that list never refuses anything.
 *
 *   bundle  the behavioural gate. Two built Vencord checkouts (base: the code
 *           the fix starts from, the release for live; head: the candidate)
 *           and Discord's bundles of now, one per channel.
 *           (scope) The same plugins, each with the same number of patches,
 *             and the same plugins running: a fix restores, it never adds or
 *             drops a feature (new features ship in a release, owner-gated).
 *           (built) The built Vencord sources (installer/build/vencord/src)
 *             differ from the base only in Subline's plugin and in Vencord
 *             plugin files (src/plugins/**) that an UPSTREAM_PATCH_FIXES entry
 *             names: never the desktop loader, the update hooks or any other
 *             Vencord file vencordRewrites.mjs also rewrites.
 *           And on EACH channel given (stable, ptb, canary):
 *           (a) every active patch, Subline's and Vencord's, passes the normal
 *               patch check (checkPatches);
 *           (b) Discord's code patched by every candidate patch is identical,
 *               module for module, to Discord's code patched by the base,
 *               except the modules a patch BROKEN on that channel in the base
 *               touches (with its old find or its new one). A patch that works
 *               on a channel in the base must leave that channel's code exactly
 *               as it was: Stable never gets Discord's Canary change;
 *           (c) every module that differs still parses where the base's
 *               patched module parsed.
 *           Real Discord starting with the candidate and translating a message,
 *           and the unit tests before/after, are the workflow's other gates
 *           (scripts/bootCheck.mjs, scripts/testGate.mjs).
 *
 *   compat  the behavioural gate of a COMPAT candidate (the live release on a
 *           newer Vencord: compat-candidate.yml, patch-fix-publish.yml), the
 *           same bundles and the same rules where they apply to a Vencord
 *           change (owner, 2026-12-18: every path through the same gate).
 *           Vencord's own patches change with Vencord; Subline's must not.
 *           (subline) Subline's plugin: the same patches, field for field, the
 *             same running; its built source identical (the build stamp aside).
 *           And on EACH channel given (stable, ptb, canary):
 *           (a) every active patch, Subline's and Vencord's, passes checkPatches;
 *           (b) every Subline patch that works on that channel in the base
 *               patches exactly the same modules with the candidate, and makes
 *               the same code of them (the code before the other plugins);
 *           (c) every module the candidate patches still parses where
 *               Discord's own module parsed.
 *
 * Usage:
 *   node scripts/patchFixGate.mjs diff --repo DIR --base SHA --head SHA [--out FILE]
 *   node scripts/patchFixGate.mjs compat --base-vencord DIR --head-vencord DIR \
 *        --bundle stable=DIR --bundle ptb=DIR --bundle canary=DIR [--out FILE]
 *   node scripts/patchFixGate.mjs bundle --base-vencord DIR --head-vencord DIR \
 *        --bundle stable=DIR --bundle ptb=DIR --bundle canary=DIR [--out FILE]
 * Both print (or write) JSON { ok, problems: [...], refusal, ... }. Exit 0 when
 * ok, 1 when a gate refused (the fix is wrong), 2 when the gate itself could
 * not run (a pipeline defect, never "the fix is wrong").
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

import {
    applyReplacement, buildFromHtml, canonicalize, checkPatch, checkPlugins, countMatches, fetchBundle, findHits, loadModules, loadShipped, originFor
} from "./checkPatches.mjs";
import { FEATURES_FILE, findChanges, findFeaturesUpdate, SURFACES_FILE } from "./patchFix.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SUBLINE_DIR = "src/userplugins/vcTranslate/";
export const REWRITES_FILE = "installer/scripts/vencordRewrites.mjs";

/* ============================================================== the diff == */

/**
 * Files a fix may change, and how each is read: "plugin" (Subline's patches
 * and their handlers), "rewrites" (Vencord's own patches), "features" (the
 * relay's names for the finds, recomputed). Null: a fix may not touch it.
 */
export function fileRule(path) {
    if (path === REWRITES_FILE) return "rewrites";
    if (path === FEATURES_FILE) return "features";
    if (path === `${SUBLINE_DIR}index.tsx`) return "plugin";
    if (path.startsWith(`${SUBLINE_DIR}surfaces/`) && /^[\w./-]+\.tsx?$/.test(path) && !path.includes("..")
        && !/(^|\/)tests?\//.test(path) && !/\.test\.tsx?$/.test(path)) return "plugin";
    return null;
}

const LITERAL_KINDS = ts => new Set([
    ts.SyntaxKind.StringLiteral, ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral
]);

function propName(ts, p) {
    if (!p.name) return null;
    if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) return p.name.text;
    return null;
}

const scriptKind = (ts, fileName) => (/\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.ts$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JS);

/** Parse errors of a file's text (0 when it parses). */
export function parseErrors(ts, text, fileName) {
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(ts, fileName));
    return sf.parseDiagnostics?.length ?? 0;
}

/**
 * The file with every find/match literal of a patch-shaped object replaced by
 * a marker, printed without comments, plus those literals in order. Used to
 * LIST changed find/match texts (and by patchFix.mjs reuse); never a refusal.
 */
export function blankLiterals(ts, text, fileName) {
    const kind = scriptKind(ts, fileName);
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
    const literalKinds = LITERAL_KINDS(ts);
    const cuts = [];
    const literals = [];
    const visit = node => {
        if (ts.isObjectLiteralExpression(node)) {
            const names = new Set(node.properties.map(p => propName(ts, p)));
            for (const p of node.properties) {
                if (!ts.isPropertyAssignment(p)) continue;
                const name = propName(ts, p);
                const patchy = (name === "find" && names.has("replacement")) || (name === "match" && names.has("replace"));
                if (patchy && literalKinds.has(p.initializer.kind)) {
                    const start = p.initializer.getStart(sf);
                    cuts.push([start, p.initializer.end]);
                    literals.push({ name, text: p.initializer.getText(sf), line: sf.getLineAndCharacterOfPosition(start).line + 1 });
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    let out = text;
    for (const [s, e] of [...cuts].sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + "__SUBLINE_FIND_OR_MATCH__" + out.slice(e);
    const printed = ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile(fileName, out, ts.ScriptTarget.Latest, true, kind));
    return { printed, literals, parseErrors: sf.parseDiagnostics?.length ?? 0 };
}

/**
 * The find/match literals that changed between two texts, when the rest prints
 * the same (else `sameShape` is false and nothing is listed). Information for
 * the notes and the owner page: it never refuses a fix.
 */
export function judgeLiterals(ts, base, head, fileName) {
    const a = blankLiterals(ts, base, fileName);
    const b = blankLiterals(ts, head, fileName);
    if (b.parseErrors > 0) return { ok: false, sameShape: false, problem: `${fileName}: the new text does not parse`, changes: [] };
    if (a.printed !== b.printed || a.literals.length !== b.literals.length) return { ok: true, sameShape: false, problem: null, changes: [] };
    const changes = [];
    a.literals.forEach((l, i) => {
        const n = b.literals[i];
        if (l.name === n.name && l.text !== n.text) changes.push({ file: fileName, line: n.line, name: n.name, old: l.text, new: n.text });
    });
    return { ok: true, sameShape: true, problem: null, changes };
}

/** The UPSTREAM_PATCH_FIXES array literal in vencordRewrites.mjs, or null (patchFix.mjs reuse). */
export function upstreamArray(ts, sf) {
    let found = null;
    const visit = node => {
        if (found) return;
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "UPSTREAM_PATCH_FIXES"
            && node.initializer && ts.isArrayLiteralExpression(node.initializer)) { found = node.initializer; return; }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
}

function git(repo, args) {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** The file gate over a git range: allow-list, edits only, still parses. Pure apart from reading git. */
export function diffGate(ts, repo, base, head) {
    const problems = [];
    const changes = [];
    const files = [];
    let featuresEdit = null;
    let surfaces = null;
    const names = git(repo, ["diff", "--name-status", "--no-renames", `${base}`, `${head}`]).split("\n").filter(Boolean);
    for (const line of names) {
        const [status, path] = line.split("\t");
        if (path === `${SUBLINE_DIR}buildStamp.ts`) continue; // rewritten by stampBuild before any build
        const rule = fileRule(path);
        if (!rule) { problems.push(`${path}: a fix may change only the files that define patches (this is not one)`); continue; }
        if (status !== "M") { problems.push(`${path}: a fix may only edit files, not add or delete them (${status})`); continue; }
        files.push(path);
        const a = git(repo, ["show", `${base}:${path}`]);
        const b = git(repo, ["show", `${head}:${path}`]);
        if (rule === "features") { featuresEdit = { a, b }; continue; }
        if (parseErrors(ts, b, path) > 0) { problems.push(`${path}: the new text does not parse`); continue; }
        if (path === SURFACES_FILE) surfaces = { a, b };
        const listed = judgeLiterals(ts, a, b, path);
        changes.push(...listed.changes);
    }
    if (files.length === 0 && problems.length === 0) problems.push("the fix changes nothing");
    if (featuresEdit) {
        const problem = judgeFeatures(ts, featuresEdit.a, featuresEdit.b, surfaces ? findChanges(ts, surfaces.a, surfaces.b) : []);
        if (problem) problems.push(problem);
    }
    return { ok: problems.length === 0, problems, changes, files };
}

/**
 * relay/src/features.ts in a fix: exactly what patchFix.mjs features makes of
 * the base text for the fix's changed Subline finds ({ old, new } values),
 * nothing else. Null when it is, else the problem.
 */
export function judgeFeatures(ts, base, head, finds) {
    const want = findFeaturesUpdate(base, finds ?? []);
    if (want.followed.length === 0) return `${FEATURES_FILE}: a fix may change it only to follow a changed find`;
    return head === want.text ? null : `${FEATURES_FILE}: changes more than the names of the changed finds`;
}

/* ============================================================ the bundle == */

const isRegExp = v => Object.prototype.toString.call(v) === "[object RegExp]";

/** A value as stable JSON-ish text: regexes and functions by their source. Objects from another realm work too. */
export function shape(v) {
    if (typeof v === "function") return { fn: String(v) };
    if (isRegExp(v)) return { re: v.source, flags: v.flags };
    if (Array.isArray(v)) return v.map(shape);
    if (v && typeof v === "object") {
        const out = {};
        for (const k of Object.keys(v).sort()) out[k] = shape(v[k]);
        return out;
    }
    return v;
}

/** Everything of a patch except its find and its replacements' matches. */
export function skeleton(patch) {
    const { find, replacement, ...rest } = patch;
    const list = Array.isArray(replacement) ? replacement : [replacement];
    return JSON.stringify({
        rest: shape(rest),
        array: Array.isArray(replacement),
        reps: list.map(r => { const { match, ...rr } = r ?? {}; return shape(rr); })
    });
}

const fmText = v => (isRegExp(v) ? `/${v.source}/${v.flags}` : typeof v === "string" ? JSON.stringify(v) : String(v));

/**
 * The scope gate: a fix restores, it never adds or drops a feature. The same
 * plugins, the same number of patches in each, the same `all` flags, the same
 * plugins running.
 */
export function judgeScope(base, head) {
    const problems = [];
    const names = list => list.map(p => p.name).sort();
    const a = names(base.plugins), b = names(head.plugins);
    if (a.join(",") !== b.join(",")) {
        const added = b.filter(n => !a.includes(n)), dropped = a.filter(n => !b.includes(n));
        problems.push(`the set of plugins changed${added.length ? ` (added ${added.join(", ")})` : ""}${dropped.length ? ` (dropped ${dropped.join(", ")})` : ""}`);
    }
    const byName = new Map(head.plugins.map(p => [p.name, p]));
    for (const bp of base.plugins) {
        const hp = byName.get(bp.name);
        if (!hp) continue;
        const n = (bp.patches ?? []).length, m = (hp.patches ?? []).length;
        if (n !== m) { problems.push(`${bp.name}: the number of patches changed (${n} to ${m}): a fix restores patches, it does not add or drop them`); continue; }
        // An `all` patch patches every module its find hits: switching it on or off changes how many places a patch rewrites.
        (bp.patches ?? []).forEach((pa, i) => {
            if (!!pa?.all !== !!hp.patches[i]?.all) problems.push(`${bp.name}: patch ${i + 1} switched \`all\` ${hp.patches[i]?.all ? "on" : "off"}: a fix keeps how many places a patch rewrites`);
        });
    }
    const act = s => [...(s ?? [])].sort().join(",");
    if (act(base.active) !== act(head.active)) problems.push("which plugins run changed");
    return { ok: problems.length === 0, problems };
}

/**
 * The patches that differ between base and head (any field), paired by plugin
 * and position, with the find/match texts that changed (for the notes and the
 * owner page). Plugins whose patch count differs are left to judgeScope.
 */
export function pairPatches(basePlugins, headPlugins) {
    const changed = [];
    const byName = new Map(headPlugins.map(p => [p.name, p]));
    for (const bp of basePlugins) {
        const hp = byName.get(bp.name);
        const bl = bp.patches ?? [], hl = hp?.patches ?? [];
        if (!hp || bl.length !== hl.length) continue;
        bl.forEach((b, i) => {
            const h = hl[i];
            const br = Array.isArray(b.replacement) ? b.replacement : [b.replacement];
            const hr = Array.isArray(h.replacement) ? h.replacement : [h.replacement];
            const findChanged = fmText(b.find) !== fmText(h.find);
            const matches = hr.map((r, j) => ({ j, old: br[j] ? fmText(br[j].match) : "", new: fmText(r?.match) })).filter(m => m.old !== m.new);
            const other = skeleton(b) !== skeleton(h);
            if (findChanged || matches.length > 0 || other) {
                changed.push({
                    plugin: bp.name, index: i, subline: !!bp.subline, base: b, head: h,
                    find: findChanged ? { old: fmText(b.find), new: fmText(h.find) } : null, matches, other,
                    features: Array.isArray(h.features) ? h.features.filter(f => typeof f === "string") : []
                });
            }
        });
    }
    return changed;
}

/**
 * What one patch makes of the modules it finds: module id → patched source,
 * for every module the find hits. Replacements run in order, as checkPatch
 * applies them (a replace function is never called; the matched text is kept
 * and marked, the same for base and head).
 */
export function patchOutput(patch, modules, { hashKey = k => k, pluginPath = "Vencord.Plugins.plugins[\"x\"]" } = {}) {
    const find = canonicalize(patch.find, hashKey);
    const out = new Map();
    const reps = Array.isArray(patch.replacement) ? patch.replacement : [patch.replacement];
    for (const [id, src] of modules) {
        if (!findHits(find, src)) continue;
        out.set(id, applyAll(src, reps, hashKey, pluginPath));
    }
    return out;
}

function applyAll(src, reps, hashKey, pluginPath) {
    let code = src;
    for (const r of reps) {
        if (!r) continue;
        const match = canonicalize(r.match, hashKey);
        if (countMatches(match, code) === 0) continue;
        const replace = typeof r.replace === "string" ? r.replace.replaceAll("$self", pluginPath) : m => `${m}/*checkPatches*/`;
        code = applyReplacement(code, match, replace);
    }
    return code;
}

/**
 * Discord's code with every active patch applied, in plugin order, each patch
 * on the code the earlier ones left (as Vencord's patcher works); a patch that
 * is not `all` patches the first module its find hits only. Returns
 * { code: id → patched source (modules some patch changed), touched:
 * "plugin#index" → ids its find hit }.
 */
export function patchAll(plugins, active, modules, hashKey = k => k) {
    const code = new Map();
    const touched = new Map();
    for (const p of plugins) {
        if (!active.has(p.name)) continue;
        const pluginPath = `Vencord.Plugins.plugins[${JSON.stringify(p.name)}]`;
        (p.patches ?? []).forEach((patch, index) => {
            const ids = new Set();
            touched.set(`${p.name}#${index}`, ids);
            let find;
            try { find = canonicalize(patch.find, hashKey); } catch { return; }
            const reps = Array.isArray(patch.replacement) ? patch.replacement : [patch.replacement];
            for (const [id, src] of modules) {
                const cur = code.get(id) ?? src;
                if (!findHits(find, cur)) continue;
                ids.add(id);
                const next = applyAll(cur, reps, hashKey, pluginPath);
                if (next !== cur) code.set(id, next);
                if (!patch.all) break;
            }
        });
    }
    return { code, touched };
}

/** "plugin#index" of every active patch that does not pass the patch check on these modules. */
export function brokenPatches(plugins, active, modules, hashKey = k => k) {
    const broken = new Set();
    for (const p of plugins) {
        if (!active.has(p.name)) continue;
        const opts = { hashKey, pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(p.name)}]` };
        (p.patches ?? []).forEach((patch, index) => {
            const rows = checkPatch({ ...patch, plugin: p.name }, modules, opts);
            if (!rows.every(r => r.ok)) broken.add(`${p.name}#${index}`);
        });
    }
    return broken;
}

/** Does a module's source compile (never run)? Method-shaped runtime modules are wrapped in an object. */
export function parses(code) {
    for (const wrapped of [`(${code})`, `({${code}})`]) {
        try { new vm.Script(wrapped); return true; } catch { /* next form */ }
    }
    return false;
}

/** Where two texts first differ, with context: what a refusal shows the fix agent. */
export function firstDifference(a, b, context = 160) {
    let i = 0;
    const n = Math.min(a.length, b.length);
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    let ea = a.length, eb = b.length;
    while (ea > i && eb > i && a.charCodeAt(ea - 1) === b.charCodeAt(eb - 1)) { ea--; eb--; }
    const from = Math.max(0, i - context);
    return { at: i, base: a.slice(from, Math.min(a.length, ea + context)).slice(0, 1200), head: b.slice(from, Math.min(b.length, eb + context)).slice(0, 1200) };
}

/**
 * One channel's behaviour: (b) Discord's code with the head patches equals the
 * code with the base patches except the modules a base-broken patch touches;
 * (c) every differing module still parses where the base's did.
 */
export function judgeChannel({ base, head, modules, channel }) {
    const broken = brokenPatches(base.plugins, base.active, modules, base.hashKey);
    const b = patchAll(base.plugins, base.active, modules, base.hashKey);
    const h = patchAll(head.plugins, head.active, modules, head.hashKey);
    const allowed = new Set();
    for (const key of broken) for (const t of [b.touched.get(key), h.touched.get(key)]) for (const id of t ?? []) allowed.add(id);
    const ids = new Set([...b.code.keys(), ...h.code.keys()]);
    const differing = [], refused = [], unparsable = [];
    const touchedBy = (id, list) => [...list.touched].filter(([, s]) => s.has(id)).map(([k]) => k);
    for (const id of ids) {
        const src = modules.get(id);
        const bc = b.code.get(id) ?? src, hc = h.code.get(id) ?? src;
        if (bc === hc) continue;
        differing.push(id);
        if (!allowed.has(id)) {
            refused.push({ id, patches: [...new Set([...touchedBy(id, b), ...touchedBy(id, h)])], ...firstDifference(bc, hc) });
        }
        if (parses(bc) && !parses(hc)) unparsable.push(id);
    }
    const problems = [];
    for (const r of refused.slice(0, 5)) problems.push(`${channel}: module ${r.id} differs from the release, and no patch broken on ${channel} touches it (patches there: ${r.patches.join(", ") || "none"})`);
    if (refused.length > 5) problems.push(`${channel}: ${refused.length - 5} more modules differ from the release outside the broken patches`);
    for (const id of unparsable.slice(0, 5)) problems.push(`${channel}: module ${id} no longer parses after patching`);
    return {
        code: { ok: refused.length === 0, broken: [...broken], allowed: allowed.size, differing, refused: refused.slice(0, 10) },
        parse: { ok: unparsable.length === 0, unparsable },
        problems
    };
}

/** Every file under dir (relative paths), node_modules left out. */
function listFiles(dir, sub = "") {
    const out = [];
    const here = join(dir, sub);
    if (!existsSync(here)) return out;
    for (const name of readdirSync(here)) {
        if (name === "node_modules" || name === ".git") continue;
        const rel = sub ? `${sub}/${name}` : name;
        const st = statSync(join(dir, rel));
        if (st.isDirectory()) out.push(...listFiles(dir, rel)); else out.push(rel);
    }
    return out;
}

/**
 * (built) The built Vencord sources: which files differ between base and
 * head, and which of those are not patch files (Subline's plugin, or a Vencord
 * plugin file an UPSTREAM_PATCH_FIXES entry names).
 */
export function builtSourceDiff(baseVencord, headVencord, upstreamFiles = []) {
    const a = new Set(listFiles(baseVencord, "src")), b = new Set(listFiles(headVencord, "src"));
    const differing = [];
    for (const f of new Set([...a, ...b])) {
        if (!a.has(f) || !b.has(f) || !readFileSync(join(baseVencord, f)).equals(readFileSync(join(headVencord, f)))) differing.push(f);
    }
    const patchFile = f => f.startsWith(SUBLINE_DIR) || (upstreamFiles.includes(f) && /^src\/plugins\/[\w.-]+(\/[\w.-]+)*\.tsx?$/.test(f));
    const refused = differing.filter(f => !patchFile(f)).sort();
    return { ok: refused.length === 0, differing: differing.sort(), refused, problems: refused.slice(0, 10).map(f => `built mod: ${f} differs from the release, and it is not a patch file`) };
}

/** The files UPSTREAM_PATCH_FIXES names in the vencordRewrites.mjs beside a built checkout (installer/build/vencord). */
export async function upstreamTargets(vencordDir) {
    const file = join(vencordDir, "..", "..", "scripts", "vencordRewrites.mjs");
    if (!existsSync(file)) return [];
    const m = await import(pathToFileURL(file).href);
    return (m.UPSTREAM_PATCH_FIXES ?? []).map(e => String(e.file));
}

/** The bundle gate. `bundles`: channel → directory (downloaded into when empty). */
export async function bundleGate({ baseVencord, headVencord, bundles, ts, upstreamFiles = null, log = () => { } }) {
    const problems = [];
    log("loading the base patches");
    const base = await loadShipped(baseVencord);
    log("loading the candidate's patches");
    const head = await loadShipped(headVencord);
    const scope = judgeScope(base, head);
    problems.push(...scope.problems);
    const targets = upstreamFiles ?? [...new Set([...(await upstreamTargets(baseVencord)), ...(await upstreamTargets(headVencord))])];
    const built = builtSourceDiff(baseVencord, headVencord, targets);
    problems.push(...built.problems);
    const changed = pairPatches(base.plugins, head.plugins);
    if (changed.length === 0 && scope.ok) problems.push("no patch changed");
    const channels = {};
    const outputs = new Map(); // plugin#index → channel → "identical" | "differs" | "fixes" | "broken"
    for (const [channel, dir] of Object.entries(bundles)) {
        if (originFor(channel) === null) { problems.push(`unknown channel ${channel}`); continue; }
        log(`${channel}: loading Discord's bundle`);
        const { files, runtime } = await fetchBundle(dir, () => { }, originFor(channel));
        const build = buildFromHtml(readFileSync(join(dir, "app.html"), "utf8"));
        const modules = loadModules(dir, files, runtime, ts);
        // (a) The normal check, every active patch.
        const { failed } = checkPlugins(head.plugins, head.active, modules, { hashKey: head.hashKey });
        const label = `${channel} ${build ?? ""}`.trim();
        if (failed.length > 0) problems.push(`${label}: ${failed.length} patch check(s) still fail`);
        // (b), (c) Behaviour against the base.
        let judged = { code: { ok: false, broken: [], allowed: 0, differing: [], refused: [] }, parse: { ok: false, unparsable: [] }, problems: [`${channel}: the code comparison did not run`] };
        if (scope.ok) {
            log(`${channel}: patching every module with the base and with the candidate`);
            judged = judgeChannel({ base, head, modules, channel: label });
            for (const c of changed) {
                const key = `${c.plugin}#${c.index}`;
                const opts = { hashKey: head.hashKey, pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(c.plugin)}]` };
                const was = judged.code.broken.includes(key);
                const same = [...patchOutput(c.base, modules, opts)].join("\0") === [...patchOutput(c.head, modules, opts)].join("\0");
                if (!outputs.has(key)) outputs.set(key, {});
                outputs.get(key)[channel] = was ? (failed.some(r => r.plugin === c.plugin && r.find === String(c.head.find)) ? "broken" : "fixes") : same ? "identical" : "differs";
            }
        }
        problems.push(...judged.problems);
        channels[channel] = {
            build, modules: modules.size, ok: failed.length === 0,
            failed: failed.map(r => ({ plugin: r.plugin, find: r.find, why: r.why, features: r.features ?? [] })),
            code: judged.code, parse: judged.parse
        };
        modules.clear();
    }
    for (const ch of ["stable", "ptb", "canary"]) if (!(ch in bundles)) problems.push(`${ch} was not checked`);
    const changes = changed.map(c => ({
        plugin: c.plugin, index: c.index, subline: c.subline, features: c.features, find: c.find, matches: c.matches, other: c.other,
        // The relay reads "fixes-stable" (relay/src/fixes.ts: an early fix that changes Stable is no early fix).
        stable: ((v) => (v === "fixes" ? "fixes-stable" : v ?? null))(outputs.get(`${c.plugin}#${c.index}`)?.stable), channels: outputs.get(`${c.plugin}#${c.index}`) ?? {}
    }));
    const ok = problems.length === 0;
    return { ok, problems, refusal: ok ? null : refusalOf({ scope, built, channels, problems }), scope, built, changes, channels };
}

/* ============================================================ the compat gate == */

/** Subline's plugin source files (built checkout), the build stamp left out: path → text. */
function sublineSources(vencordDir) {
    const dir = join(vencordDir, "src", "userplugins", "vcTranslate");
    const out = new Map();
    if (!existsSync(dir)) return out;
    for (const f of listFiles(dir)) if (f !== "buildStamp.ts" && !/(^|\/)tests\//.test(f)) out.set(f, readFileSync(join(dir, f), "utf8"));
    return out;
}

/** (subline) Subline's patches field for field, its plugins running, its source the same. */
export function judgeSubline(base, head, baseSources = null, headSources = null) {
    const problems = [];
    const sub = list => list.filter(p => p.subline);
    const b = sub(base.plugins), h = sub(head.plugins);
    if (b.map(p => p.name).join(",") !== h.map(p => p.name).join(",")) problems.push("Subline's plugin changed name or went missing");
    const byName = new Map(h.map(p => [p.name, p]));
    for (const bp of b) {
        const hp = byName.get(bp.name);
        if (!hp) continue;
        const bl = bp.patches ?? [], hl = hp.patches ?? [];
        if (bl.length !== hl.length) { problems.push(`${bp.name}: ${bl.length} patches in the release, ${hl.length} in the candidate`); continue; }
        bl.forEach((pa, i) => {
            if (skeleton(pa) !== skeleton(hl[i]) || fmText(pa.find) !== fmText(hl[i].find)) problems.push(`${bp.name}: patch ${i + 1} differs from the release`);
        });
        if (base.active.has(bp.name) !== head.active.has(bp.name)) problems.push(`${bp.name}: runs in one and not the other`);
    }
    if (baseSources && headSources) {
        const names = new Set([...baseSources.keys(), ...headSources.keys()]);
        const differ = [...names].filter(n => baseSources.get(n) !== headSources.get(n)).sort();
        if (differ.length > 0) problems.push(`Subline's plugin source differs from the release: ${differ.slice(0, 5).join(", ")}${differ.length > 5 ? ` and ${differ.length - 5} more` : ""}`);
    }
    return { ok: problems.length === 0, problems };
}

/** (b), (c) on one channel, for a compat candidate. */
export function judgeCompatChannel({ base, head, modules, channel }) {
    const broken = brokenPatches(base.plugins, base.active, modules, base.hashKey);
    const b = patchAll(base.plugins, base.active, modules, base.hashKey);
    const h = patchAll(head.plugins, head.active, modules, head.hashKey);
    const problems = [], moved = [];
    const headByName = new Map(head.plugins.map(p => [p.name, p]));
    for (const bp of base.plugins.filter(p => p.subline && base.active.has(p.name))) {
        const hp = headByName.get(bp.name);
        (bp.patches ?? []).forEach((pa, i) => {
            const key = `${bp.name}#${i}`;
            if (broken.has(key) || !hp?.patches?.[i]) return;
            const was = [...(b.touched.get(key) ?? [])].sort().join(","), now = [...(h.touched.get(key) ?? [])].sort().join(",");
            const opts = { pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(bp.name)}]` };
            const same = [...patchOutput(pa, modules, { ...opts, hashKey: base.hashKey })].join("\0") === [...patchOutput(hp.patches[i], modules, { ...opts, hashKey: head.hashKey })].join("\0");
            if (was !== now || !same) moved.push({ key, was, now, same });
        });
    }
    for (const m of moved.slice(0, 5)) problems.push(`${channel}: Subline's patch ${m.key} ${m.was !== m.now ? `now patches modules ${m.now || "none"} (the release: ${m.was || "none"})` : "makes different code of its modules"}`);
    const unparsable = [];
    for (const [id, code] of h.code) if (parses(modules.get(id)) && !parses(code)) unparsable.push(id);
    for (const id of unparsable.slice(0, 5)) problems.push(`${channel}: module ${id} no longer parses after patching`);
    return { subline: { ok: moved.length === 0, moved: moved.slice(0, 10) }, parse: { ok: unparsable.length === 0, unparsable }, problems };
}

/** The compat gate. `bundles`: channel → directory (downloaded into when empty). */
export async function compatGate({ baseVencord, headVencord, bundles, ts, log = () => { } }) {
    const problems = [];
    log("loading the live release's patches");
    const base = await loadShipped(baseVencord);
    log("loading the candidate's patches");
    const head = await loadShipped(headVencord);
    const subline = judgeSubline(base, head, sublineSources(baseVencord), sublineSources(headVencord));
    problems.push(...subline.problems);
    const channels = {};
    for (const [channel, dir] of Object.entries(bundles)) {
        if (originFor(channel) === null) { problems.push(`unknown channel ${channel}`); continue; }
        log(`${channel}: loading Discord's bundle`);
        const { files, runtime } = await fetchBundle(dir, () => { }, originFor(channel));
        const build = buildFromHtml(readFileSync(join(dir, "app.html"), "utf8"));
        const modules = loadModules(dir, files, runtime, ts);
        const label = `${channel} ${build ?? ""}`.trim();
        const { failed } = checkPlugins(head.plugins, head.active, modules, { hashKey: head.hashKey });
        if (failed.length > 0) problems.push(`${label}: ${failed.length} patch check(s) fail`);
        log(`${channel}: Subline's patches with the release and with the candidate`);
        const judged = judgeCompatChannel({ base, head, modules, channel: label });
        problems.push(...judged.problems);
        channels[channel] = {
            build, modules: modules.size, ok: failed.length === 0,
            failed: failed.map(r => ({ plugin: r.plugin, find: r.find, why: r.why, features: r.features ?? [] })),
            subline: judged.subline, parse: judged.parse
        };
        modules.clear();
    }
    for (const ch of ["stable", "ptb", "canary"]) if (!(ch in bundles)) problems.push(`${ch} was not checked`);
    const ok = problems.length === 0;
    let refusal = null;
    if (!ok) {
        refusal = !subline.ok ? { gate: "Subline unchanged", channel: null, detail: subline.problems.join("; ") } : null;
        for (const [ch, r] of Object.entries(channels)) {
            if (refusal) break;
            if (!r.ok) refusal = { gate: `${ch} patch check`, channel: ch, detail: r.failed.slice(0, 8).map(f => `${f.plugin} find ${f.find}: ${f.why}`).join("; ") };
            else if (!r.subline.ok) refusal = { gate: `${ch} Subline's patches hit the same code`, channel: ch, detail: r.subline.moved.map(m => m.key).join(", ") };
            else if (!r.parse.ok) refusal = { gate: "Patched code still parses", channel: ch, detail: `modules ${r.parse.unparsable.slice(0, 5).join(", ")} no longer parse` };
        }
        refusal ??= { gate: "Compat behaviour gate", channel: null, detail: problems.join("; ") };
    }
    return { ok, problems, refusal, subline, channels };
}

/** The first refusal in gate order, named the way the owner page and the fix agent read it. */
export function refusalOf({ scope, built, channels, problems }) {
    if (scope && !scope.ok) return { gate: "Restores existing features only", channel: null, detail: scope.problems.join("; ") };
    if (built && !built.ok) return { gate: "Built mod differs only in patch files", channel: null, detail: built.problems.join("; ") };
    for (const [ch, r] of Object.entries(channels ?? {})) {
        if (!r.ok) return { gate: `${ch} patch check`, channel: ch, detail: r.failed.slice(0, 8).map(f => `${f.plugin} find ${f.find}: ${f.why}`).join("; ") };
        if (!r.code.ok) return { gate: `${ch} code unchanged outside the fixed patches`, channel: ch, detail: r.code.refused.slice(0, 3).map(x => `module ${x.id} (patches ${x.patches.join(", ") || "none"})\n--- release:\n${x.base}\n--- candidate:\n${x.head}`).join("\n\n") };
        if (!r.parse.ok) return { gate: "Patched code still parses", channel: ch, detail: `modules ${r.parse.unparsable.slice(0, 5).join(", ")} no longer parse` };
    }
    return { gate: "Behaviour gate", channel: null, detail: (problems ?? []).join("; ") };
}

/* ================================================================== main == */

async function main(argv) {
    const [cmd, ...rest] = argv;
    const arg = name => { const i = rest.indexOf(name); return i === -1 ? null : rest[i + 1]; };
    const all = name => rest.flatMap((v, i) => (v === name ? [rest[i + 1]] : []));
    const ts = createRequire(join(ROOT, "installer", "package.json"))("typescript");
    const out = arg("--out");
    let result;
    if (cmd === "diff") {
        const repo = resolve(arg("--repo") ?? ROOT);
        result = diffGate(ts, repo, arg("--base"), arg("--head"));
        if (!result.ok) result.refusal = { gate: "Changed files are patch definitions", channel: null, detail: result.problems.join("; ") };
    } else if (cmd === "bundle") {
        const bundles = {};
        for (const b of all("--bundle")) { const [ch, dir] = b.split("="); bundles[ch] = resolve(dir); }
        result = await bundleGate({
            baseVencord: resolve(arg("--base-vencord")), headVencord: resolve(arg("--head-vencord")), bundles, ts,
            log: m => console.error(`patchFixGate: ${m}`)
        });
    } else if (cmd === "compat") {
        const bundles = {};
        for (const b of all("--bundle")) { const [ch, dir] = b.split("="); bundles[ch] = resolve(dir); }
        result = await compatGate({
            baseVencord: resolve(arg("--base-vencord")), headVencord: resolve(arg("--head-vencord")), bundles, ts,
            log: m => console.error(`patchFixGate: ${m}`)
        });
    } else {
        console.error("usage: patchFixGate.mjs diff|bundle|compat ...");
        return 2;
    }
    const text = JSON.stringify(result, null, 2);
    if (out) writeFileSync(out, text + "\n"); else console.log(text);
    if (!result.ok) for (const p of result.problems) console.error(`patchFixGate: REFUSED: ${p}`);
    return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => {
        console.error(`patchFixGate: the gate itself failed (a pipeline defect, not the fix): ${e?.stack ?? e}`);
        process.exit(2);
    });
}

