#!/usr/bin/env node
/**
 * Check every webpack patch Subline ships against Discord's CURRENT public
 * web bundle, and fail loudly when one no longer applies.
 *
 * WHY. Vencord patches Discord's webpack modules by text: a patch names a
 * module by a `find` (a string or regex that must occur in the module's
 * source) and rewrites it with `replacement.match`. When Discord ships a new
 * build, a `find` can stop matching, match a second module, or a `match` can
 * stop matching. Vencord then only logs a warning in the user's DevTools, and
 * the feature silently disappears. That is exactly how v0.2.0 shipped with no
 * message popover buttons (Vencord's MessagePopoverAPI patch no longer
 * matched). This script is the guard: run before every release.
 *
 * WHAT IS CHECKED. The patches that actually ship and actually run:
 *   - every Vencord plugin buildMod.mjs keeps (installer/scripts/vencordSource.mjs
 *     KEPT_PLUGIN_DIRS: _api, _core), taken from the pinned
 *     Vencord checkout in installer/build/vencord AFTER buildMod's source
 *     rewrites, and marked active the way Vencord's PluginManager decides it
 *     (required, enabledByDefault, a dependency, or an API a running plugin
 *     needs: messagePopoverButton needs MessagePopoverAPI, and so on);
 *   - Subline's own plugin (src/userplugins/vcTranslate: index.tsx and
 *     surfaces/patches.ts).
 * Inactive plugins are reported but never fail the check: their patches are
 * never applied.
 *
 * HOW, mirroring Vencord (src/webpack/patchWebpack.ts, src/utils/patches.ts
 * at the pinned commit):
 *   - finds and matches are canonicalised as Vencord does: `\i` becomes an
 *     identifier pattern and `#{intl::KEY}` becomes Discord's hashed key;
 *   - a `find` is tested against String(factory) of every webpack module;
 *     a normal patch must hit exactly ONE module (Vencord patches the first
 *     one it happens to load, so two hits is a coin toss), an `all` patch may
 *     hit any number;
 *   - replacements run in order on the progressively patched source; a
 *     non-global match must occur exactly once, a global one at least once
 *     (or exactly `expect` times when the replacement states it); `noWarn`
 *     replacements may have no effect.
 *
 * THE BUNDLE. https://discord.com/app (no cookies, no login) lists the
 * initial scripts; the webpack runtime in it maps every lazily loaded chunk
 * id to its file name. All of them are downloaded (a few hundred MB), each
 * chunk is evaluated in an empty VM context that only captures
 * `webpackChunkdiscord_app.push`, and the runtime's own inline modules are
 * cut out with the TypeScript parser. The download goes to a temporary
 * directory that is deleted afterwards unless --keep or --bundle-dir is used.
 *
 * Usage:
 *   node scripts/checkPatches.mjs                  # fetch, check, clean up
 *   node scripts/checkPatches.mjs --bundle-dir DIR # reuse / keep a download
 *   node scripts/checkPatches.mjs --json           # machine-readable rows
 *   node scripts/checkPatches.mjs --channel canary # ptb or canary instead of stable
 *   node scripts/checkPatches.mjs --vencord DIR    # a built Vencord checkout elsewhere
 * The JSON carries `build` (Discord's build number from app.html, null when
 * absent) and, per row, `features` (a Subline patch's feature ids).
 *
 * THE CANARY RULE. A fix must match Stable, PTB and Canary at once. When one
 * anchor cannot, two alternative patches for the same spot share a `oneOf`
 * id; they are checked as one group that passes when exactly one applies
 * (checkOneOf).
 * A SPOT DISCORD REMOVED. When Discord deletes the code a Subline patch
 * targets and the same text reaches the reader through a place another patch
 * already translates, the patch's find hitting no module passes, only with
 * proof from that build (GONE_SPOTS, goneSpotCovered).
 * Exit code 0 when every active patch is OK, 1 on any FAIL, 2 on an error
 * (network, missing Vencord checkout).
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALLER = join(ROOT, "installer");
const DEFAULT_VENCORD = join(INSTALLER, "build", "vencord");
const DISCORD = "https://discord.com";

/**
 * Discord's release channels and where each serves its web client. The same
 * patches run on all three; Canary and PTB get Discord's changes first, so a
 * failure there is the early warning for Stable.
 */
export const CHANNEL_ORIGINS = {
    stable: "https://discord.com",
    ptb: "https://ptb.discord.com",
    canary: "https://canary.discord.com"
};

/** The origin for a channel name, or null for an unknown one. */
export function originFor(channel) {
    return Object.hasOwn(CHANNEL_ORIGINS, channel) ? CHANNEL_ORIGINS[channel] : null;
}

