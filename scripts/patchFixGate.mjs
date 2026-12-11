#!/usr/bin/env node
/**
 * The gates a machine-made patch fix must pass before the owner is asked to
 * publish it (.github/workflows/patch-fix.yml). Nothing here trusts the agent
 * that wrote the fix: this file runs from the workflow's own checkout, never
 * from the fix branch, and reads the fix only as text and as built bundles.
 *
 * THE RULE (owner, 2026-11-03): a fix may change only the text that finds
 * Discord's code (a patch's `find`, a replacement's `match`). What Subline
 * inserts (`replace`) and everything else stays byte for byte. And a fix may
 * not change what runs on Stable: on today's Stable bundle every changed patch
 * must produce exactly the code the old patch produced. The one exception is
 * a patch that is already broken on Stable (Discord changed Stable first):
 * then the fix must make it apply there, and the mail says so.
 *
 * Two steps, so the cheap one runs before anything of the fix is built:
 *
 *   diff    git text only. Changed files must be on the allow-list:
 *             src/userplugins/vcTranslate/**.ts(x)  (no tests)
 *             installer/scripts/vencordRewrites.mjs (UPSTREAM_PATCH_FIXES only)
 *           and each changed file, with every `find` / `match` literal blanked
 *           and comments dropped, must print the same as before. A `find`
 *           counts only in an object that also has `replacement`, a `match`
 *           only in one that also has `replace` (the shape of a Vencord patch),
 *           and only a literal (string, regex, plain template) may change.
 *
 *   bundle  two built Vencord checkouts (old fix, new fix) and Discord's
 *           bundles. (1) The patches load in the same order with the same
 *           everything except find/match. (2) The Vencord files the upstream
 *           rewrites touch pass the same literal-only rule. (3) Stable: each
 *           changed patch's output equals the old one's (or the old one was
 *           already broken there and the new one applies). (4) Every module a
 *           changed patch rewrites still parses, on every channel given,
 *           whenever it parsed before. (5) Every active patch passes the
 *           normal check (checkPatches) on every channel given.
 *
 * Usage:
 *   node scripts/patchFixGate.mjs diff --repo DIR --base SHA --head SHA [--out FILE]
 *   node scripts/patchFixGate.mjs bundle --base-vencord DIR --head-vencord DIR \
 *        --bundle stable=DIR --bundle ptb=DIR --bundle canary=DIR [--out FILE]
 * Both print (or write) JSON { ok, problems: [...], ... }. Exit 0 when ok,
 * 1 when a gate refused, 2 on an error (the fix is refused then too).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
    applyReplacement, buildFromHtml, canonicalize, checkPatch, checkPlugins, countMatches, fetchBundle, findHits, loadModules, loadShipped, originFor
} from "./checkPatches.mjs";
import { FEATURES_FILE, findFeaturesUpdate, literalText, SURFACES_FILE } from "./patchFix.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ============================================================== the diff == */

