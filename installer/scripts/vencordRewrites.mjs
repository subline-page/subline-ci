/**
 * Source rewrites applied to the pinned Vencord checkout before it is built.
 *
 * Each rewrite is ANCHORED: the text it replaces must appear exactly once, or
 * the build fails. A pin bump that moves the code then stops the build instead
 * of silently shipping without the change.
 *
 * Pure functions over source text, so a test can run them on the pinned file
 * without a checkout or a network.
 */

/** Replace `from` with `to`, requiring exactly one occurrence of `from`. */
export function rewriteExactlyOnce(source, from, to, { file, what }) {
    const seen = source.split(from).length - 1;
    if (seen !== 1) {
        throw new Error(
            `Cannot rewrite ${file}: expected exactly one ${what}, found ${seen}. `
            + "The pinned Vencord commit has changed this code; re-derive the anchor against the new source and rebuild."
        );
    }
    return source.replace(from, () => to);
}

export const PERSIST_FILE = "src/main/persistAfterDiscordUpdates.ts";

const PERSIST_IMPORT = `import { copyFileSync, existsSync, readdirSync, renameSync } from "original-fs";`;
const PERSIST_IMPORT_WITH_RW = `import { closeSync, copyFileSync, existsSync, linkSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "original-fs";`;

/** The two lines upstream runs on a Windows host update. The marker block goes right after them. */
export const PERSIST_ANCHOR = "        renameSync(newAppAsar, newAppAsarBackup);\n        copyFileSync(oldVencordAsar, newAppAsar);\n";

/**
 * Plain JavaScript (no type syntax), so a test can execute it as is. Free
 * names: existsSync, readFileSync, writeFileSync, join, oldResources,
 * resources, newAppAsarBackup, console.
 *
 * WHY: upstream copies the OLD folder's app.asar (Subline's stub) into the NEW
 * app-x.y.z folder and nothing else, so the new folder had no
 * subline-patch.json and Subline's helper and uninstall did not know it as
 * Subline's (field logs 2026-09 and 2026-10). The marker is not copied
 * verbatim: discordVersion, backupPath and patchedAt describe the folder it
 * sits in, so they are rewritten for the new one. Its own try, so a marker
 * failure never undoes or blocks the stub copy that keeps Discord translating.
 */
export const MARKER_CARRY_BLOCK = [
    "        // Subline: carry the ownership marker into the new app folder.",
    "        try {",
    "            const sublineOldMarker = join(oldResources, \"subline-patch.json\");",
    "            if (existsSync(sublineOldMarker)) {",
    "                const sublineMarker = JSON.parse(readFileSync(sublineOldMarker, \"utf8\"));",
    "                if (sublineMarker !== null && typeof sublineMarker === \"object\" && sublineMarker.product === \"subline\") {",
    "                    try {",
    "                        const sublineVersion = JSON.parse(readFileSync(join(resources, \"build_info.json\"), \"utf8\")).version;",
    "                        if (typeof sublineVersion === \"string\") sublineMarker.discordVersion = sublineVersion;",
    "                    } catch { }",
    "                    sublineMarker.backupPath = newAppAsarBackup;",
    "                    sublineMarker.patchedAt = new Date().toISOString();",
    "                    writeFileSync(join(resources, \"subline-patch.json\"), JSON.stringify(sublineMarker, null, 4) + \"\\n\", \"utf8\");",
    "                }",
    "            }",
    "        } catch (sublineErr) {",
    "            console.error(\"[Subline] Could not carry the patch marker to the new Discord folder\", sublineErr);",
    "        }",
    ""
].join("\n");

/** The import the quit hook needs, added after upstream's events import. */
export const EVENTS_IMPORT = `import EventEmitter from "events";\n`;
export const SPAWN_IMPORT = `import { spawn as sublineSpawn } from "child_process";\n`;

/** Upstream's before-quit line. The quit hook goes right after it, inside the same platform block. */
export const BEFORE_QUIT_ANCHOR = "    app.on(\"before-quit\", patchLatest);\n";

/**
 * Start Subline's background helper as Discord REALLY quits, on Windows
 * (audit 2026-10-06 #28). A repair that needs app.asar written waits for
 * Discord to be closed; the helper only looked every 5 minutes, so a quit
 * and reopen inside that gap was never caught and the same "quit Discord"
 * notice came back day after day.
 *
 * will-quit fires on a real quit only (closing the window to the tray is
 * not one). It writes discord-quit.json in Subline's folder (only when that
 * folder exists: Subline is installed for this account), so the helper knows
 * Discord is on its way out and waits up to 30 s for it to finish exiting,
 * then runs `schtasks /Run` on the helper task: a fixed command, detached and
 * hidden, so Discord's quit is never held up. A task that is not there, or
 * a run already going (IgnoreNew), is a no-op. Its own try: it can never
 * stop Discord quitting.
 *
 * Plain JavaScript (no type syntax). Free names: app, existsSync,
 * writeFileSync, join, sublineSpawn, process, console.
 */
export const QUIT_HOOK_BLOCK = [
    "",
    "    // Subline: start the background helper as Discord really quits (Windows).",
    "    if (process.platform === \"win32\") app.on(\"will-quit\", () => {",
    "        try {",
    "            const sublineLocal = process.env.LOCALAPPDATA;",
    "            if (!sublineLocal) return;",
    "            const sublineDir = join(sublineLocal, \"Subline\");",
    "            if (!existsSync(sublineDir)) return;",
    "            writeFileSync(join(sublineDir, \"discord-quit.json\"), JSON.stringify({ at: Date.now(), pid: process.pid }) + \"\\n\", \"utf8\");",
    "            sublineSpawn(\"schtasks.exe\", [\"/Run\", \"/TN\", \"\\\\Subline\\\\Helper\"], { detached: true, stdio: \"ignore\", windowsHide: true }).unref();",
    "        } catch (sublineErr) {",
    "            console.error(\"[Subline] Could not start the background helper on quit\", sublineErr);",
    "        }",
    "    });",
    ""
].join("\n");