/* ================================================================ matcher == */

/**
 * Vencord's canonicalizeMatch (src/utils/patches.ts), with the intl hash
 * function passed in so the pure logic can be tested without xxhash.
 */
export function canonicalize(match, hashKey) {
    let partial = typeof match === "string" ? match : match.source;
    partial = partial.replaceAll(/#{intl::([\w$+/]*)(?:::(\w+))?}/g, (_, key, modifier) => {
        const hashed = modifier === "raw" ? key : hashKey(key);
        const isString = typeof match === "string";
        const special = !Number.isNaN(Number(hashed[0])) || hashed.includes("+") || hashed.includes("/");
        if (special) {
            return isString ? `["${hashed}"]` : String.raw`(?:\["${hashed}"\])`.replaceAll("+", "\\+");
        }
        return isString ? `.${hashed}` : String.raw`(?:\.${hashed})`;
    });
    if (typeof match === "string") return partial;
    const source = partial.replaceAll(/(\\*)\\i/g, (m, escapes) =>
        escapes.length % 2 === 0 ? `${escapes}${String.raw`(?:[A-Za-z_$][\w$]*)`}` : m.slice(1));
    return new RegExp(source, match.flags);
}

export function findHits(find, code) {
    if (typeof find === "string") return code.includes(find);
    if (find.global) find.lastIndex = 0;
    return find.test(code);
}

export function countMatches(match, code) {
    if (typeof match === "string") {
        let n = 0;
        for (let i = code.indexOf(match); i !== -1; i = code.indexOf(match, i + match.length)) n++;
        return n;
    }
    const flags = match.flags.includes("g") ? match.flags : match.flags + "g";
    const re = new RegExp(match.source, flags);
    let n = 0;
    for (const m of code.matchAll(re)) { n++; if (m[0] === "") break; }
    return n;
}

/** Apply one replacement as Vencord does; a replace function that throws leaves a marker. */
export function applyReplacement(code, match, replace) {
    if (typeof match !== "string" && match.global) match.lastIndex = 0;
    try {
        return code.replace(match, replace);
    } catch {
        return code.replace(match, m => `${m}/*checkPatches: replace threw*/`);
    }
}

/**
 * Check one patch against the modules. `modules` is a Map of id → factory
 * source. Returns one row per replacement (or one row when the find fails).
 * Pure: everything it needs is passed in.
 */
export function checkPatch(patch, modules, { hashKey = k => k, pluginPath = "Vencord.Plugins.plugins[\"x\"]" } = {}) {
    const find = canonicalize(patch.find, hashKey);
    const hits = [];
    for (const [id, code] of modules) if (findHits(find, code)) hits.push(id);
    const replacements = Array.isArray(patch.replacement) ? patch.replacement : [patch.replacement];
    const base = { plugin: patch.plugin, find: String(patch.find), modules: hits.length, all: !!patch.all };

    if (hits.length === 0) {
        return [{ ...base, match: "", count: 0, ok: false, applies: false, why: "find matches no module" }];
    }
    if (!patch.all && hits.length > 1) {
        return [{ ...base, match: "", count: 0, ok: false, applies: false, why: `find matches ${hits.length} modules (${hits.slice(0, 5).join(", ")})` }];
    }

    const rows = [];
    // For an `all` patch each hit module is patched; report the totals.
    const perReplacement = replacements.map(() => ({ count: 0, applied: 0 }));
    for (const id of hits) {
        let code = modules.get(id);
        replacements.forEach((r, i) => {
            const match = canonicalize(r.match, hashKey);
            const n = countMatches(match, code);
            perReplacement[i].count += n;
            if (n > 0) {
                // A string replace is applied as Vencord would. A replace FUNCTION is never
                // called: it belongs to a plugin loaded with every import stubbed, and
                // one (ContextMenuAPI) loops forever on a stub. The matched text is kept
                // and marked instead, so the next replacement still sees a change.
                const replace = typeof r.replace === "string"
                    ? r.replace.replaceAll("$self", pluginPath)
                    : m => `${m}/*checkPatches*/`;
                const next = applyReplacement(code, match, replace);
                if (next !== code) perReplacement[i].applied++;
                code = next;
            }
        });
    }
    replacements.forEach((r, i) => {
        const match = canonicalize(r.match, hashKey);
        const global = typeof match !== "string" && match.global;
        const { count } = perReplacement[i];
        const noWarn = !!(patch.noWarn || r.noWarn);
        let ok;
        // `applies`: the replacement did its job, noWarn or not (the Canary
        // rule's "applies fully", checkOneOf).
        let applies;
        let why = "";
        if (typeof r.expect === "number") {
            ok = applies = count === r.expect;
            if (!ok) why = `expected ${r.expect} matches, found ${count}`;
        } else if (patch.all) {
            applies = count > 0;
            ok = applies || noWarn;
            if (!ok) why = "match found nowhere";
        } else if (global) {
            applies = count >= 1;
            ok = applies || noWarn;
            if (!ok) why = "global match found nothing";
        } else {
            applies = count === 1;
            ok = applies || (count === 0 && noWarn);
            if (!ok) why = count === 0 ? "match had no effect" : `match occurs ${count} times (only the first is patched)`;
            if (!ok && count > 1 && UPSTREAM_FIRST_MATCH_OK.has(`${base.plugin}|${base.find}`)) { ok = true; why = `match occurs ${count} times; upstream patches the first by design`; }
        }
        rows.push({ ...base, match: String(r.match), count, ok, applies, why });
    });
    return rows;
}