/** Files a fix may change, and how each is judged. */
export function fileRule(path) {
    if (path === "installer/scripts/vencordRewrites.mjs") return "rewrites";
    // 0.2.15: the relay's names for the finds follow a changed find (patchFix.mjs features); judged after the plugin files.
    if (path === FEATURES_FILE) return "features";
    if (/^src\/userplugins\/vcTranslate\/.+\.tsx?$/.test(path)
        && !/(^|\/)tests?\//.test(path) && !/\.test\.tsx?$/.test(path) && !path.endsWith("/buildStamp.ts")) return "literals";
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

/**
 * The file with every find/match literal of a patch-shaped object replaced by
 * a marker, printed without comments, plus those literals in order. Text that
 * prints the same before and after a change differs only in those literals.
 */
export function blankLiterals(ts, text, fileName) {
    const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.ts$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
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
    const parseErrors = sf.parseDiagnostics?.length ?? 0;
    const printed = ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile(fileName, out, ts.ScriptTarget.Latest, true, kind));
    return { printed, literals, parseErrors };
}

/** Same as before except find/match literals? Returns { ok, problem, changes }. */
export function judgeLiterals(ts, base, head, fileName) {
    const a = blankLiterals(ts, base, fileName);
    const b = blankLiterals(ts, head, fileName);
    if (b.parseErrors > 0) return { ok: false, problem: `${fileName}: the new text does not parse`, changes: [] };
    if (a.printed !== b.printed) return { ok: false, problem: `${fileName}: changes more than find/match text`, changes: [] };
    if (a.literals.length !== b.literals.length) return { ok: false, problem: `${fileName}: the number of find/match texts changed`, changes: [] };
    const changes = [];
    a.literals.forEach((l, i) => {
        const n = b.literals[i];
        if (l.name !== n.name) return;
        if (l.text !== n.text) changes.push({ file: fileName, line: n.line, name: n.name, old: l.text, new: n.text });
    });
    return { ok: true, problem: null, changes };
}

/** The UPSTREAM_PATCH_FIXES array literal in vencordRewrites.mjs, or null. */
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

function plainText(ts, node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTaggedTemplateExpression(node) && ts.isPropertyAccessExpression(node.tag)
        && node.tag.getText() === "String.raw" && ts.isNoSubstitutionTemplateLiteral(node.template)) return node.template.rawText ?? node.template.text;
    return null;
}

/**
 * vencordRewrites.mjs: only the UPSTREAM_PATCH_FIXES list may change, and
 * each of its entries must be { file, what, from, to } of plain texts with
 * `file` a Vencord plugin file. What the entries do to Vencord's files is
 * judged later, on the built files (the bundle step).
 */