/** Upstream's platform block. The macOS host-patch block goes right before it. */
export const PLATFORM_BLOCK_ANCHOR = "if (process.platform === \"win32\" || process.platform === \"linux\") {\n";

/**
 * macOS (0.2.15): Subline in Discord's desktop_core, never inside Discord.app.
 *
 * Discord.app is code-signed and sealed: a file changed or added in it before
 * its first start makes macOS refuse it as "damaged" (owner's Mac, Discord
 * 0.0.426, 2026-12-10), and the refusal stays for that copy. So nothing here
 * writes under any .app. Discord keeps its JavaScript modules outside the
 * app, in <branch>/app-<v>/modules/discord_desktop_core-<n>/discord_desktop_core
 * (index.js = `module.exports = require('./core.asar');`), and its bootstrap
 * loads that index.js to start the desktop core, which creates the window.
 * Subline's loader goes there (installer/src/patcher/core.ts).
 *
 * From inside the Discord Subline is loaded in, at "host-updated" (Discord's
 * updater finished a new copy while Discord runs), before-quit (Discord quits
 * to switch to a new copy) and 30 s after start, every desktop_core of the
 * running copy and of every NEWER whole copy whose index.js is Discord's own
 * gets Subline's loader (temp file + rename; Discord's own kept as _index.js)
 * and a marker. Another mod's index.js is never touched. Same lock file as
 * the helper (.subline-patching, patcher/patchLock.ts), in the core folder.
 * Every attempt (with the errno) goes to Subline/mac-host-patch.json.
 *
 * A Discord update found at a COLD start never loads the old desktop_core, so
 * this hook is not running then; the core guard agent (helper/coreGuard.ts)
 * covers that, woken by install-state at the switch.
 *
 * Plain JavaScript, injected with Function.prototype.toString. Free names:
 * existsSync, readFileSync, writeFileSync, readdirSync, renameSync, statSync,
 * unlinkSync, openSync, closeSync, join, dirname, basename, console, process,
 * globalThis. Returns the core folders written.
 */