/**
 * Vencord's own non-global patches that match more than once on purpose
 * (Vencord patches the first; Subline does not use the feature). Each entry
 * is `plugin|find`, checked by hand against the pinned Vencord. Never a
 * Subline patch.
 *   BadgeAPI (Vencord 1.15.16): Vencord's badges in the profile; Discord's
 *   module calls getBadges in two places, the first is the profile's.
 */
const UPSTREAM_FIRST_MATCH_OK = new Set(["BadgeAPI|badge_directory_closed"]);

/* ============================================== the Canary rule (oneOf) == */

/**
 * Alternative patches for ONE spot, sharing a `oneOf` id: one matches the old
 * shape of Discord's code (Stable), one the new shape (Canary). Each member's
 * replacements are noWarn, so Vencord stays quiet about the one that does not
 * apply, and checkPatch alone would pass a member that applies nowhere. The
 * group passes when EXACTLY ONE member applies fully: its find hits exactly
 * one module (any module count for an `all` patch) and every replacement
 * matches its required count, noWarn ignored. Zero applying = the spot is
 * gone on this build; two = the code would be inserted twice.
 * One row for the whole group, under its first member's find.
 */
export function checkOneOf(members, modules, options = {}) {
    const applying = [];
    for (const m of members) {
        const rows = checkPatch(m, modules, options);
        if (rows.length > 0 && rows.every(r => r.applies)) applying.push(m);
    }
    const first = members[0];
    const ok = applying.length === 1;
    const why = ok ? ""
        : applying.length === 0 ? "no alternative applies"
            : applying.length === 2 ? "both alternatives apply (double insert)"
                : `${applying.length} alternatives apply (double insert)`;
    return {
        plugin: first.plugin, find: String(first.find), oneOf: String(first.oneOf), modules: applying.length, all: false,
        match: "", count: applying.length, ok, applies: ok, why,
        members: members.map(m => String(m.find)), features: featuresOf(first)
    };
}

/** A patch's feature ids (Subline patches carry them; Vencord's do not). */
function featuresOf(patch) {
    return Array.isArray(patch.features) ? patch.features.filter(f => typeof f === "string") : [];
}

/* ============================================ a spot Discord removed == */

/**
 * Subline patches whose code Discord REMOVED on newer builds, where the same
 * text now reaches the reader only through a place another Subline patch
 * (`coveredBy`) already translates. On such a build the patch's find hits no
 * module: Vencord never applies it (no warning, nothing changes) and the
 * reader loses nothing. Its row passes there only with proof read from that
 * build (goneSpotCovered):
 *   - `module` (literal text) hits exactly one module: the code that
 *     replaced the patched one;
 *   - every `prop` in it (at least one) is a prop of an element made from a
 *     component imported from the one module the `coveredBy` find hits;
 *   - the `coveredBy` patch passes on the same build.
 * Anything less and the row fails as before, with the reason added. Where the
 * find still hits a module (Stable until it gets Discord's change), nothing
 * here applies: the patch is checked as every other one.
 * Remove an entry with its patch once every channel has Discord's change
 * (relay/src/features.ts FIND_FEATURES drops the find then too).
 */
export const GONE_SPOTS = [
    {
        plugin: "VcTranslate",
        find: "DMSidePanelWishlistItemCard",
        // Seen on Canary 676152 and 676214 (2026-11-17): the DM side profile
        // module lost its old (non-redesign) layout and that experiment name.
        why: "Discord removed the DM side profile's old layout; its bios now render through the About Me section",
        module: "layout:\"SIDEBAR\"",
        prop: "userBio:",
        coveredBy: "getBoundingClientRect().height>57.75"
    }
];

const IDENT = String.raw`[A-Za-z_$][\w$]*`;

