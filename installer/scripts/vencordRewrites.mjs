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
const PERSIST_IMPORT_WITH_RW = `import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "original-fs";`;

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

/**
 * WINDOWS (0.2.19): give the newest app-<v> folder Subline before its first
 * start, from inside the Discord that runs Subline now.
 *
 * Discord's Windows updater installs a new host into <root>\app-<new> beside
 * the running app-<old>, emits "host-updated", and switches when Discord
 * quits: its updater calls app.quit() and spawns app-<new>\Discord.exe on
 * will-quit. A cold start that finds the update does the same from the
 * splash. Upstream Vencord's patchLatest tried ONCE at host-updated and
 * before-quit (rename app.asar away, then copy the stub: a failed copy left no
 * app.asar at all), logged a failure only to the console and never retried.
 * Field, 2026-12-21: Discord 1.0.9275 ran 6 h without Subline. Upstream's is
 * now off on Windows (WIN_UPSTREAM_OFF) and this runs instead, at
 * host-updated, before-quit, will-quit, 30 s after start, every 5 minutes, and
 * on a backoff while a folder is still pending.
 *
 * THE FOLDER IS STARTABLE AT EVERY INSTANT. app.asar is never moved away:
 * _app.asar is made as a second name for it (an exclusive hard link; a copy
 * where links fail), the stub is written to a temp file in the same folder
 * and renamed over app.asar in one step. Any failure before that rename
 * leaves app.asar Discord's own; after it, app.asar is the fail-open stub
 * (installer/src/patcher/stub.ts) over Discord's original at _app.asar. A
 * backup once made is never removed (review 2026-12-21): it is an exact copy
 * of the original beside it, harmless to every reader, and a writer without
 * the lock may already count on it. Discord's original bytes are also kept in
 * memory for 10 minutes after a write; if a writer without the lock damages
 * the backup around the rename, MEND puts it back (checked right after the
 * write and 2 s, 15 s and 60 s later).
 *
 * THE SAME LAYOUT AS THE HELPER (patcher/patch.ts): the current stub form
 * (byte-identical to buildStubAsar; a test runs both), loading the loader the
 * running stub loads, Discord's original at _app.asar, and subline-patch.json
 * (the running folder's marker with this folder's discordVersion, backupPath
 * and patchedAt). inspectInstall reads the result as "patched-by-us".
 *
 * ONLY into plain Discord: the newest app-<v> NEWER than the running one,
 * whose app.asar is a whole Discord archive (its header parses and the file
 * is as long as the header says), with Discord.exe beside it, and only after
 * the folder stopped changing (helper/settle.ts's idea: the same observation
 * twice, CONFIRM_MS apart, and quiet for QUIET_MS by the wall clock or by
 * this process's own monotonic observations; "host-updated" is the updater
 * saying it is done). Another mod's stub, a damaged archive or a partly
 * extracted folder is never written.
 *
 * ONE WRITER. The lock is the helper's (.subline-patching in resources,
 * O_EXCL, stale after 120 s or when its time is 120 s in the future after a
 * clock change), holding a nonce that is checked again before each step. The
 * helper of 0.2.15 and older writes a waiting Windows folder WITHOUT the lock;
 * its patchInstall is synchronous from its look at the folder to its rename,
 * stages its stub as .subline-app.asar.tmp first, and runs only after the
 * folder was quiet for 8 s twice 5 s apart. So the lock is taken (which
 * touches the folder) GUARD_MS before the first write: a helper that looked
 * before that has finished or shows its temp file by then, one that looks
 * after it sees the folder change and waits. A fresh helper temp file stops
 * this run, before the backup, after it and right before the rename.
 *
 * Retried on EBUSY/EPERM/EACCES (an antivirus scanning the new files) with
 * backoff inside budgetMs. Every attempt, with its errno, goes to
 * %LOCALAPPDATA%\Subline\win-host-patch.json (the last RECORD_MAX attempts).
 *
 * Plain JavaScript, injected with Function.prototype.toString; `io` carries
 * every file operation and the clocks, so a test can fake each failure.
 * Returns { outcome, target, retryInMs, attempts }.
 */