export function judgeRewrites(ts, base, head) {
    const parse = t => ts.createSourceFile("vencordRewrites.mjs", t, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const sa = parse(base), sb = parse(head);
    const aa = upstreamArray(ts, sa), ab = upstreamArray(ts, sb);
    if (!aa || !ab) return { ok: false, problem: "vencordRewrites.mjs: UPSTREAM_PATCH_FIXES not found", changes: [] };
    if ((sb.parseDiagnostics?.length ?? 0) > 0) return { ok: false, problem: "vencordRewrites.mjs: the new text does not parse", changes: [] };
    const cut = (t, arr) => t.slice(0, arr.getStart()) + "[]" + t.slice(arr.end);
    const printer = ts.createPrinter({ removeComments: true });
    if (printer.printFile(parse(cut(base, aa))) !== printer.printFile(parse(cut(head, ab)))) {
        return { ok: false, problem: "vencordRewrites.mjs: changes more than UPSTREAM_PATCH_FIXES", changes: [] };
    }
    const entries = [];
    for (const el of ab.elements) {
        if (!ts.isObjectLiteralExpression(el)) return { ok: false, problem: "vencordRewrites.mjs: an UPSTREAM_PATCH_FIXES entry is not a plain object", changes: [] };
        const e = {};
        for (const p of el.properties) {
            const name = ts.isPropertyAssignment(p) ? propName(ts, p) : null;
            const v = name ? plainText(ts, p.initializer) : null;
            if (!name || v === null || !["file", "what", "from", "to"].includes(name) || name in e) {
                return { ok: false, problem: "vencordRewrites.mjs: an UPSTREAM_PATCH_FIXES entry is not { file, what, from, to } of plain texts", changes: [] };
            }
            e[name] = v;
        }
        if (Object.keys(e).length !== 4) return { ok: false, problem: "vencordRewrites.mjs: an UPSTREAM_PATCH_FIXES entry misses a field", changes: [] };
        if (!/^src\/plugins\/[\w.-]+(\/[\w.-]+)*\.tsx?$/.test(e.file) || e.file.includes("..")) {
            return { ok: false, problem: `vencordRewrites.mjs: ${e.file} is not a Vencord plugin file`, changes: [] };
        }
        entries.push(e);
    }
    const before = new Set(aa.elements.map(el => el.getText(sa)));
    const changes = ab.elements.filter(el => !before.has(el.getText(sb))).map((el, i) => {
        const e = entries[ab.elements.indexOf(el)];
        return { file: "installer/scripts/vencordRewrites.mjs", line: sb.getLineAndCharacterOfPosition(el.getStart()).line + 1, name: "upstream", what: e.what, target: e.file, old: e.from, new: e.to, n: i };
    });
    return { ok: true, problem: null, changes, files: [...new Set(entries.map(e => e.file))] };
}

function git(repo, args) {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** The diff gate over a git range. Pure apart from reading git. */
export function diffGate(ts, repo, base, head) {
    const problems = [];
    const changes = [];
    let upstreamFiles = [];
    let featuresEdit = null;
    const names = git(repo, ["diff", "--name-status", "--no-renames", `${base}`, `${head}`]).split("\n").filter(Boolean);
    if (names.length === 0) problems.push("the fix changes nothing");
    for (const line of names) {
        const [status, path] = line.split("\t");
        if (path === "src/userplugins/vcTranslate/buildStamp.ts") continue; // rewritten by stampBuild before any build
        const rule = fileRule(path);
        if (!rule) { problems.push(`${path}: a fix may not change this file`); continue; }
        if (status !== "M") { problems.push(`${path}: a fix may only edit files, not add or delete them (${status})`); continue; }
        const a = git(repo, ["show", `${base}:${path}`]);
        const b = git(repo, ["show", `${head}:${path}`]);
        if (rule === "features") { featuresEdit = { a, b }; continue; }
        const res = rule === "rewrites" ? judgeRewrites(ts, a, b) : judgeLiterals(ts, a, b, path);
        if (!res.ok) problems.push(res.problem);
        changes.push(...res.changes);
        if (res.files) upstreamFiles = res.files;
    }
    if (featuresEdit) {
        const problem = judgeFeatures(ts, featuresEdit.a, featuresEdit.b, changes);
        if (problem) problems.push(problem);
    }
    if (problems.length === 0 && changes.length === 0) problems.push("no find or match text changed");
    return { ok: problems.length === 0, problems, changes, upstreamFiles };
}

/**
 * relay/src/features.ts in a fix: exactly what patchFix.mjs features makes
 * of the base text for the fix's own changed finds, nothing else. Null when
 * it is, else the problem.
 */
export function judgeFeatures(ts, base, head, changes) {
    const finds = changes.filter(c => c.file === SURFACES_FILE && c.name === "find")
        .map(c => ({ old: literalText(ts, c.old), new: literalText(ts, c.new) }));
    const want = findFeaturesUpdate(base, finds);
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
 * Pair the old and the new plugins' patches. Refuses when anything except a
 * find or a match differs. Returns the changed patches.
 */
export function comparePatches(basePlugins, headPlugins) {
    const problems = [];
    const changed = [];
    const names = p => p.map(x => x.name).join(",");
    if (names(basePlugins) !== names(headPlugins)) return { ok: false, problems: ["the set of plugins changed"], changed };
    basePlugins.forEach((bp, pi) => {
        const hp = headPlugins[pi];
        const bl = bp.patches ?? [], hl = hp.patches ?? [];
        if (bl.length !== hl.length) { problems.push(`${bp.name}: the number of patches changed`); return; }
        bl.forEach((b, i) => {
            const h = hl[i];
            if (skeleton(b) !== skeleton(h)) { problems.push(`${bp.name}: patch ${i + 1} (${fmText(b.find)}) changes more than find/match`); return; }
            const br = Array.isArray(b.replacement) ? b.replacement : [b.replacement];
            const hr = Array.isArray(h.replacement) ? h.replacement : [h.replacement];
            const findChanged = fmText(b.find) !== fmText(h.find);
            const matches = br.map((r, j) => ({ j, old: fmText(r.match), new: fmText(hr[j].match) })).filter(m => m.old !== m.new);
            if (findChanged || matches.length > 0) {
                changed.push({
                    plugin: bp.name, index: i, subline: !!bp.subline, base: b, head: h,
                    find: findChanged ? { old: fmText(b.find), new: fmText(h.find) } : null, matches,
                    features: Array.isArray(h.features) ? h.features.filter(f => typeof f === "string") : []
                });
            }
        });
    });
    return { ok: problems.length === 0, problems, changed };
}

/**
 * What one patch makes of the modules it finds: module id → patched source,
 * for every module the find hits. Replacements run in order, as checkPatch
 * applies them (a replace function is never called; the matched text is kept
 * and marked, which is the same for the old and the new fix).
 */
export function patchOutput(patch, modules, { hashKey = k => k, pluginPath = "Vencord.Plugins.plugins[\"x\"]" } = {}) {
    const find = canonicalize(patch.find, hashKey);
    const out = new Map();
    const reps = Array.isArray(patch.replacement) ? patch.replacement : [patch.replacement];
    for (const [id, src] of modules) {
        if (!findHits(find, src)) continue;
        let code = src;
        for (const r of reps) {
            const match = canonicalize(r.match, hashKey);
            if (countMatches(match, code) === 0) continue;
            const replace = typeof r.replace === "string" ? r.replace.replaceAll("$self", pluginPath) : m => `${m}/*checkPatches*/`;
            code = applyReplacement(code, match, replace);
        }
        out.set(id, code);
    }
    return out;
}

const sameOutput = (a, b) => a.size === b.size && [...a].every(([id, code]) => b.get(id) === code);

/** Does a module's source compile (never run)? Method-shaped runtime modules are wrapped in an object. */
export function parses(code) {
    for (const wrapped of [`(${code})`, `({${code}})`]) {
        try { new vm.Script(wrapped); return true; } catch { /* next form */ }
    }
    return false;
}

/** Does the patch apply fully here (checkPatch's rows all applying)? */
function applies(patch, plugin, modules, hashKey) {
    const rows = checkPatch({ ...patch, plugin }, modules, { hashKey, pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(plugin)}]` });
    return rows.length > 0 && rows.every(r => r.applies);
}

/**
 * Stable: each changed patch must leave Stable's code exactly as the old
 * patch did. A patch the old fix could not apply on Stable (already broken
 * there) must apply with the new one; it is reported as changing Stable.
 */
export function judgeStable(changed, modules, hashKey) {
    const problems = [];
    const results = [];
    for (const c of changed) {
        const opts = { hashKey, pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(c.plugin)}]` };
        const oldApplies = applies(c.base, c.plugin, modules, hashKey);
        if (!oldApplies) {
            const newApplies = applies(c.head, c.plugin, modules, hashKey);
            results.push({ plugin: c.plugin, index: c.index, stable: newApplies ? "fixes-stable" : "broken" });
            // A patch that matches nothing on Stable either way changes nothing there.
            const nothing = patchOutput(c.head, modules, opts);
            if (!newApplies && [...nothing].some(([id, code]) => code !== modules.get(id))) problems.push(`${c.plugin} patch ${c.index + 1}: changes Stable code while not applying there`);
            continue;
        }
        const same = sameOutput(patchOutput(c.base, modules, opts), patchOutput(c.head, modules, opts));
        results.push({ plugin: c.plugin, index: c.index, stable: same ? "identical" : "differs" });
        if (!same) problems.push(`${c.plugin} patch ${c.index + 1}: Stable code would change (the old fix works there)`);
    }
    return { ok: problems.length === 0, problems, results };
}

/** Every module a changed patch rewrites still compiles where it compiled before. */
export function judgeParse(changed, modules, hashKey, channel) {
    const problems = [];
    for (const c of changed) {
        const out = patchOutput(c.head, modules, { hashKey, pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(c.plugin)}]` });
        for (const [id, code] of out) {
            const before = modules.get(id);
            if (code !== before && parses(before) && !parses(code)) problems.push(`${channel}: ${c.plugin} patch ${c.index + 1} leaves module ${id} unparsable`);
        }
    }
    return { ok: problems.length === 0, problems };
}

/** The bundle gate. `bundles`: channel → directory (downloaded into when empty). */
export async function bundleGate({ baseVencord, headVencord, bundles, upstreamFiles = [], ts, log = () => { } }) {
    const problems = [];
    // (2) The Vencord files the rewrites touched: literal changes only.
    for (const file of upstreamFiles) {
        const a = join(baseVencord, file), b = join(headVencord, file);
        if (!existsSync(a) || !existsSync(b)) { problems.push(`${file}: missing in a build`); continue; }
        const res = judgeLiterals(ts, readFileSync(a, "utf8"), readFileSync(b, "utf8"), file);
        if (!res.ok) problems.push(res.problem);
    }
    // (1) Patch shapes.
    log("loading the old fix's patches");
    const base = await loadShipped(baseVencord);
    log("loading the new fix's patches");
    const head = await loadShipped(headVencord);
    const cmp = comparePatches(base.plugins, head.plugins);
    problems.push(...cmp.problems);
    const channels = {};
    let stable = null;
    if (cmp.ok) {
        if (cmp.changed.length === 0) problems.push("no patch changed");
        for (const [channel, dir] of Object.entries(bundles)) {
            if (originFor(channel) === null) { problems.push(`unknown channel ${channel}`); continue; }
            log(`${channel}: loading Discord's bundle`);
            const { files, runtime } = await fetchBundle(dir, () => { }, originFor(channel));
            const build = buildFromHtml(readFileSync(join(dir, "app.html"), "utf8"));
            const modules = loadModules(dir, files, runtime, ts);
            // (3) Stable stays as it is.
            if (channel === "stable") {
                stable = judgeStable(cmp.changed, modules, head.hashKey);
                problems.push(...stable.problems);
            }
            // (4) Parses.
            const parse = judgeParse(cmp.changed, modules, head.hashKey, channel);
            problems.push(...parse.problems);
            // (5) The normal check, every active patch.
            const { failed } = checkPlugins(head.plugins, head.active, modules, { hashKey: head.hashKey });
            channels[channel] = {
                build, modules: modules.size, ok: failed.length === 0,
                failed: failed.map(r => ({ plugin: r.plugin, find: r.find, why: r.why, features: r.features ?? [] }))
            };
            if (failed.length > 0) problems.push(`${channel} ${build ?? ""}: ${failed.length} patch check(s) still fail`.replace("  ", " "));
            modules.clear();
        }
        if (!("stable" in bundles)) problems.push("Stable was not checked");
    }
    const changes = cmp.changed.map(c => ({
        plugin: c.plugin, index: c.index, subline: c.subline, features: c.features, find: c.find, matches: c.matches,
        stable: stable?.results.find(r => r.plugin === c.plugin && r.index === c.index)?.stable ?? null
    }));
    return { ok: problems.length === 0, problems, changes, channels };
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
    } else if (cmd === "bundle") {
        const bundles = {};
        for (const b of all("--bundle")) { const [ch, dir] = b.split("="); bundles[ch] = resolve(dir); }
        const upstreamFiles = arg("--diff") ? JSON.parse(readFileSync(arg("--diff"), "utf8")).upstreamFiles ?? [] : [];
        result = await bundleGate({
            baseVencord: resolve(arg("--base-vencord")), headVencord: resolve(arg("--head-vencord")), bundles, upstreamFiles, ts,
            log: m => console.error(`patchFixGate: ${m}`)
        });
    } else {
        console.error("usage: patchFixGate.mjs diff|bundle ...");
        return 2;
    }
    const text = JSON.stringify(result, null, 2);
    if (out) writeFileSync(out, text + "\n"); else console.log(text);
    if (!result.ok) for (const p of result.problems) console.error(`patchFixGate: REFUSED: ${p}`);
    return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => {
        console.error(`patchFixGate: ${e?.stack ?? e}`);
        process.exit(2);
    });
}