/**
 * Is a GONE_SPOTS entry's text covered on this build? `coveringRows` are the
 * rows of the `coveredBy` patch on the same modules. Returns { ok, why }.
 */
export function goneSpotCovered(spot, modules, coveringRows) {
    const hitsOf = needle => [...modules].filter(([, code]) => code.includes(needle)).map(([id]) => id);
    const at = hitsOf(spot.module);
    if (at.length !== 1) return { ok: false, why: `the code that replaced it (${spot.module}) is in ${at.length} modules, not 1` };
    const by = hitsOf(spot.coveredBy);
    if (by.length !== 1) return { ok: false, why: `the covering find (${spot.coveredBy}) is in ${by.length} modules, not 1` };
    if (coveringRows.length === 0 || !coveringRows.every(r => r.ok && r.applies)) return { ok: false, why: `the covering patch (${spot.coveredBy}) does not pass` };
    const code = modules.get(at[0]);
    const total = code.split(spot.prop).length - 1;
    if (total === 0) return { ok: false, why: `no ${spot.prop} in the code that replaced it` };
    // Each element `(0,X.jsx)(V.Y,{flat props})` whose props hold `prop`,
    // and the module V was imported from (`V=t(<id>)`).
    let covered = 0;
    for (const m of code.matchAll(new RegExp(String.raw`\(0,${IDENT}\.jsxs?\)\((${IDENT})\.${IDENT},\{([^{}]*)\}\)`, "g"))) {
        const props = `,${m[2]}`;
        const n = props.split(`,${spot.prop}`).length - 1;
        if (n === 0) continue;
        const from = new RegExp(String.raw`(?:^|[^\w$])${m[1].replaceAll("$", "\\$")}=${IDENT}\((\d+)\)`).exec(code);
        if (from && from[1] === String(by[0])) covered += n;
    }
    if (covered !== total) return { ok: false, why: `${total - covered} of the ${total} ${spot.prop} in the code that replaced it are not rendered through the covering patch's module` };
    return { ok: true, why: "" };
}

/**
 * Check every patch of every plugin. Patches sharing a `oneOf` (within one
 * plugin) form one group and one row (checkOneOf); every other patch gives
 * checkPatch's rows. Rows carry `active` and the patch's `features`. A row
 * of a GONE_SPOTS patch whose find hits no module passes only with proof
 * (goneSpotCovered), and then carries `gone: true`.
 * Returns { rows, failed } where failed = active rows that are not ok.
 */
export function checkPlugins(plugins, active, modules, { hashKey = k => k, trace = null } = {}) {
    const rows = [];
    for (const p of plugins) {
        if (trace) trace(p.name);
        const start = rows.length;
        const opts = { hashKey, pluginPath: `Vencord.Plugins.plugins[${JSON.stringify(p.name)}]` };
        const isActive = active.has(p.name);
        const groups = new Map();
        for (const patch of p.patches ?? []) {
            if (typeof patch.oneOf === "string" && patch.oneOf) {
                const g = groups.get(patch.oneOf);
                if (g) { g.push({ ...patch, plugin: p.name }); continue; }
                const members = [{ ...patch, plugin: p.name }];
                groups.set(patch.oneOf, members);
                // The group's row goes where its first member stands.
                rows.push({ pending: members });
                continue;
            }
            const res = checkPatch({ ...patch, plugin: p.name }, modules, opts);
            for (const r of res) rows.push({ ...r, features: featuresOf(patch), active: isActive, predicate: typeof patch.predicate === "function" });
        }
        for (let i = 0; i < rows.length; i++) {
            const pending = rows[i].pending;
            if (pending) rows[i] = { ...checkOneOf(pending, modules, opts), active: isActive, predicate: typeof pending[0].predicate === "function" };
        }
        for (let i = start; i < rows.length; i++) {
            const r = rows[i];
            if (r.ok || r.oneOf || r.modules !== 0) continue;
            const spot = GONE_SPOTS.find(s => s.plugin === p.name && s.find === r.find);
            if (!spot) continue;
            const covering = rows.slice(start).filter(x => x.find === spot.coveredBy && !x.oneOf);
            const proof = goneSpotCovered(spot, modules, covering);
            rows[i] = proof.ok
                ? { ...r, ok: true, gone: true, why: `gone on this build: ${spot.why}; covered by ${spot.coveredBy}` }
                : { ...r, why: `${r.why}; not proven gone: ${proof.why}` };
        }
    }
    return { rows, failed: rows.filter(r => !r.ok && r.active) };
}

/** The Discord build number in an app.html page (the relay's watch reads the same field). */
export function buildFromHtml(html) {
    const m = /"BUILD_NUMBER":"(\d{5,8})"/.exec(html);
    return m ? Number(m[1]) : null;
}