function sublinePatchMacCores(resources, home, why) {
    const done = [];
    const attempts = [];
    const STUB_MAX = 64 * 1024;
    const versionOf = name => name.slice(4).split(".").map(Number);
    const newer = (a, b) => {
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
        }
        return false;
    };
    const isOriginal = text => /^\s*module\.exports\s*=\s*require\(\s*(["'])\.\/core\.asar\1\s*\)\s*;?\s*$/.test(text);
    const loaderOf = text => {
        const m = /^const L=("(?:[^"\\]|\\.)*");\n/.exec(text);
        if (!m) return null;
        try {
            const v = JSON.parse(m[1]);
            return typeof v === "string" && v ? v : null;
        } catch {
            return null;
        }
    };
    // Byte-identical to installer/src/patcher/core.ts coreLoaderSource (a test runs both).
    const sublineCoreLoader = L => "const L=" + JSON.stringify(L) + ";\n"
        + "try{globalThis.__sublineCoreDir=__dirname;const f=require(\"fs\");f.accessSync(L,f.constants.R_OK);"
        + "if(!globalThis.__sublineLoaded){globalThis.__sublineEntry=\"desktop_core\";globalThis.__sublineLoaderPath=L;require(L)}}"
        + "catch(e){console.error(\"[Subline] not loaded; Discord starts without it\",e)}\n"
        + "module.exports=require(\"./core.asar\");\n";
    const readSmall = path => {
        try {
            if (!existsSync(path) || statSync(path).size > STUB_MAX) return null;
            return readFileSync(path, "utf8");
        } catch {
            return null;
        }
    };
    const markerAt = dir => {
        try {
            const m = JSON.parse(readFileSync(join(dir, "subline-patch.json"), "utf8"));
            return m !== null && typeof m === "object" && m.product === "subline" && typeof m.loaderPath === "string" ? m : null;
        } catch {
            return null;
        }
    };
    const coreDirs = modulesDir => {
        let names;
        try {
            names = readdirSync(modulesDir);
        } catch {
            return [];
        }
        const out = names.map(n => /^discord_desktop_core-(\d+)$/.exec(n)).filter(Boolean)
            .sort((a, b) => Number(b[1]) - Number(a[1]))
            .map(m => join(modulesDir, m[0], "discord_desktop_core"));
        out.push(join(modulesDir, "discord_desktop_core"));
        return out.filter(d => existsSync(join(d, "index.js")));
    };
    const writeVia = (path, text) => {
        const temp = join(dirname(path), ".subline-index.js.tmp");
        writeFileSync(temp, text, "utf8");
        try {
            renameSync(temp, path);
        } catch (e) {
            try { unlinkSync(temp); } catch { }
            throw e;
        }
    };
    try {
        if (!resources || !home) return done;
        const hostApp = dirname(dirname(resources));
        const appName = basename(hostApp);
        const dirName = { "Discord.app": "discord", "Discord PTB.app": "discordptb", "Discord Canary.app": "discordcanary" }[appName];
        if (!dirName) return done;
        const branchDir = join(home, "Library", "Application Support", dirName);
        const sublineDir = join(home, "Library", "Application Support", "Subline");
        if (!existsSync(branchDir) || !existsSync(sublineDir)) return done;
        // Whose Discord is this: the core this process loaded carries our marker,
        // or (an older Subline) the marker beside its app.asar stub. Read only.
        const g = globalThis;
        const runningCore = typeof g.__sublineCoreDir === "string" ? g.__sublineCoreDir : null;
        const template = (runningCore !== null && markerAt(runningCore)) || markerAt(resources);
        const loaderPath = (typeof g.__sublineLoaderPath === "string" && g.__sublineLoaderPath) || (template && template.loaderPath) || null;
        if (!template || !loaderPath || !existsSync(loaderPath)) return done;
        const wanted = sublineCoreLoader(loaderPath);
        let running = null;
        const runningDir = basename(dirname(hostApp));
        if (/^app-\d+(\.\d+)*$/.test(runningDir)) running = versionOf(runningDir);
        else {
            try {
                const v = JSON.parse(readFileSync(join(resources, "build_info.json"), "utf8")).version;
                if (typeof v === "string" && /^\d+(\.\d+)*$/.test(v)) running = v.split(".").map(Number);
            } catch { }
        }
        for (const name of readdirSync(branchDir)) {
            if (!/^app-\d+(\.\d+)*$/.test(name)) continue;
            if (running !== null && newer(running, versionOf(name))) continue;
            if (!existsSync(join(branchDir, name, appName, "Contents", "Info.plist"))) continue;
            let discordVersion = null;
            try {
                discordVersion = JSON.parse(readFileSync(join(branchDir, name, appName, "Contents", "Resources", "build_info.json"), "utf8")).version;
            } catch { }
            for (const dir of coreDirs(join(branchDir, name, "modules"))) {
                const indexPath = join(dir, "index.js");
                let lockFd = null;
                try {
                    const first = readSmall(indexPath);
                    if (first === null) continue;
                    if (first === wanted && markerAt(dir)) continue;
                    const ours = first === wanted || String(loaderOf(first) || "").toLowerCase().endsWith("/subline/mod/patcher.js");
                    if (!isOriginal(first) && !ours) continue;
                    const lock = join(dir, ".subline-patching");
                    try {
                        lockFd = openSync(lock, "wx");
                    } catch (lockErr) {
                        if (!lockErr || lockErr.code !== "EEXIST") throw lockErr;
                        if (Date.now() - statSync(lock).mtimeMs <= 120000) {
                            attempts.push({ target: dir, ok: false, code: "LOCKED", message: "another Subline writer is patching it" });
                            continue;
                        }
                        unlinkSync(lock);
                        lockFd = openSync(lock, "wx");
                    }
                    const text = readSmall(indexPath);
                    if (text === null) continue;
                    const original = isOriginal(text);
                    if (!original && !(text === wanted || String(loaderOf(text) || "").toLowerCase().endsWith("/subline/mod/patcher.js"))) continue;
                    if (original && !existsSync(join(dir, "_index.js"))) writeFileSync(join(dir, "_index.js"), text, "utf8");
                    if (text !== wanted) writeVia(indexPath, wanted);
                    try {
                        const marker = JSON.parse(JSON.stringify(template));
                        marker.loaderPath = loaderPath;
                        if (typeof discordVersion === "string") marker.discordVersion = discordVersion;
                        marker.backupPath = join(dir, "_index.js");
                        marker.patchedAt = new Date().toISOString();
                        writeFileSync(join(dir, "subline-patch.json"), JSON.stringify(marker, null, 4) + "\n", "utf8");
                    } catch (markerErr) {
                        console.error("[Subline] Could not write the patch marker for Discord's desktop core", markerErr);
                    }
                    done.push(dir);
                    attempts.push({ target: dir, ok: true });
                    console.info("[Subline] Gave Discord's desktop core Subline:", dir);
                } catch (coreErr) {
                    attempts.push({ target: dir, ok: false, code: (coreErr && coreErr.code) || "UNKNOWN", message: String((coreErr && coreErr.message) || coreErr).slice(0, 200) });
                    console.error("[Subline] Could not give Discord's desktop core Subline", dir, coreErr);
                } finally {
                    if (lockFd !== null) {
                        try { closeSync(lockFd); } catch { }
                        try { unlinkSync(join(dir, ".subline-patching")); } catch { }
                    }
                }
            }
        }
    } catch (err) {
        attempts.push({ target: null, ok: false, code: (err && err.code) || "UNKNOWN", message: String((err && err.message) || err).slice(0, 200) });
        console.error("[Subline] Could not look for Discord's desktop core", err);
    }
    if (attempts.length > 0) {
        try {
            const sublineDir = join(home, "Library", "Application Support", "Subline");
            if (existsSync(sublineDir)) {
                writeFileSync(join(sublineDir, "mac-host-patch.json"), JSON.stringify({ at: new Date().toISOString(), why: why || null, pid: process.pid, running: resources, attempts }, null, 4) + "\n", "utf8");
            }
        } catch { }
    }
    return done;
}

export const MAC_CORE_FUNCTION = sublinePatchMacCores.toString() + "\n";

/** When the macOS block runs: at Discord's "host-updated", as Discord quits, and 30 s after start. */
export const MAC_HOST_HOOK_BLOCK = [
    "",
    "// Subline: Discord's desktop_core on macOS, never inside Discord.app (see sublinePatchMacCores).",
    MAC_CORE_FUNCTION,
    "if (process.platform === \"darwin\" && !process.env.DISABLE_UPDATER_AUTO_PATCHING) {",
    "    const sublineMacCores = (why: string) => {",
    "        try {",
    "            sublinePatchMacCores(process.resourcesPath, process.env.HOME, why);",
    "        } catch (sublineErr) {",
    "            console.error(\"[Subline] The macOS desktop core patch failed\", sublineErr);",
    "        }",
    "    };",
    "    EventEmitter.prototype.emit = new Proxy(EventEmitter.prototype.emit, {",
    "        apply(target, thisArg, argArray) {",
    "            if (argArray[0] === \"host-updated\") sublineMacCores(\"host-updated\");",
    "            return Reflect.apply(target, thisArg, argArray);",
    "        },",
    "    });",
    "    app.on(\"before-quit\", () => sublineMacCores(\"before-quit\"));",
    "    app.whenReady().then(() => {",
    "        const sublineStartTimer = setTimeout(() => sublineMacCores(\"start\"), 30 * 1000);",
    "        if (sublineStartTimer && typeof sublineStartTimer.unref === \"function\") sublineStartTimer.unref();",
    "    }).catch(() => { });",
    "}",
    "",
    ""
].join("\n");

/** persistAfterDiscordUpdates.ts with the marker carried across a host update, the quit hook, and the macOS host patch. */
export function carryMarkerOnHostUpdate(source) {
    let out = rewriteExactlyOnce(source, PERSIST_IMPORT, PERSIST_IMPORT_WITH_RW, {
        file: PERSIST_FILE,
        what: "original-fs import line"
    });
    out = rewriteExactlyOnce(out, PERSIST_ANCHOR, PERSIST_ANCHOR + MARKER_CARRY_BLOCK, {
        file: PERSIST_FILE,
        what: "host-update rename and copy block"
    });
    out = rewriteExactlyOnce(out, EVENTS_IMPORT, EVENTS_IMPORT + SPAWN_IMPORT, {
        file: PERSIST_FILE,
        what: "events import line"
    });
    out = rewriteExactlyOnce(out, BEFORE_QUIT_ANCHOR, BEFORE_QUIT_ANCHOR + QUIT_HOOK_BLOCK, {
        file: PERSIST_FILE,
        what: "before-quit line"
    });
    out = rewriteExactlyOnce(out, PLATFORM_BLOCK_ANCHOR, MAC_HOST_HOOK_BLOCK.replace(/^\n/, "") + PLATFORM_BLOCK_ANCHOR, {
        file: PERSIST_FILE,
        what: "win32/linux platform block"
    });
    return out;
}

/**
 * Vencord's patcher.ts loads persistAfterDiscordUpdates on win32 and linux
 * only, so on macOS the host hook above (MAC_HOST_HOOK_BLOCK) never ran:
 * real macOS runner, run 47250629060 (2026-12-04), no attempt recorded and
 * Discord 0.0.425 started without Subline. The rewrite loads the file on
 * darwin too. Its win32/linux block keeps its own platform check, so on
 * macOS only the darwin block runs.
 */
export const THEMES_FILE = "src/api/Themes.ts";

/** Where Vencord starts the reader's themes and QuickCSS: on page load, and when Discord's theme store loads. */
export const THEMES_START_ANCHOR = "document.addEventListener(\"DOMContentLoaded\", () => {\n    if (IS_USERSCRIPT) return;\n";
export const THEMES_STORE_ANCHOR = "export function initQuickCssThemeStore(themeStore: ThemeStore) {\n    if (IS_USERSCRIPT) return;\n";
const NO_USER_STYLES = "    // Subline: no Vencord themes, theme links or QuickCSS. Subline has no switch\n"
    + "    // for them (brandSettings removed the Themes pane), so a look left over from\n"
    + "    // Vencord would change Discord with no way back (owner, 2026-12-09).\n"
    + "    return;\n";

/**
 * Subline loads no Vencord themes or QuickCSS (0.2.15). The files on disk are
 * left as they are. Anchored: a pin that moved the code fails the build.
 */
export function noUserStyles(source) {
    let out = rewriteExactlyOnce(source, THEMES_START_ANCHOR, THEMES_START_ANCHOR + NO_USER_STYLES, { file: THEMES_FILE, what: "themes start on DOMContentLoaded" });
    out = rewriteExactlyOnce(out, THEMES_STORE_ANCHOR, THEMES_STORE_ANCHOR + NO_USER_STYLES, { file: THEMES_FILE, what: "themes start with the theme store" });
    return out;
}

export const PATCHER_FILE = "src/main/patcher.ts";
export const PATCHER_PERSIST_ANCHOR = [
    "    if (process.platform === \"win32\" || process.platform === \"linux\") {",
    "        require(\"./persistAfterDiscordUpdates\");",
    "    }",
    ""
].join("\n");
export const PATCHER_PERSIST_WITH_MAC = [
    "    if (process.platform === \"win32\" || process.platform === \"linux\" || process.platform === \"darwin\") {",
    "        require(\"./persistAfterDiscordUpdates\");",
    "    }",
    ""
].join("\n");

/** patcher.ts with persistAfterDiscordUpdates loaded on macOS too (anchored). */
export function loadPersistOnMac(source) {
    return rewriteExactlyOnce(source, PATCHER_PERSIST_ANCHOR, PATCHER_PERSIST_WITH_MAC, {
        file: PATCHER_FILE,
        what: "the platform check that loads persistAfterDiscordUpdates"
    });
}

export const WEB_STUB_FILE = "browser/VencordNativeStub.ts";

/** Upstream's web settings read: the browser add-on's settings.json. */
export const WEB_SETTINGS_GET_ANCHOR = [
    "        get: () => {",
    "            try {",
    "                return JSON.parse(localStorage.getItem(\"VencordSettings\") || \"{}\");",
    "            } catch (e) {",
    "                console.error(\"Failed to parse settings from localStorage: \", e);",
    "                return {};",
    "            }",
    "        },",
    ""
].join("\n");

const WEB_SETTINGS_GET_SEEDED = [
    "        get: () => {",
    "            let sublineStored = {};",
    "            try {",
    "                sublineStored = JSON.parse(localStorage.getItem(\"VencordSettings\") || \"{}\");",
    "            } catch (e) {",
    "                console.error(\"Failed to parse settings from localStorage: \", e);",
    "            }",
    "            sublineSettingsBase = JSON.parse(JSON.stringify(sublineStored));",
    "            return sublineSeedSettings(sublineStored);",
    "        },",
    ""
].join("\n");

/** Upstream's web settings write: the whole object this tab holds, over whatever is stored. */
export const WEB_SETTINGS_SET_ANCHOR = "        set: async (s: Settings) => localStorage.setItem(\"VencordSettings\", JSON.stringify(s)),\n";

const WEB_SETTINGS_SET_MERGED = "        set: async (s: Settings) => sublineWriteSettings(s),\n";

/**
 * The browser add-on's version of what the installer writes into Vencord's
 * settings.json on the desktop: `plugins.VcTranslate.enabled = true`, merged,
 * nothing else touched (language.ts setTargetLanguage). The add-on has no
 * installer, so the web settings store seeds it on every read instead. The
 * reading language and the install id need no seed: the plugin defaults the
 * first from Discord's locale and makes the second itself (taste.ts).
 *
 * Plain JavaScript (no type syntax), so a test can execute it as is. Never
 * throws: a stored value that is not an object becomes a fresh one, which is
 * what upstream does with settings it cannot parse.
 */
export const WEB_SEED_BLOCK = [
    "",
    "// Subline: the plugin is on by default, as the desktop installer seeds it.",
    "function sublineSeedSettings(stored) {",
    "    const isObject = v => v !== null && typeof v === \"object\" && !Array.isArray(v);",
    "    const root = isObject(stored) ? stored : {};",
    "    if (!isObject(root.plugins)) root.plugins = {};",
    "    if (!isObject(root.plugins.VcTranslate)) root.plugins.VcTranslate = {};",
    "    root.plugins.VcTranslate.enabled = true;",
    "    return root;",
    "}",
    "",
    "// Subline: two Discord tabs share one stored settings object, and each",
    "// writes the WHOLE object it holds on every change. A code saved in one tab",
    "// was lost when the other wrote. Each write is merged instead: what this tab",
    "// changed since it last read or wrote wins, and every other value stays as",
    "// stored (another tab may have changed it). The base is what this tab's own",
    "// copy held at its last read or write, so a value it never saw stays stale",
    "// in its copy and is never written back.",
    "var sublineSettingsBase = null;",
    "function sublineMergeSettings(base, mine, theirs) {",
    "    const isObject = v => v !== null && typeof v === \"object\" && !Array.isArray(v);",
    "    if (!isObject(base) || !isObject(mine) || !isObject(theirs)) return mine;",
    "    const out = {};",
    "    for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine), ...Object.keys(base)])) {",
    "        const b = base[k], m = mine[k], t = theirs[k];",
    "        let v;",
    "        if (isObject(m) && isObject(t)) v = sublineMergeSettings(isObject(b) ? b : {}, m, t);",
    "        // New here and already stored by another tab: a default this tab filled in, not a choice.",
    "        else if (b === undefined && t !== undefined) v = t;",
    "        else if (JSON.stringify(m) !== JSON.stringify(b)) v = m;",
    "        else v = t;",
    "        if (v !== undefined) out[k] = v;",
    "    }",
    "    return out;",
    "}",
    "function sublineWriteSettings(mine) {",
    "    let merged = mine;",
    "    try {",
    "        const theirs = JSON.parse(localStorage.getItem(\"VencordSettings\") || \"{}\");",
    "        if (sublineSettingsBase !== null) merged = sublineMergeSettings(sublineSettingsBase, JSON.parse(JSON.stringify(mine)), theirs);",
    "    } catch (e) {",
    "        console.error(\"[Subline] Could not merge settings with another tab's, writing this tab's: \", e);",
    "    }",
    "    localStorage.setItem(\"VencordSettings\", JSON.stringify(merged));",
    "    sublineSettingsBase = JSON.parse(JSON.stringify(mine));",
    "}",
    ""
].join("\n");

/**
 * VencordNativeStub.ts with the plugin enabled by default, and settings
 * writes merged with other tabs' (browser add-on only).
 */
export function seedWebSettings(source) {
    let out = rewriteExactlyOnce(source, WEB_SETTINGS_GET_ANCHOR, WEB_SETTINGS_GET_SEEDED, {
        file: WEB_STUB_FILE,
        what: "settings.get block"
    });
    out = rewriteExactlyOnce(out, WEB_SETTINGS_SET_ANCHOR, WEB_SETTINGS_SET_MERGED, {
        file: WEB_STUB_FILE,
        what: "settings.set line"
    });
    return out + WEB_SEED_BLOCK;
}

/*
 * TWO VENCORDS IN ONE TAB. The add-on runs a whole Vencord in every Discord
 * frame, at document_start, in the page's world, exactly as Vencord's own
 * browser add-on (Vencord Web) and its userscript do. Each Vencord hooks
 * Discord's webpack by replacing one setter, so with two only the LAST one to
 * load works; the other silently does nothing, and the two overwrite each
 * other's stored settings. Load order between add-ons is not fixed.
 *
 * So the built bundle (dist/Vencord.js) checks first: another Vencord already
 * here, and Subline's does not start at all (Discord and the other Vencord
 * run as they would alone). Another one that starts after Subline's is seen
 * once the page has loaded. Either way the reader is told, on the page and
 * in the console, which is what was missing: nothing said why Subline did
 * nothing.
 *
 * SUBLINE'S OWN EARLIER COPY. Firefox runs an enabled or updated add-on's
 * content scripts again in tabs that are already open (Chromium does not), and
 * page-world JavaScript cannot be unloaded, so the new bundle finds the old
 * Subline's Vencord in the page. Each Subline bundle marks its own Vencord
 * (`window.__sublineVencord`), so that case says "updated, reload" instead of
 * blaming a Vencord the reader does not have.
 */

/** The start of Vencord's web bundle (esbuild, IIFE, globalName Vencord). */
export const WEB_BUNDLE_HEAD = "\"use strict\";var Vencord=";
/** The end of its one statement, before the source URL comment. */
export const WEB_BUNDLE_TAIL = "})();\n//# sourceURL=file:///VencordWeb";

export const SECOND_VENCORD_COPY = "Subline is off in this tab because another Vencord is running here (Vencord Web or its userscript). Turn one of them off, then reload Discord.";

/** The add-on was updated under an open tab: the app's own ADDON_RELOAD_COPY.notice (upgradeCopy.ts). */
export const SUBLINE_UPDATED_COPY = "Subline was updated. Reload this tab to keep translating.";

const SECOND_VENCORD_NOTICE = [
    "function sublineSecondVencord(m){",
    `m=m||${JSON.stringify(SECOND_VENCORD_COPY)};`,
    "console.error(\"[Subline] \"+m);",
    "var show=function(){try{",
    "var d=document.createElement(\"div\");d.setAttribute(\"role\",\"alert\");d.textContent=m;",
    "d.style.cssText=\"position:fixed;z-index:2147483647;left:16px;right:16px;bottom:16px;padding:12px 16px;border-radius:8px;background:#1e1f22;color:#f2f3f5;font:14px/1.4 sans-serif;cursor:pointer\";",
    "d.addEventListener(\"click\",function(){d.remove()});document.body.appendChild(d)",
    "}catch(e){console.error(\"[Subline] Could not show the notice\",e)}};",
    "if(document.body)show();else document.addEventListener(\"DOMContentLoaded\",show,{once:!0})}"
].join("");

/** Vencord's built web bundle, with the second-Vencord check around it (see above). */
export function guardSecondVencord(bundle) {
    let out = rewriteExactlyOnce(bundle, WEB_BUNDLE_HEAD,
        `"use strict";${SECOND_VENCORD_NOTICE}if(window.Vencord!==void 0)sublineSecondVencord(window.Vencord===window.__sublineVencord?${JSON.stringify(SUBLINE_UPDATED_COPY)}:void 0);else{var Vencord=`, {
            file: "dist/Vencord.js",
            what: "bundle start"
        });
    out = rewriteExactlyOnce(out, WEB_BUNDLE_TAIL,
        "})();(function(){var own=Vencord;window.__sublineVencord=own;document.addEventListener(\"DOMContentLoaded\",function(){if(window.Vencord!==own)sublineSecondVencord()},{once:!0})})();}\n//# sourceURL=file:///VencordWeb", {
            file: "dist/Vencord.js",
            what: "bundle end"
        });
    return out;
}

/** Upstream's dismissNotice and popNotice (src/api/Notices.tsx, Vencord main 4611397 to a846785). */
export const NOTICES_POP_ANCHOR = [
    "export function dismissNotice(notice?: Pick<Notice, \"id\" | \"type\">) {",
    "    return FluxDispatcher.dispatch({ type: \"NOTICE_DISMISS\", ...notice });",
    "}",
    "",
    "export async function popNotice() {",
    "    const notice = currentNotice;",
    "    if (notice) {",
    "        currentNotice = undefined;",
    "        await dismissNotice(notice);",
    "    }",
    "",
    "    nextNotice();",
    "}",
    ""
].join("\n");

/**
 * The same two functions, fixed. Two upstream bugs (Vencord main 4611397,
 * "fix & improve Notices", no tag yet), read against Discord's NoticeStore
 * on Stable/PTB 677695 and Canary 678791:
 *  1. `{ type: "NOTICE_DISMISS", ...notice }`: the notice's own `type`
 *     ("VencordNotice") replaces the action's, so Discord's NoticeStore never
 *     sees a dismiss. The notice's X and every popNotice() leave the LAST
 *     notice on screen until some other Discord action recomputes the
 *     notices (a window focus, a voice state change).
 *  2. popNotice() clears currentNotice and, after the await, shows the next
 *     notice ITSELF. A notice shown meanwhile (Subline replaces its own
 *     notice: pop, then show) is then overwritten: on screen, but no longer
 *     Vencord's currentNotice, so its X does nothing and the next notice
 *     replaces it.
 * Fixed: the action keeps type NOTICE_DISMISS, and popNotice leaves the next
 * notice to NoticesAPI's NOTICE_DISMISS patch (it shows the next when Discord's
 * store held a Vencord notice). Only when the store did not hold it (a Discord
 * notice was showing in its place) does popNotice show the next one itself.
 * installer/tests/noticesFix.test.ts runs both versions against Discord's
 * real NoticeStore handlers.
 */
export const NOTICES_POP_FIXED = [
    "export function dismissNotice(notice?: Pick<Notice, \"id\" | \"type\">) {",
    "    // Subline: the action's type LAST. Spread after it, a notice's own type",
    "    // (\"VencordNotice\") replaced NOTICE_DISMISS and Discord never took it down.",
    "    return FluxDispatcher.dispatch({ ...notice, type: \"NOTICE_DISMISS\" });",
    "}",
    "",
    "export async function popNotice() {",
    "    const notice = currentNotice;",
    "    if (notice) {",
    "        // Subline: Discord's NoticeStore takes the notice down and NoticesAPI's",
    "        // NOTICE_DISMISS patch shows the next one. Only when the store did not",
    "        // hold it (a Discord notice showed in its place) is the next shown here.",
    "        // Never after a notice shown meanwhile: that one stays current.",
    "        try {",
    "            await dismissNotice(notice);",
    "        } finally {",
    "            if (currentNotice === notice) nextNotice();",
    "        }",
    "        return;",
    "    }",
    "",
    "    nextNotice();",
    "}",
    ""
].join("\n");

/**
 * Vencord's own code, fixed where Discord's newer code (or an upstream bug)
 * breaks Subline before upstream fixes it. Each entry: { file, what, from, to },
 * applied exactly once (the build fails if its anchor is gone). Drop an entry
 * once the pinned Vencord has the fix. Vencord 1.15.16 fixed NoticesAPI and
 * Settings for Discord's 2026-11-03 change itself.
 */
/**
 * Discord build 689480 (2026-12-08) has '"sticker")' in two modules: the
 * message box's buttons AND the expression picker, whose section headers also
 * match the patch. Vencord hooked the picker, so no plugin button (✦) reached
 * the message box, with no warning. Upstream f63ad3e (Vencord 1.15.22) finds
 * '"appLauncher")', which only the message box's buttons have.
 */
export const CHAT_BUTTONS_FIND_ANCHOR = `            find: '"sticker")',\n`;
export const CHAT_BUTTONS_FIND_FIXED = `            find: '"appLauncher")',\n`;

export const BADGES_DIRECTORY_FIND_ANCHOR = `            find: "badge_directory_closed",\n`;
export const BADGES_DIRECTORY_FIND_FIXED = `            // Canary 698453 moved badge_directory_closed to another module; showBadgeIndicators is in the right one on every channel.\n            find: "showBadgeIndicators",\n`;
export const BADGES_DIRECTORY_MATCH_ANCHOR = "                match: /(\\i\\.\\i\\.getBadges\\((\\i)\\))(?=:\\[\\],\\[\\2\\]\\))/,\n";
export const BADGES_DIRECTORY_MATCH_FIXED = "                // Canary 698453: the find's module also holds an earlier getBadges memo; patch only the one followed by another const.\n                match: /(\\i\\.\\i\\.getBadges\\((\\i)\\))(?=:\\[\\],\\[\\2\\]\\),\\i=)/,\n";

/**
 * Discord build 692354 (Stable, PTB and Canary, 2026-12-11) shipped badge
 * discovery to everyone: the profile's badge row no longer has the old
 * "forceOpen ... ariaHidden" path, so BadgeAPI's replacement for it had no
 * effect (the patch check FAILED; the "discovery ON" replacement still hooks
 * the row). Upstream Vencord main removed that replacement; so does this.
 */
export const BADGES_OFF_PATH_ANCHOR = [
    "                },",
    "                // Path with 2026-04-badge-discovery OFF",
    "                {",
    "                    match: /(?<=forceOpen:.{0,40}?ariaHidden:!0,)children:(?=.{0,50}?(\\i)\\.id)/,",
    "                    replace: \"children:$1.component?$self.renderBadgeComponent({...$1}):\"",
    "                },",
    "                // Path with 2026-04-badge-discovery ON",
    "                {",
    "                    match: /(?<=fallbackIconSrc:.{0,50}?)children:(?=.{0,50}?(\\i)\\.id)/,",
    ""
].join("\n");
/** The same place with the OFF replacement gone: the line before and the line after it, as upstream Vencord 1.15.22 has them. */
export const BADGES_OFF_PATH_REMOVED = [
    "                },",
    "                {",
    "                    match: /(?<=fallbackIconSrc:.{0,50}?)children:(?=.{0,50}?(\\i)\\.id)/,",
    ""
].join("\n");

export const UPSTREAM_PATCH_FIXES = [
    {
        file: "src/api/Notices.tsx",
        what: "Notices dismissNotice and popNotice",
        from: NOTICES_POP_ANCHOR,
        to: NOTICES_POP_FIXED
    },
    {
        file: "src/plugins/_api/chatButtons.ts",
        what: "ChatInputButtonAPI find (upstream f63ad3e)",
        from: CHAT_BUTTONS_FIND_ANCHOR,
        to: CHAT_BUTTONS_FIND_FIXED
    },
    {
        file: "src/plugins/_api/badges/index.tsx",
        what: "BadgeAPI's badge-discovery OFF replacement (removed upstream; gone from Discord 692354)",
        from: BADGES_OFF_PATH_ANCHOR,
        to: BADGES_OFF_PATH_REMOVED
    },
    {
        file: "src/plugins/_api/badges/index.tsx",
        what: "BadgeAPI find badge_directory_closed (Canary 698453)",
        from: BADGES_DIRECTORY_FIND_ANCHOR,
        to: BADGES_DIRECTORY_FIND_FIXED
    },
    {
        file: "src/plugins/_api/badges/index.tsx",
        what: "BadgeAPI getBadges match (Canary 698453)",
        from: BADGES_DIRECTORY_MATCH_ANCHOR,
        to: BADGES_DIRECTORY_MATCH_FIXED
    }
];

/**
 * Does `source` already hold `fix` (a newer Vencord pin made the same change)?
 * Only when the anchor is gone AND the fixed text is there. A fix whose `to`
 * is empty can never prove that, so a removal keeps a line of context on each
 * side in both `from` and `to` (BADGES_OFF_PATH_*).
 */
export function upstreamHasFix(source, fix) {
    return fix.to !== "" && !source.includes(fix.from) && source.includes(fix.to);
}

/**
 * One file's source with its UPSTREAM_PATCH_FIXES applied (anchored, see
 * above). A fix the source already has (a newer Vencord pin made the same
 * change, upstreamHasFix) is skipped and reported through `onSkip`, so the
 * build log says so and the entry can be dropped. Any other source without
 * exactly one anchor still stops the build with the cause.
 */
export function fixUpstreamPatches(file, source, onSkip = () => { }) {
    let out = source;
    for (const fix of UPSTREAM_PATCH_FIXES) if (fix.file === file) out = applyUpstreamFix(fix, out, onSkip);
    return out;
}

/** One UPSTREAM_PATCH_FIXES entry on its file's source (what fixUpstreamPatches does per entry). */
export function applyUpstreamFix(fix, source, onSkip = () => { }) {
    if (upstreamHasFix(source, fix)) { onSkip(fix); return source; }
    return rewriteExactlyOnce(source, fix.from, fix.to, { file: fix.file, what: fix.what });
}

/** Upstream's start of patcher.ts: find Discord's archive beside our stub and point Electron at it. */
export const PATCHER_ASAR_ANCHOR = [
    "// Our injector file at app/index.js",
    "const injectorPath = require.main!.filename;",
    "",
    "// Original Discord app.asar name",
    "const asarName = require.main!.path.endsWith(\"app.asar\") ? \"_app.asar\" : \"app.asar\";",
    "",
    "// Original Discord app.asar",
    "const asarPath = join(dirname(injectorPath), \"..\", asarName);",
    "",
    "const discordPkg = require(join(asarPath, \"package.json\"));",
    "require.main!.filename = join(asarPath, discordPkg.main);",
    "",
    "// @ts-expect-error Untyped method? Dies from cringe",
    "app.setAppPath(asarPath);",
    ""
].join("\n");

const PATCHER_ASAR_CORE_AWARE = [
    "// Subline (0.2.15): on macOS Subline is loaded by Discord's own desktop_core",
    "// index.js (installer/src/patcher/core.ts), after Discord's bootstrap has",
    "// started from Discord's own app.asar: there is no other archive to find or",
    "// load. __sublineLoaded tells that loader Subline is already running (an",
    "// older Subline's app.asar stub loaded it first).",
    "const sublineCoreEntry = (globalThis as any).__sublineEntry === \"desktop_core\";",
    "(globalThis as any).__sublineLoaded = true;",
    "if (!sublineCoreEntry) {",
    "    // Our injector file at app/index.js",
    "    const injectorPath = require.main!.filename;",
    "",
    "    // Original Discord app.asar name",
    "    const asarName = require.main!.path.endsWith(\"app.asar\") ? \"_app.asar\" : \"app.asar\";",
    "",
    "    // Original Discord app.asar",
    "    const asarPath = join(dirname(injectorPath), \"..\", asarName);",
    "",
    "    const discordPkg = require(join(asarPath, \"package.json\"));",
    "    require.main!.filename = join(asarPath, discordPkg.main);",
    "",
    "    // @ts-expect-error Untyped method? Dies from cringe",
    "    app.setAppPath(asarPath);",
    "}",
    ""
].join("\n");

/** Upstream's last lines: boot Discord's archive. */
export const PATCHER_BOOT_ANCHOR = "console.log(\"[Vencord] Loading original Discord app.asar\");\nrequire(require.main!.filename);\n";
const PATCHER_BOOT_CORE_AWARE = "if (!sublineCoreEntry) {\n    console.log(\"[Vencord] Loading original Discord app.asar\");\n    require(require.main!.filename);\n} else {\n    console.log(\"[Subline] Loaded from Discord's desktop_core; Discord's core starts next\");\n}\n";

/**
 * patcher.ts that also runs from Discord's desktop_core index.js (macOS,
 * 0.2.15): with globalThis.__sublineEntry === "desktop_core" it patches
 * BrowserWindow and the rest exactly as before, but neither looks for nor
 * loads another app.asar. Elsewhere (Windows, an older app.asar stub) it is
 * upstream's code unchanged. Anchored.
 */
export function coreEntryMode(source) {
    let out = rewriteExactlyOnce(source, PATCHER_ASAR_ANCHOR, PATCHER_ASAR_CORE_AWARE, { file: PATCHER_FILE, what: "the app.asar lookup at the top of patcher.ts" });
    out = rewriteExactlyOnce(out, PATCHER_BOOT_ANCHOR, PATCHER_BOOT_CORE_AWARE, { file: PATCHER_FILE, what: "the original app.asar boot at the end of patcher.ts" });
    return out;
}