function sublinePatchWinHost(io, opts) {
    const STUB_MAX = 64 * 1024;
    const LOCK = ".subline-patching";
    const STALE_MS = 120000;
    const HELPER_TEMP = ".subline-app.asar.tmp";
    const STUB_TEMP = ".subline-mod-app.asar.tmp";
    const BACKUP_TEMP = ".subline-mod-backup.asar.tmp";
    const MARKER_TEMP = ".subline-mod-marker.json.tmp";
    const QUIET_MS = typeof opts.quietMs === "number" ? opts.quietMs : 8000;
    const CONFIRM_MS = typeof opts.confirmMs === "number" ? opts.confirmMs : 1000;
    const GUARD_MS = typeof opts.guardMs === "number" ? opts.guardMs : 3000;
    const RECORD_MAX = 40;
    const KEEP_MS = 10 * 60 * 1000;
    const KEEP_MAX_BYTES = 256 * 1024 * 1024;
    const DELAYS = [100, 200, 400, 800, 1600, 3200];
    const state = opts.state || {};
    if (!state.seen) state.seen = {};
    if (!state.locks) state.locks = {};
    if (!state.keep) state.keep = {};
    for (const k of Object.keys(state.keep)) if (!state.keep[k] || io.monoNow() > state.keep[k].until) delete state.keep[k];
    const why = opts.why || null;
    const start = io.monoNow();
    const deadline = start + Math.max(0, typeof opts.budgetMs === "number" ? opts.budgetMs : 3000);
    const mayWait = Math.max(0, typeof opts.mayWaitMs === "number" ? opts.mayWaitMs : 0);
    const res = { outcome: "none", target: null, retryInMs: null, checkAgainInMs: null, attempts: [] };
    const join = io.join, dirname = io.dirname, basename = io.basename;
    const codeOf = e => (e && typeof e.code === "string" ? e.code : "UNKNOWN");
    const note = (step, ok, e, extra) => {
        const a = { at: new Date(io.now()).toISOString(), why, target: res.target, step, ok };
        if (e) {
            a.code = codeOf(e);
            a.message = String((e && e.message) || e).slice(0, 200);
        }
        if (extra) for (const k of Object.keys(extra)) a[k] = extra[k];
        res.attempts.push(a);
    };
    const fail = (code, message) => Object.assign(new Error(message), { code });
    const transient = e => ["EBUSY", "EPERM", "EACCES"].indexOf(codeOf(e)) >= 0;
    const retrying = (step, fn) => {
        for (let i = 0; ; i++) {
            try {
                return fn();
            } catch (e) {
                const delay = DELAYS[Math.min(i, DELAYS.length - 1)];
                if (!transient(e) || io.monoNow() + delay > deadline) throw e;
                note(step, false, e, { retryInMs: delay });
                io.sleepSync(delay);
            }
        }
    };
    const verOf = name => name.slice(4).split(".").map(Number);
    const newer = (a, b) => {
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
        }
        return false;
    };
    const statOr = path => {
        try {
            return io.statSync(path);
        } catch {
            return null;
        }
    };
    const readAt = (fd, len, pos) => {
        const buf = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
            const n = io.readSync(fd, buf, got, len - got, pos + got);
            if (!n) break;
            got += n;
        }
        return got === len ? buf : null;
    };
    // stub.ts parseRequirePath: the fail-open stub's `const L=<json>;`, or a bare require of an absolute path.
    const loaderOf = text => {
        if (typeof text !== "string") return null;
        let path = null;
        const failOpen = /^const L=("(?:[^"\\]|\\.)*");/.exec(text);
        if (failOpen) {
            try {
                path = JSON.parse(failOpen[1]);
            } catch {
                return null;
            }
        } else {
            const bare = /^\s*require\(\s*(["'])((?:\\.|(?!\1).)*)\1\s*\)\s*;?\s*$/.exec(text);
            if (!bare) return null;
            try {
                path = bare[1] === "\"" ? JSON.parse("\"" + bare[2] + "\"") : bare[2].replace(/\\(['\\])/g, "$1");
            } catch {
                return null;
            }
        }
        return typeof path === "string" && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")) ? path : null;
    };
    const sameLoader = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
    const isSublineLoader = p => typeof p === "string" && p.replace(/\\/g, "/").toLowerCase().endsWith("/subline/mod/patcher.js");
    // What an app.asar is: null (none), { bad } (not readable as a whole archive), or its size, completeness, package.json and entry's loader.
    // at(len, pos) reads exactly len bytes at pos, or null: from a file (asarInfo) or from bytes in memory (bytesInfo).
    const infoFrom = (size, at) => {
        const pre = at(16, 0);
        if (!pre) return { size, bad: "too short to be an archive" };
        const pad = n => (n % 4 === 0 ? n : n + 4 - (n % 4));
        const headerPickle = pre.readUInt32LE(4), payload = pre.readUInt32LE(8), jsonLength = pre.readUInt32LE(12);
        if (pre.readUInt32LE(0) !== 4 || jsonLength === 0 || jsonLength > 16 * 1024 * 1024 || headerPickle !== 4 + payload || payload !== 4 + pad(jsonLength)) {
            return { size, bad: "no archive header" };
        }
        const json = at(jsonLength, 16);
        if (!json) return { size, bad: "its header is cut short" };
        const header = JSON.parse(json.toString("utf8"));
        if (!header || typeof header.files !== "object" || header.files === null) return { size, bad: "no file table" };
        const dataOffset = 8 + headerPickle;
        let end = 0;
        const walk = node => {
            for (const name of Object.keys(node)) {
                const e = node[name];
                if (!e || typeof e !== "object") continue;
                if (e.files && typeof e.files === "object") walk(e.files);
                else if (typeof e.size === "number" && typeof e.offset === "string" && !e.unpacked) {
                    const o = Number(e.offset);
                    if (Number.isFinite(o)) end = Math.max(end, o + e.size);
                }
            }
        };
        walk(header.files);
        const complete = size >= dataOffset + end;
        const small = name => {
            const e = header.files[name];
            if (!e || typeof e.size !== "number" || typeof e.offset !== "string" || e.size > STUB_MAX || !complete) return null;
            return at(e.size, dataOffset + Number(e.offset));
        };
        const pkg = small("package.json");
        let main = null;
        if (pkg) {
            try {
                const p = JSON.parse(pkg.toString("utf8"));
                main = p && typeof p.main === "string" && p.main.trim() ? p.main.trim() : "index.js";
            } catch {
                main = null;
            }
        }
        const entry = main && main.indexOf("/") < 0 ? small(main) || small(main + ".js") : null;
        // A nested main (Windows: app_bootstrap/index.js) needs its folder, as classifyAsar requires.
        const mainOk = main !== null && (main.indexOf("/") < 0 || Object.prototype.hasOwnProperty.call(header.files, main.replace(/^(\.\/)+/, "").split("/")[0]));
        return { size, complete, hasPackage: mainOk, loader: entry ? loaderOf(entry.toString("utf8")) : null };
    };
    const asarInfo = path => {
        let fd = null;
        try {
            const size = io.statSync(path).size;
            fd = io.openSync(path, "r");
            return infoFrom(size, (len, pos) => readAt(fd, len, pos));
        } catch (e) {
            if (codeOf(e) === "ENOENT") return null;
            return { bad: "unreadable (" + codeOf(e) + ")" };
        } finally {
            if (fd !== null) {
                try { io.closeSync(fd); } catch { }
            }
        }
    };
    const bytesInfo = buf => {
        try {
            return infoFrom(buf.length, (len, pos) => (pos >= 0 && pos + len <= buf.length ? buf.subarray(pos, pos + len) : null));
        } catch (e) {
            return { bad: "unreadable (" + codeOf(e) + ")" };
        }
    };
    const kindOf = info => {
        if (info === null) return { kind: "missing" };
        if (info.bad) return { kind: "incomplete", why: info.bad };
        if (info.size <= STUB_MAX && info.loader) return { kind: "stub", loader: info.loader };
        if (info.complete && info.hasPackage) return { kind: "original" };
        return { kind: "incomplete", why: info.complete ? "it has no package.json" : "it is shorter than its header says" };
    };
    // Byte-identical to installer/src/patcher/stub.ts stubIndexSource + buildStubAsar (a test runs both).
    const stubAsar = L => {
        const index = Buffer.from(`const L=${JSON.stringify(L)};`
            + "const f=require(\"fs\");let ok=false;try{f.accessSync(L,f.constants.R_OK);ok=true}catch{}"
            + "const r=require.main,q=module.parent,"
            + "top=r===module||!r||r.filename===__filename||!(q&&typeof q.filename===\"string\");"
            + "const b=()=>{const p=require(\"path\"),a=p.join(__dirname,\"..\",\"_app.asar\"),"
            + "m=p.join(a,require(p.join(a,\"package.json\")).main);if(require.main)require.main.filename=m;"
            + "require(\"electron\").app.setAppPath(a);require(m)};"
            + "if(ok&&top){try{require(L)}catch(e){if(require.main&&require.main.filename!==__filename)throw e;"
            + "console.error(\"[Subline] loader failed\",e);b()}}else{b()}", "utf8");
        const pkg = Buffer.from("{\n\t\"name\": \"discord\",\n\t\"main\": \"index.js\"\n}", "utf8");
        const json = Buffer.from(JSON.stringify({ files: { "index.js": { size: index.length, offset: "0" }, "package.json": { size: pkg.length, offset: String(index.length) } } }), "utf8");
        const padded = json.length % 4 === 0 ? json.length : json.length + 4 - (json.length % 4);
        const head = Buffer.alloc(16 + padded);
        head.writeUInt32LE(4, 0);
        head.writeUInt32LE(8 + padded, 4);
        head.writeUInt32LE(4 + padded, 8);
        head.writeUInt32LE(json.length, 12);
        json.copy(head, 16);
        return Buffer.concat([head, index, pkg]);
    };
    const markerAt = dir => {
        try {
            const m = JSON.parse(io.readFileSync(join(dir, "subline-patch.json"), "utf8"));
            return m !== null && typeof m === "object" && m.product === "subline" && typeof m.loaderPath === "string" ? m : null;
        } catch {
            return null;
        }
    };
    // Same bytes at two paths (a hard link, or a whole copy).
    const sameContent = (a, b) => {
        const sa = statOr(a), sb = statOr(b);
        if (!sa || !sb || sa.size !== sb.size) return false;
        let fa = null, fb = null;
        try {
            fa = io.openSync(a, "r");
            fb = io.openSync(b, "r");
            const CHUNK = 1024 * 1024;
            for (let pos = 0; pos < sa.size; pos += CHUNK) {
                const len = Math.min(CHUNK, sa.size - pos);
                const x = readAt(fa, len, pos), y = readAt(fb, len, pos);
                if (!x || !y || !x.equals(y)) return false;
            }
            return true;
        } catch {
            return false;
        } finally {
            if (fa !== null) try { io.closeSync(fa); } catch { }
            if (fb !== null) try { io.closeSync(fb); } catch { }
        }
    };
    const fsyncPath = path => {
        const fd = io.openSync(path, "r+");
        try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
    };
    const discard = path => {
        try {
            if (io.existsSync(path)) retrying("discard", () => io.unlinkSync(path));
        } catch (e) {
            note("discard", false, e, { path });
        }
    };
    const record = () => {
        if (res.attempts.length === 0 || !opts.localAppData) return;
        try {
            const dir = join(opts.localAppData, "Subline");
            if (!io.existsSync(dir)) return;
            const path = join(dir, "win-host-patch.json");
            let old = [];
            try {
                const prev = JSON.parse(io.readFileSync(path, "utf8"));
                if (prev && Array.isArray(prev.attempts)) old = prev.attempts;
            } catch { }
            const body = JSON.stringify({ format: 1, at: new Date(io.now()).toISOString(), pid: opts.pid || null, running: opts.execPath || null, last: { why, target: res.target, outcome: res.outcome }, attempts: old.concat(res.attempts).slice(-RECORD_MAX) }, null, 1) + "\n";
            const temp = path + ".tmp";
            io.writeFileSync(temp, body, "utf8");
            io.renameSync(temp, path);
        } catch { }
    };

    try {
        if (!opts.execPath) return res;
        const exe = basename(opts.execPath);
        const runningDir = dirname(opts.execPath);
        const runningName = basename(runningDir);
        if (!/^app-\d+(\.\d+)*$/i.test(runningName)) return res;
        const root = dirname(runningDir);
        const runningRes = opts.resourcesPath || join(runningDir, "resources");

        // Whose Discord is this: the stub it started from loads Subline's loader.
        const running = asarInfo(join(runningRes, "app.asar"));
        const loaderPath = running && !running.bad && running.size <= STUB_MAX ? running.loader : null;
        const template = markerAt(runningRes);
        if (!loaderPath || !(isSublineLoader(loaderPath) || (template && sameLoader(template.loaderPath, loaderPath)))) {
            res.outcome = "not-ours";
            return res;
        }

        // The newest app-<v> newer than the running one: the folder Discord starts next.
        const current = verOf(runningName);
        let best = null;
        for (const name of io.readdirSync(root)) {
            if (!/^app-\d+(\.\d+)*$/i.test(name)) continue;
            const v = verOf(name);
            if (newer(v, current) && (best === null || newer(v, best.v))) best = { name, v };
        }
        if (best === null) return res;
        const dir = join(root, best.name);
        res.target = dir;
        const R = join(dir, "resources");
        const A = join(R, "app.asar"), B = join(R, "_app.asar"), M = join(R, "subline-patch.json");
        const key = dir.toLowerCase();
        const lockPath = join(R, LOCK);
        const lockMine = nonce => {
            try {
                return io.readFileSync(lockPath, "utf8") === nonce;
            } catch {
                return false;
            }
        };
        // A lock this process took on a folder it no longer writes (another folder is newest now, or the folder needs nothing): given back.
        const dropHeld = keep => {
            for (const k of Object.keys(state.locks)) {
                if (k === keep) continue;
                const h = state.locks[k];
                try {
                    if (h && io.readFileSync(h.path, "utf8") === h.nonce) discard(h.path);
                } catch { }
                delete state.locks[k];
            }
        };
        dropHeld(key);
        const later = (code, message, retryInMs) => {
            res.outcome = "pending";
            res.retryInMs = typeof retryInMs === "number" ? retryInMs : null;
            note("wait", false, fail(code, message));
            return res;
        };

        // MEND. This process wrote this folder minutes ago and kept Discord's original bytes. A writer
        // without the lock (the 0.2.15 helper) that interleaved with that write can leave app.asar a stub
        // with _app.asar overwritten or gone (its copy onto the backup, then its rollback). Put the
        // original back at once, staged and renamed; never wait for the next 5-minute look. Only in a
        // folder that still has its Discord.exe (never recreate files in a folder being removed).
        const kept = state.keep[key] && io.existsSync(join(dir, exe)) ? state.keep[key] : null;
        const AGAIN = [2000, 15000, 60000];
        const putBack = (target, step) => {
            const BT = join(R, BACKUP_TEMP);
            try {
                io.writeFileSync(BT, state.keep[key].bytes);
                fsyncPath(BT);
                if (kindOf(asarInfo(BT)).kind !== "original") throw fail("EVERIFY", "the kept original does not read back whole");
                retrying(step, () => io.renameSync(BT, target));
            } finally {
                discard(BT);
            }
            note(step, true, null, { path: target });
        };

        // Already Subline's, another mod's, or a damage this cannot mend.
        let first = kindOf(asarInfo(A));
        if (kept && first.kind === "missing") {
            try {
                putBack(A, "mend-app");
                res.outcome = "mended";
                res.checkAgainInMs = AGAIN;
                return res;
            } catch (e) {
                note("mend-app", false, e);
                return later("MEND_FAILED", "Discord's app.asar is gone and could not be put back yet", 2000);
            }
        }
        if (kept && first.kind === "stub" && sameLoader(first.loader, loaderPath) && kindOf(asarInfo(B)).kind !== "original") {
            try {
                putBack(B, "mend-backup");
                res.outcome = "mended";
                res.checkAgainInMs = AGAIN;
                return res;
            } catch (e) {
                note("mend-backup", false, e);
                return later("MEND_FAILED", "Discord's original could not be put back yet", 2000);
            }
        }
        // Subline was removed while this Discord runs (its loader is gone): nothing new is written.
        if (!io.existsSync(loaderPath)) {
            res.outcome = "no-loader";
            dropHeld(null);
            return res;
        }
        if (first.kind === "stub") {
            if (!sameLoader(first.loader, loaderPath)) {
                res.outcome = "left";
                dropHeld(null);
                if (state.lastLeft !== key) note("look", false, fail("FOREIGN", "the new Discord already loads another loader; Subline leaves it"));
                state.lastLeft = key;
                return res;
            }
            if (kindOf(asarInfo(B)).kind !== "original") {
                res.outcome = "left";
                dropHeld(null);
                if (state.lastLeft !== key) note("look", false, fail("BACKUP_MISSING", "the new Discord has Subline's stub but no original _app.asar; the helper reports it"));
                state.lastLeft = key;
                return res;
            }
            const m = markerAt(R);
            if (m && sameLoader(m.loaderPath, loaderPath) && typeof m.backupPath === "string" && m.backupPath.toLowerCase() === B.toLowerCase()) {
                res.outcome = "already";
                dropHeld(null);
                return res;
            }
        } else if (first.kind !== "original") {
            return later("NOT_READY", "the new Discord is not whole yet: " + (first.kind === "missing" ? "no app.asar" : first.why), null);
        }
        if (!io.existsSync(join(dir, exe))) return later("NOT_READY", "the new Discord has no " + exe + " yet", null);

        // Settled: the same observation twice, CONFIRM_MS apart, and quiet.
        // Judged once, before the lock is taken: the lock file itself changes the folder.
        const holding = state.locks[key] && lockMine(state.locks[key].nonce);
        const observe = () => JSON.stringify([dir, R, A, join(R, "build_info.json"), join(dir, exe)].map(p => {
            const s = statOr(p);
            return s ? [s.mtimeMs, s.size] : null;
        }));
        let sig = observe();
        let seen = state.seen[key];
        if (!seen || seen.sig !== sig) seen = state.seen[key] = { sig, since: io.monoNow() };
        if (io.monoNow() - seen.since < CONFIRM_MS && mayWait >= CONFIRM_MS && io.monoNow() + CONFIRM_MS <= deadline) {
            io.sleepSync(CONFIRM_MS);
            sig = observe();
            if (sig !== seen.sig) seen = state.seen[key] = { sig, since: io.monoNow() };
        }
        const stable = io.monoNow() - seen.since >= CONFIRM_MS;
        const newestMtime = Math.max.apply(null, [dir, R, A, join(R, "build_info.json")].map(p => (statOr(p) || { mtimeMs: 0 }).mtimeMs));
        const wallQuiet = io.now() - newestMtime;
        // At quit Discord's own updater (it runs in this process) is done or stopping: the folder must be whole and still, not old.
        const updaterDone = why === "host-updated" || opts.quitting === true || (typeof state.hostUpdatedAt === "number" && io.monoNow() - state.hostUpdatedAt < 10 * 60 * 1000);
        // A clock set back makes files look written in the future: then only this process's own observations count.
        const quiet = updaterDone || (wallQuiet >= QUIET_MS && wallQuiet < 10 * 365 * 86400000) || io.monoNow() - seen.since >= QUIET_MS;
        if (!holding && (!stable || !quiet)) {
            return later("SETTLING", "the new Discord changed moments ago; looking again shortly", Math.max(CONFIRM_MS, 1000));
        }

        // The lock, taken GUARD_MS before the first write (see above).
        let held = state.locks[key];
        if (held && !lockMine(held.nonce)) held = state.locks[key] = undefined;
        if (!held) {
            let fd = null;
            try {
                fd = io.openSync(lockPath, "wx");
            } catch (e) {
                if (codeOf(e) !== "EEXIST") throw e;
                const lockStat = statOr(lockPath);
                const age = lockStat ? io.now() - lockStat.mtimeMs : STALE_MS + 1;
                if (age <= STALE_MS && age >= -STALE_MS) return later("LOCKED", "another Subline writer is patching the new Discord", 5000);
                discard(lockPath);
                fd = io.openSync(lockPath, "wx");
            }
            const nonce = "subline-mod " + (opts.pid || 0) + " " + io.now() + " " + Math.random().toString(36).slice(2);
            try {
                io.writeFileSync(fd, nonce);
            } finally {
                io.closeSync(fd);
            }
            held = state.locks[key] = { nonce, at: io.monoNow(), path: lockPath };
        }
        const release = () => {
            if (lockMine(held.nonce)) discard(lockPath);
            delete state.locks[key];
            // What this run itself changed in the folder is not the updater still writing.
            state.seen[key] = { sig: observe(), since: io.monoNow() - QUIET_MS };
        };
        const guardLeft = GUARD_MS - (io.monoNow() - held.at);
        if (guardLeft > 0) {
            if (guardLeft > mayWait || io.monoNow() + guardLeft > deadline) {
                return later("GUARD", "Subline's lock is on the new Discord; writing once any other writer has shown itself", guardLeft);
            }
            io.sleepSync(guardLeft);
        }
        const helperBusy = () => {
            const s = statOr(join(R, HELPER_TEMP));
            if (!s) return false;
            const age = io.now() - s.mtimeMs;
            return age <= STALE_MS && age >= -STALE_MS;
        };

        try {
            // Looked at again under the lock: someone may have written it meanwhile.
            const now = kindOf(asarInfo(A));
            if (helperBusy()) return later("HELPER_BUSY", "Subline's helper is writing the new Discord right now", 5000);
            if (now.kind === "stub") {
                if (!sameLoader(now.loader, loaderPath) || kindOf(asarInfo(B)).kind !== "original") {
                    res.outcome = "left";
                    note("look", false, fail("CHANGED", "another writer changed the new Discord meanwhile; left as it is"));
                    return res;
                }
                // Our stub over the original, without a right marker: the marker only.
            } else if (now.kind !== "original") {
                return later("NOT_READY", "the new Discord changed under the lock", null);
            }
            if (now.kind === "original") {
                // 1. _app.asar: a second name for Discord's original. app.asar stays where it is.
                if (io.existsSync(B)) {
                    if (!sameContent(A, B)) {
                        // A leftover from an older Discord or an interrupted try: replaced by this original.
                        try {
                            retrying("backup-copy", () => io.copyFileSync(A, join(R, BACKUP_TEMP)));
                            fsyncPath(join(R, BACKUP_TEMP));
                            if (!sameContent(A, join(R, BACKUP_TEMP)) || kindOf(asarInfo(join(R, BACKUP_TEMP))).kind !== "original") throw fail("ESHORT", "the copy of Discord's original is not whole");
                            retrying("backup-replace", () => io.renameSync(join(R, BACKUP_TEMP), B));
                        } finally {
                            discard(join(R, BACKUP_TEMP));
                        }
                    }
                } else {
                    try {
                        retrying("backup-link", () => io.linkSync(A, B));
                    } catch (e) {
                        if (codeOf(e) === "EEXIST") return later("CHANGED", "another writer made _app.asar meanwhile", 5000);
                        note("backup-link", false, e);
                        try {
                            retrying("backup-copy", () => io.copyFileSync(A, join(R, BACKUP_TEMP)));
                            fsyncPath(join(R, BACKUP_TEMP));
                            if (!sameContent(A, join(R, BACKUP_TEMP))) throw fail("ESHORT", "the copy of Discord's original is not whole");
                            try {
                                retrying("backup-link", () => io.linkSync(join(R, BACKUP_TEMP), B));
                            } catch (le) {
                                if (codeOf(le) === "EEXIST" || io.existsSync(B)) return later("CHANGED", "another writer made _app.asar meanwhile", 5000);
                                retrying("backup-rename", () => io.renameSync(join(R, BACKUP_TEMP), B));
                            }
                        } finally {
                            discard(join(R, BACKUP_TEMP));
                        }
                    }
                }
                // From here a backup made above is NEVER removed again, even when this run backs out: it is
                // an exact second name (or whole copy) of Discord's original beside it, which every reader
                // takes as harmless ("unpatched", stale backup), and a writer without the lock (the 0.2.15
                // helper: link fails, copy onto the same file "succeeds") may already count on it as its
                // backup. Removing it is what could leave a stub with no original (review 2026-12-21).
                if (helperBusy() || !lockMine(held.nonce)) {
                    return later(helperBusy() ? "HELPER_BUSY" : "LOCK_LOST", "another writer appeared; looking again shortly", 5000);
                }
                // 2. The stub, staged beside app.asar and read back.
                const stub = stubAsar(loaderPath);
                const ST = join(R, STUB_TEMP);
                try {
                    io.writeFileSync(ST, stub);
                    fsyncPath(ST);
                    if (!io.readFileSync(ST).equals(stub)) throw fail("EVERIFY", "the staged stub does not read back");
                    // Discord's original, kept in memory for KEEP_MS: what MEND puts back if a writer without
                    // the lock damages the backup around this rename.
                    const size = (statOr(A) || { size: KEEP_MAX_BYTES + 1 }).size;
                    // Kept only when the bytes read are themselves a whole original (a writer may have
                    // replaced app.asar since the last look).
                    if (size <= KEEP_MAX_BYTES) {
                        const bytes = io.readFileSync(A);
                        if (kindOf(bytesInfo(bytes)).kind === "original") state.keep[key] = { bytes, until: io.monoNow() + KEEP_MS };
                        else {
                            discard(ST);
                            return later("CHANGED", "app.asar changed while it was being kept", 5000);
                        }
                    }
                    // 3. One rename: app.asar is Discord's own until here, the stub from here. Every try,
                    // the antivirus retries too, looks for another writer first.
                    let backedOut = null;
                    retrying("install", () => {
                        if (helperBusy() || !lockMine(held.nonce)) {
                            backedOut = helperBusy() ? "HELPER_BUSY" : "LOCK_LOST";
                            return;
                        }
                        io.renameSync(ST, A);
                    });
                    if (backedOut !== null) {
                        discard(ST);
                        return later(backedOut, "another writer appeared; looking again shortly", 5000);
                    }
                } catch (e) {
                    discard(ST);
                    throw e;
                }
            }
            // 4. The marker: the running folder's, describing this folder. Its own try: a failure leaves the patch standing (the helper rewrites a missing marker).
            try {
                let discordVersion = null;
                try {
                    const v = JSON.parse(io.readFileSync(join(R, "build_info.json"), "utf8")).version;
                    if (typeof v === "string") discordVersion = v;
                } catch { }
                const marker = template ? JSON.parse(JSON.stringify(template)) : { format: 2, product: "subline", productVersion: "unknown", pluginBuildId: null };
                marker.loaderPath = loaderPath;
                marker.discordVersion = discordVersion;
                marker.backupPath = B;
                marker.patchedAt = new Date(io.now()).toISOString();
                const MT = join(R, MARKER_TEMP);
                try {
                    io.writeFileSync(MT, JSON.stringify(marker, null, 4) + "\n", "utf8");
                    retrying("marker", () => io.renameSync(MT, M));
                } finally {
                    discard(MT);
                }
            } catch (e) {
                note("marker", false, e);
            }
            // 5. Read back: the stub for this loader over Discord's whole original.
            const after = kindOf(asarInfo(A));
            let backup = kindOf(asarInfo(B));
            if (after.kind === "stub" && sameLoader(after.loader, loaderPath) && backup.kind !== "original" && state.keep[key]) {
                try {
                    putBack(B, "mend-backup");
                } catch (e) {
                    note("mend-backup", false, e);
                }
                backup = kindOf(asarInfo(B));
            }
            if (after.kind !== "stub" || !sameLoader(after.loader, loaderPath) || backup.kind !== "original") {
                res.outcome = "failed";
                note("verify", false, fail("VERIFY_FAILED", "after writing, app.asar is " + after.kind + " and _app.asar is " + backup.kind));
                return res;
            }
            res.outcome = now.kind === "original" ? "written" : "marker-written";
            // Looked at again 2 s, 15 s and 60 s later (MEND above), while the original is kept.
            res.checkAgainInMs = AGAIN;
            note("done", true, null, { discordVersion: (markerAt(R) || {}).discordVersion || null });
            return res;
        } finally {
            release();
        }
    } catch (e) {
        res.outcome = "pending";
        res.retryInMs = null;
        note("error", false, e);
        return res;
    } finally {
        record();
    }
}

export const WIN_HOST_FUNCTION = sublinePatchWinHost.toString() + "\n";

/**
 * When the Windows host patch runs. host-updated may block Discord for about
 * CONFIRM_MS and then finishes on a timer after GUARD_MS; before-quit and
 * will-quit (Discord's updater spawns the new host on will-quit, after these)
 * wait for it, up to a few seconds, so the relaunch cannot start first. A
 * pending folder is looked at again on a backoff (capped at 2 minutes), 30 s
 * after start and every 5 minutes: a Discord left in the tray for days, a
 * helper that cannot tell whether the new folder is in use. After a write the
 * helper task runs (schtasks /Run), as at quit.
 *
 * Free names: sublinePatchWinHost and the original-fs, path, child_process
 * imports of the persist file; app, process, console.
 */
export const WIN_HOST_HOOK_BLOCK = [
    "",
    "// Subline: the newest Windows app-<v> folder gets Subline before its first start (see sublinePatchWinHost).",
    WIN_HOST_FUNCTION,
    "if (process.platform === \"win32\" && !process.env.DISABLE_UPDATER_AUTO_PATCHING) {",
    "    const sublineWinState: any = { seen: {}, locks: {} };",
    "    const sublineWinIo = {",
    "        existsSync, readFileSync, writeFileSync, readdirSync, renameSync, statSync, unlinkSync, openSync, closeSync, readSync, fsyncSync, linkSync, copyFileSync,",
    "        join, dirname, basename,",
    "        now: () => Date.now(),",
    "        monoNow: () => performance.now(),",
    "        sleepSync: (ms: number) => {",
    "            try {",
    "                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
    "            } catch {",
    "                const end = performance.now() + ms;",
    "                while (performance.now() < end) { }",
    "            }",
    "        }",
    "    };",
    "    let sublineWinTimer: any = null;",
    "    let sublineWinBackoff = 0;",
    "    const sublineWinHelper = () => {",
    "        try {",
    "            const sublineLocal = process.env.LOCALAPPDATA;",
    "            if (!sublineLocal || !existsSync(join(sublineLocal, \"Subline\"))) return;",
    "            sublineSpawn(\"schtasks.exe\", [\"/Run\", \"/TN\", \"\\\\Subline\\\\Helper\"], { detached: true, stdio: \"ignore\", windowsHide: true }).unref();",
    "        } catch (sublineErr) {",
    "            console.error(\"[Subline] Could not start the background helper after the host patch\", sublineErr);",
    "        }",
    "    };",
    "    const sublineWinLater = (ms: number | null) => {",
    "        if (sublineWinTimer !== null) clearTimeout(sublineWinTimer);",
    "        const steps = [5000, 15000, 30000, 60000, 120000];",
    "        const delay = typeof ms === \"number\" ? Math.max(250, ms + 50) : steps[Math.min(sublineWinBackoff++, steps.length - 1)];",
    "        sublineWinTimer = setTimeout(() => {",
    "            sublineWinTimer = null;",
    "            sublineWinHost(\"retry\", 3000, 0);",
    "        }, delay);",
    "        if (sublineWinTimer && typeof sublineWinTimer.unref === \"function\") sublineWinTimer.unref();",
    "    };",
    "    const sublineWinHost = (why: string, budgetMs: number, mayWaitMs: number, quitting = false) => {",
    "        try {",
    "            const sublineStarted = performance.now();",
    "            const once = (budget: number, mayWait: number) => sublinePatchWinHost(sublineWinIo, { execPath: process.execPath, resourcesPath: process.resourcesPath, localAppData: process.env.LOCALAPPDATA, pid: process.pid, why, budgetMs: budget, mayWaitMs: mayWait, quitting, state: sublineWinState });",
    "            let r = once(budgetMs, mayWaitMs);",
    "            // At quit Discord's updater starts the new host right after: a writer that is busy (lock, helper, guard) is waited for, within the budget.",
    "            while (quitting && r.outcome === \"pending\" && typeof r.retryInMs === \"number\") {",
    "                const left = budgetMs - (performance.now() - sublineStarted);",
    "                if (left < 300) break;",
    "                sublineWinIo.sleepSync(Math.min(r.retryInMs, 500, left - 250));",
    "                const after = budgetMs - (performance.now() - sublineStarted);",
    "                r = once(after, after);",
    "            }",
    "            if (r.outcome === \"written\" || r.outcome === \"marker-written\" || r.outcome === \"mended\") {",
    "                console.info(\"[Subline] The new Discord has Subline before its first start:\", r.target, r.outcome);",
    "                sublineWinHelper();",
    "            }",
    "            if (Array.isArray(r.checkAgainInMs)) for (const ms of r.checkAgainInMs) {",
    "                const sublineCheck = setTimeout(() => sublineWinHost(\"verify\", 3000, 0), ms);",
    "                if (sublineCheck && typeof sublineCheck.unref === \"function\") sublineCheck.unref();",
    "            }",
    "            if (r.outcome === \"pending\") sublineWinLater(r.retryInMs);",
    "            else {",
    "                sublineWinBackoff = 0;",
    "                if (sublineWinTimer !== null) { clearTimeout(sublineWinTimer); sublineWinTimer = null; }",
    "            }",
    "        } catch (sublineErr) {",
    "            console.error(\"[Subline] The Windows host patch failed\", sublineErr);",
    "        }",
    "    };",
    "    EventEmitter.prototype.emit = new Proxy(EventEmitter.prototype.emit, {",
    "        apply(target, thisArg, argArray) {",
    "            if (argArray[0] === \"host-updated\") {",
    "                sublineWinState.hostUpdatedAt = performance.now();",
    "                sublineWinHost(\"host-updated\", 2000, 1000);",
    "            }",
    "            return Reflect.apply(target, thisArg, argArray);",
    "        },",
    "    });",
    "    app.on(\"before-quit\", () => sublineWinHost(\"before-quit\", 8000, 5000, true));",
    "    app.on(\"will-quit\", () => sublineWinHost(\"will-quit\", 5000, 4000, true));",
    "    app.whenReady().then(() => {",
    "        const sublineStartTimer = setTimeout(() => sublineWinHost(\"start\", 3000, 0), 30 * 1000);",
    "        if (sublineStartTimer && typeof sublineStartTimer.unref === \"function\") sublineStartTimer.unref();",
    "        const sublineSweep = setInterval(() => sublineWinHost(\"interval\", 3000, 0), 5 * 60 * 1000);",
    "        if (sublineSweep && typeof sublineSweep.unref === \"function\") sublineSweep.unref();",
    "    }).catch(() => { });",
    "}",
    "",
    ""
].join("\n");

/** Upstream's patchLatest opening. On Windows it now returns at once: sublinePatchWinHost does the job. */
export const PATCH_LATEST_ANCHOR = "function patchLatest() {\n    if (process.env.DISABLE_UPDATER_AUTO_PATCHING) return;\n";
export const WIN_UPSTREAM_OFF = "function patchLatest() {\n    if (process.env.DISABLE_UPDATER_AUTO_PATCHING) return;\n"
    + "    // Subline: on Windows sublinePatchWinHost gives the new folder Subline (never a moment without app.asar, retried, logged).\n"
    + "    if (process.platform === \"win32\") return;\n";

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
    out = rewriteExactlyOnce(out, PLATFORM_BLOCK_ANCHOR, MAC_HOST_HOOK_BLOCK.replace(/^\n/, "") + WIN_HOST_HOOK_BLOCK.replace(/^\n/, "") + PLATFORM_BLOCK_ANCHOR, {
        file: PERSIST_FILE,
        what: "win32/linux platform block"
    });
    out = rewriteExactlyOnce(out, PATCH_LATEST_ANCHOR, WIN_UPSTREAM_OFF, {
        file: PERSIST_FILE,
        what: "patchLatest opening"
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

export const BADGES_DIRECTORY_FIND_ANCHOR = [
    String.raw`            find: "badge_directory_closed",`,
    String.raw`            replacement: {`,
    String.raw`                match: /(\i\.\i\.getBadges\((\i)\))(?=:\[\],\[\2\]\))/,`,
    ""
].join("\n");
export const BADGES_DIRECTORY_FIND_FIXED = [
    String.raw`            // Canary 698681: badge_directory_closed left the module that holds the BadgeDirectoryPanel and Modal stores; find by the panel and patch its (first) store only`,
    String.raw`            find: 'location:"BadgeDirectoryPanel"',`,
    String.raw`            replacement: {`,
    String.raw`                match: /(\i\.\i\.getBadges\((\i)\))(?=:\[\],\[\2\]\),\{earnable:)/,`,
    ""
].join("\n");

export const NOTRACK_SEND_ANCHOR = String.raw`                    match: /function \i\((\i),\i\){(?=let \i=Date\.now\(\))/,`;
export const NOTRACK_SEND_FIXED = [
    String.raw`                    // Canary 700193: the send function became async and reads requireSingleRequest from arguments before Date.now()`,
    String.raw`                    match: /(?:async )?function \i\((\i),\i\){(?=let(?: \i=Date\.now\(\)|\{requireSingleRequest[^;]{0,120}?,\i=Date\.now\(\)))/,`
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
        what: "BadgeAPI directory badges find (Canary 698681 moved badge_directory_closed to another module)",
        from: BADGES_DIRECTORY_FIND_ANCHOR,
        to: BADGES_DIRECTORY_FIND_FIXED
    },
    {
        file: "src/plugins/_core/noTrack.ts",
        what: "NoTrack send-function match (Canary 700193 made it async)",
        from: NOTRACK_SEND_ANCHOR,
        to: NOTRACK_SEND_FIXED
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