/* ========================================================= bundle loading == */

/** File names of every chunk the webpack runtime can load, from its `.u` function. */
export function lazyChunkFiles(runtimeSource) {
    const at = runtimeSource.indexOf(".u=e=>");
    if (at === -1) throw new Error("webpack runtime: no chunk filename function (.u=e=>) found");
    const start = at + 3;
    // The function ends where the runtime's next property starts (`.g=`, the
    // global object). The runtime's own name changes between builds: `T`
    // until 2026-11, `m` on Canary 660264.
    const next = /,[A-Za-z_$][\w$]*\.g=/g;
    next.lastIndex = start;
    const end = next.exec(runtimeSource)?.index ?? -1;
    const src = runtimeSource.slice(start, end === -1 ? runtimeSource.indexOf(";", start) : end);
    const u = vm.runInNewContext(`(${src})`);
    const ids = new Set();
    for (const m of src.matchAll(/"(\d+)"===e/g)) ids.add(m[1]);
    for (const m of src.matchAll(/(\d+):"[0-9a-f]{16}"/g)) ids.add(m[1]);
    const files = new Set();
    for (const id of ids) {
        const f = u(id);
        if (/^([\w-]+\.)?[0-9a-f]{16}\.js$/.test(f)) files.add(f);
    }
    return [...files];
}

/** Modules pushed by a chunk file: id → String(factory), exactly what Vencord tests. */
// ONE context for every chunk: a context per chunk (5,000+) kept gigabytes alive.
let chunkContext = null;
let chunkSink = null;
export function modulesFromChunk(source) {
    const out = new Map();
    if (chunkContext === null) {
        const chunks = [];
        chunks.push = (...items) => {
            for (const item of items) {
                const mods = Array.isArray(item) ? item[1] : null;
                if (mods && typeof mods === "object") for (const [id, fn] of Object.entries(mods)) chunkSink.set(id, String(fn));
            }
            return 0;
        };
        const sandbox = { webpackChunkdiscord_app: chunks };
        sandbox.self = sandbox;
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;
        chunkContext = vm.createContext(sandbox);
    }
    chunkSink = out;
    try {
        vm.runInContext(source, chunkContext, { timeout: 5_000 });
    } catch {
        // A chunk that does more than push (rare) still pushed first.
    }
    // Whatever a chunk left on the shared global (only the push array is used).
    chunkContext.webpackChunkdiscord_app.length = 0;
    return out;
}

/** The runtime's inline module table (webpack 5: `f={123(e,t,n){...},...}`), via the TS parser. */
export function modulesFromRuntime(source, ts) {
    const out = new Map();
    const sf = ts.createSourceFile("runtime.js", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    const visit = node => {
        if (ts.isObjectLiteralExpression(node) && node.properties.length > 0) {
            const props = node.properties;
            const isModuleTable = props.every(p => {
                const name = p.name && (ts.isNumericLiteral(p.name) || (ts.isStringLiteral(p.name) && /^\d+$/.test(p.name.text)));
                if (!name) return false;
                if (ts.isMethodDeclaration(p)) return true;
                return ts.isPropertyAssignment(p) && (ts.isFunctionExpression(p.initializer) || ts.isArrowFunction(p.initializer));
            });
            if (isModuleTable && props.length >= 3) {
                for (const p of props) {
                    const id = p.name.text;
                    const code = ts.isMethodDeclaration(p) ? p.getText(sf) : p.initializer.getText(sf);
                    out.set(id, code);
                }
                return;
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

/**
 * One file of Discord's bundle, 3 tries. Each try has a deadline (the
 * request and the body): a server that stops answering never holds the
 * check, or the publish lock that waits on it, for ever.
 */
export const DOWNLOAD_TIMEOUT_MS = 60_000;
export async function download(url, dest, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (subline patch check)" }, signal: AbortSignal.timeout(timeoutMs) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
            return;
        } catch (e) {
            if (attempt === 3) throw new Error(`download ${url} failed: ${e.message}`);
        }
    }
}

async function pool(items, size, fn) {
    let i = 0;
    const workers = Array.from({ length: size }, async () => {
        while (i < items.length) {
            const item = items[i++];
            await fn(item);
        }
    });
    await Promise.all(workers);
}

/** Download (or reuse) the whole public bundle into `dir`; returns { files, runtime }. */
export async function fetchBundle(dir, log = () => { }, origin = DISCORD) {
    mkdirSync(dir, { recursive: true });
    const htmlPath = join(dir, "app.html");
    if (!existsSync(htmlPath)) await download(`${origin}/app`, htmlPath);
    const html = readFileSync(htmlPath, "utf8");
    const initial = [...new Set([...html.matchAll(/(?:src|href)="\/assets\/([\w.-]+\.js)"/g)].map(m => m[1]))];
    const runtime = initial.find(f => /^web\.[0-9a-f]+\.js$/.test(f));
    if (!runtime) throw new Error("discord.com/app: no web.<hash>.js runtime script found");
    const have = new Set(readdirSync(dir));
    const missing = initial.filter(f => !have.has(f));
    log(`  ${initial.length} initial scripts (${missing.length} to download)`);
    await pool(missing, 24, f => download(`${origin}/assets/${f}`, join(dir, f)));
    const lazy = lazyChunkFiles(readFileSync(join(dir, runtime), "utf8")).filter(f => !initial.includes(f));
    const have2 = new Set(readdirSync(dir));
    const missingLazy = lazy.filter(f => !have2.has(f));
    log(`  ${lazy.length} lazily loaded chunks (${missingLazy.length} to download)`);
    await pool(missingLazy, 24, f => download(`${origin}/assets/${f}`, join(dir, f)));
    return { files: [...initial, ...lazy], runtime };
}

export function loadModules(dir, files, runtime, ts) {
    const modules = new Map();
    for (const f of files) {
        const src = readFileSync(join(dir, f), "utf8");
        const mods = f === runtime ? modulesFromRuntime(src, ts) : modulesFromChunk(src);
        for (const [id, code] of mods) modules.set(id, code);
    }
    return modules;
}

/* ========================================================= plugin loading == */

/** The Vencord plugin entry files under the kept plugin directories. */
export function keptPluginEntries(vencordDir, keptDirs) {
    const entries = [];
    const pluginsDir = join(vencordDir, "src", "plugins");
    const entryIn = d => ["index.ts", "index.tsx"].map(n => join(d, n)).find(existsSync);
    for (const kept of keptDirs) {
        const dir = join(pluginsDir, kept);
        if (!existsSync(dir)) throw new Error(`kept plugin dir missing: ${dir}`);
        const own = entryIn(dir);
        if (own) { entries.push(own); continue; }
        for (const name of readdirSync(dir)) {
            const p = join(dir, name);
            if (statSync(p).isDirectory()) { const e = entryIn(p); if (e) entries.push(e); }
            else if (/\.tsx?$/.test(name)) entries.push(p);
        }
    }
    return entries;
}

/**
 * The kept plugin dirs of the checkout that built `vencordDir`: a build at
 * <checkout>/installer/build/vencord (the patch check workflow builds each
 * branch in its own worktree) reads that checkout's list, else this one's.
 */
function keptDirsFromBuildMod(vencordDir) {
    const own = join(vencordDir, "..", "..", "scripts", "vencordSource.mjs");
    const file = existsSync(own) ? own : join(INSTALLER, "scripts", "vencordSource.mjs");
    const src = readFileSync(file, "utf8");
    const m = src.match(/const KEPT_PLUGIN_DIRS = (\[[^\]]*\]);/);
    if (!m) throw new Error(`${file}: KEPT_PLUGIN_DIRS not found`);
    return JSON.parse(m[1]);
}

const STUB_RUNTIME = `
globalThis.__vcStub = function stub(name) {
    const target = function () { };
    const p = new Proxy(target, {
        get(t, k) {
            if (k === Symbol.toPrimitive) return () => "";
            if (k === "then") return undefined;
            if (k === "__esModule") return true;
            if (k === "default") return p;
            return p;
        },
        apply() { return p; },
        construct() { return p; },
        has() { return true; },
        // esbuild's __toESM copies OWN properties into an object whose prototype is
        // this one; a catch-all prototype keeps every named import resolvable.
        getPrototypeOf() { return catchAll; }
    });
    const catchAll = new Proxy({}, { get: () => p });
    return p;
};
globalThis.__vcJsx = globalThis.__vcStub("jsx");
globalThis.__vcFragment = globalThis.__vcStub("Fragment");
globalThis.__vcTypes = new Proxy({
    __esModule: true,
    default: x => x,
    definePluginSettings: () => globalThis.__vcStub("settings")
}, {
    get: (t, k) => k in t ? t[k] : globalThis.__vcStub(String(k)),
    getPrototypeOf: () => new Proxy({}, { get: (_, k) => globalThis.__vcStub(String(k)) })
});
`;

/** Bundle one plugin entry with esbuild, every Vencord/Discord import stubbed, and return the plugin object. */
async function loadPlugin(entry, esbuild) {
    const stubPlugin = {
        name: "stub-imports",
        setup(b) {
            b.onResolve({ filter: /^@utils\/types$/ }, () => ({ path: "types", namespace: "vc-types" }));
            b.onResolve({ filter: /\.(css|svg|png|gif|webp)(\?.*)?$|\?managed$|\?raw$/ }, a => ({ path: a.path, namespace: "vc-stub" }));
            b.onResolve({ filter: /^[^./]/ }, a => ({ path: a.path, namespace: "vc-stub" }));
            b.onLoad({ filter: /.*/, namespace: "vc-types" }, () => ({ contents: "module.exports = globalThis.__vcTypes;", loader: "js" }));
            b.onLoad({ filter: /.*/, namespace: "vc-stub" }, a => ({ contents: `module.exports = globalThis.__vcStub(${JSON.stringify(a.path)});`, loader: "js" }));
        }
    };
    const out = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "cjs",
        platform: "node",
        logLevel: "silent",
        jsx: "transform",
        jsxFactory: "__vcJsx",
        jsxFragment: "__vcFragment",
        define: {
            IS_WEB: "false", IS_EXTENSION: "false", IS_USERSCRIPT: "false", IS_STANDALONE: "true",
            IS_DEV: "false", IS_REPORTER: "false", IS_ANTI_CRASH_TEST: "false", IS_UPDATER_DISABLED: "true",
            IS_DISCORD_DESKTOP: "true", IS_VESKTOP: "false", VERSION: "\"0\"", BUILD_TIMESTAMP: "0"
        },
        plugins: [stubPlugin]
    });
    const code = out.outputFiles[0].text;
    const sandbox = { module: { exports: {} }, console: { log() { }, warn() { }, error() { }, info() { }, debug() { } }, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder };
    sandbox.exports = sandbox.module.exports;
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(STUB_RUNTIME, sandbox);
    for (const g of ["VencordNative", "Vencord", "DiscordNative", "document", "navigator", "location", "localStorage", "sessionStorage", "performance", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "MutationObserver", "ResizeObserver", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "fetch"]) {
        vm.runInContext(`globalThis[${JSON.stringify(g)}] = globalThis.__vcStub(${JSON.stringify(g)});`, sandbox);
    }
    vm.runInContext(code, sandbox, { filename: entry, timeout: 10_000 });
    const plugin = sandbox.module.exports.default ?? sandbox.module.exports;
    return plugin;
}

/** Which plugins Vencord actually starts, mirroring PluginManager.ts. */
export function activePlugins(plugins) {
    const byName = new Map(plugins.map(p => [p.name, p]));
    const active = new Set(plugins.filter(p => p.required || p.enabledByDefault || p.subline).map(p => p.name));
    let grew = true;
    while (grew) {
        grew = false;
        for (const name of [...active]) {
            const p = byName.get(name);
            const needs = [...(p?.dependencies ?? [])];
            if (p?.commands?.length) needs.push("CommandsAPI");
            if (p?.onBeforeMessageEdit || p?.onBeforeMessageSend || p?.onMessageClick) needs.push("MessageEventsAPI");
            if (p?.chatBarButton) needs.push("ChatInputButtonAPI");
            if (p?.renderMemberListDecorator) needs.push("MemberListDecoratorsAPI");
            if (p?.renderMessageAccessory) needs.push("MessageAccessoriesAPI");
            if (p?.renderMessageDecoration) needs.push("MessageDecorationsAPI");
            if (p?.messagePopoverButton) needs.push("MessagePopoverAPI");
            if (p?.userProfileBadge) needs.push("BadgeAPI");
            for (const n of needs) if (!active.has(n)) { active.add(n); grew = true; }
        }
    }
    return active;
}

/**
 * The plugins a built Vencord checkout ships (the kept Vencord plugins, then
 * Subline's), which of them Vencord starts, and the intl hash function of
 * that checkout. The checkout must be built (its node_modules present).
 */
export async function loadShipped(vencordDir) {
    const vreq = createRequire(join(vencordDir, "package.json"));
    const esbuild = vreq("esbuild");
    const { hash: h64 } = await import(pathToFileURL(vreq.resolve("@intrnl/xxhash64")).href);
    const hashKey = key => runtimeHashMessageKey(key, h64);
    const entries = keptPluginEntries(vencordDir, keptDirsFromBuildMod(vencordDir));
    const plugins = [];
    for (const entry of entries) {
        const p = await loadPlugin(entry, esbuild);
        if (p && p.name) plugins.push(p);
    }
    const subline = join(vencordDir, "src", "userplugins", "vcTranslate", "index.tsx");
    const sublineEntry = existsSync(subline) ? subline : join(ROOT, "src", "userplugins", "vcTranslate", "index.tsx");
    const sp = await loadPlugin(sublineEntry, esbuild);
    sp.subline = true;
    plugins.push(sp);
    return { plugins, active: activePlugins(plugins), hashKey };
}

/* ================================================================== main == */

function table(rows) {
    const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
    const lines = rows.map(r => [
        r.ok ? "OK  " : r.active ? "FAIL" : "off ",
        cut(r.active ? r.plugin : `${r.plugin} (off)`, 26).padEnd(26),
        cut(r.find, 44).padEnd(44),
        String(r.modules).padStart(3),
        String(r.count).padStart(3),
        cut(r.match, 50) + (r.why ? `  <- ${r.why}` : "")
    ].join("  "));
    return ["STAT  plugin                      find                                          mod  hit  match", ...lines].join("\n");
}

async function main(argv) {
    const arg = name => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };
    const json = argv.includes("--json");
    const keep = argv.includes("--keep");
    const vencordDir = resolve(arg("--vencord") ?? DEFAULT_VENCORD);
    const channel = arg("--channel") ?? "stable";
    const origin = originFor(channel);
    if (origin === null) {
        console.error(`checkPatches: unknown --channel ${channel}. Use one of: ${Object.keys(CHANNEL_ORIGINS).join(", ")}.`);
        return 2;
    }
    const t0 = Date.now();
    const log = json ? () => { } : m => console.log(`${m}${m.startsWith(" ") ? "" : `  (${Math.round((Date.now() - t0) / 1000)}s)`}`);

    if (!existsSync(join(vencordDir, "node_modules"))) {
        console.error(`checkPatches: no built Vencord checkout at ${vencordDir}. Run \`pnpm build:mod\` in installer/ first.`);
        return 2;
    }
    const ts = createRequire(join(INSTALLER, "package.json"))("typescript");

    log("1/3  Loading the patches that ship");
    const { plugins, active, hashKey } = await loadShipped(vencordDir);
    log(`     ${plugins.length} plugins, ${plugins.reduce((n, p) => n + (p.patches?.length ?? 0), 0)} patches, ${[...active].length} active`);

    log(`2/3  Fetching Discord's public web bundle (${channel}, ${origin})`);
    const bundleArg = arg("--bundle-dir");
    const dir = bundleArg ? resolve(bundleArg) : mkdtempSync(join(tmpdir(), "subline-discord-bundle-"));
    let modules;
    let build = null;
    try {
        const { files, runtime } = await fetchBundle(dir, log, origin);
        build = buildFromHtml(readFileSync(join(dir, "app.html"), "utf8"));
        modules = loadModules(dir, files, runtime, ts);
        log(`     ${modules.size} webpack modules`);
    } finally {
        if (!bundleArg && !keep) rmSync(dir, { recursive: true, force: true });
    }

    log("3/3  Checking every patch");
    const trace = process.env.CHECKPATCHES_TRACE
        ? name => console.error(`  checking ${name} at ${Math.round((Date.now() - t0) / 1000)}s, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`)
        : null;
    const { rows, failed } = checkPlugins(plugins, active, modules, { hashKey, trace });
    if (json) console.log(JSON.stringify({ ok: failed.length === 0, channel, build, modules: modules.size, rows }, null, 2));
    else {
        console.log(table(rows));
        console.log(failed.length === 0
            ? `\nAll ${rows.filter(r => r.active).length} active patch checks pass against ${modules.size} modules.`
            : `\n${failed.length} active patch check(s) FAILED. Discord changed under these patches; fix them before releasing.`);
    }
    return failed.length === 0 ? 0 : 1;
}

/** Vencord's runtimeHashMessageKey (src/utils/intlHash.ts), with the xxhash64 function passed in. */
export function runtimeHashMessageKey(key, h64) {
    const TABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".split("");
    const hash = BigInt(h64(key, 0));
    const bytes = [];
    const byteCount = Math.ceil(Math.floor(Math.log2(Number(hash)) + 1) / 8);
    for (let i = 0; i < byteCount; i++) bytes.unshift(Number((hash >> BigInt(8 * i)) & 255n));
    // Vencord reverses on little-endian machines (every machine this runs on).
    const b = new Uint8Array(bytes).reverse();
    return [
        TABLE[b[0] >> 2], TABLE[((b[0] & 0x03) << 4) | (b[1] >> 4)], TABLE[((b[1] & 0x0f) << 2) | (b[2] >> 6)],
        TABLE[b[2] & 0x3f], TABLE[b[3] >> 2], TABLE[((b[3] & 0x03) << 4) | (b[4] >> 4)]
    ].join("");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => {
        console.error(`checkPatches: ${e?.stack ?? e}`);
        process.exit(2);
    });
}
