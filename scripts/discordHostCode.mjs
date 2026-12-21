#!/usr/bin/env node
/**
 * WHAT DID THIS DISCORD UPDATE CHANGE? (discord-update-first-start.yml, job
 * "reading"; owner order 2026-12-21: context, never a regex.)
 *
 * For a new Discord host (channel, macOS or Windows) this script takes the OLD
 * and the NEW host's own code from Discord's CDN, lays the real diff out for a
 * model, writes the model's brief, and turns the model's answer into the
 * reading the verdict uses (scripts/firstStartVerdict.mjs).
 *
 *   node discordHostCode.mjs collect --channel C --os mac|win --old V --new V --dir D [--esbuild DIR]
 *   node discordHostCode.mjs brief   --dir D --channel C --os mac|win --old V --new V --code DIR --cases JSON
 *   node discordHostCode.mjs decide  --dir D --answer FILE --out FILE
 *
 * collect: Discord's host package (full.distro: one brotli stream holding a tar;
 *   its first bytes read "DMTBR001") and its desktop_core module package, for both
 *   hosts. From each: the full file list with sizes and sha256, app.asar (the
 *   app_bootstrap: splash, updater, restart, launcher, shortcuts) and core.asar
 *   (the running app's background update and "restart to update") unpacked and
 *   pretty-printed, every small text file (manifests, build_info, launcher
 *   settings), and the printable strings of the native update pieces
 *   (updater.node, updater_launcher.exe, updater_bootstrap.exe, the macOS
 *   launcher). Then D/diff/: git diff --no-index of each, and files.txt (what
 *   was added, removed or changed). Nothing here decides anything.
 * brief:  D/brief.md, the model's task: what Subline does to persist and load
 *   (pointing at Subline's real code in --code), which update paths the real run
 *   exercises (--cases), the files to read, and the answer's shape.
 * decide: the model's structured answer (claude-code-action structured_output)
 *   checked and written as the reading: result READ with mustCover and the
 *   model's words, or JUDGE-FAILED with why. A missing, empty or malformed
 *   answer is JUDGE-FAILED: a failed judge never counts as a pass.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

/** The update paths a real run can exercise (scripts/firstStartCases.mjs), and "other": a path no case exercises. */
export const PATH_IDS = ["cold", "running", "tray", "killed", "other"];

export const ANSWER_SCHEMA = {
    type: "object",
    properties: {
        changed: { type: "array", items: { type: "object", properties: { area: { type: "string" }, what: { type: "string" }, evidence: { type: "string" } }, required: ["area", "what", "evidence"] } },
        touchesSubline: { type: "boolean" },
        paths: { type: "array", items: { type: "object", properties: { id: { type: "string", enum: PATH_IDS }, changed: { type: "boolean" }, why: { type: "string" } }, required: ["id", "changed", "why"] } },
        mustCover: { type: "array", items: { type: "string", enum: PATH_IDS } },
        summary: { type: "string" }
    },
    required: ["changed", "touchesSubline", "paths", "mustCover", "summary"]
};

/* ---------------------------------------------------------------- tar ---- */

/**
 * A streaming tar reader: feed() chunks, it calls onEntry(name, size, type) for
 * each entry and onData(chunk) for its bytes, onEnd() after each entry. ustar
 * prefix, GNU long names ("L") and pax path records ("x") are read.
 */
export function tarReader({ onEntry, onData, onEnd }) {
    let buf = Buffer.alloc(0);
    let left = 0, pad = 0, cur = null, longName = null, paxPath = null, meta = null;
    const str = b => b.toString("utf8").replace(/\0.*$/s, "");
    return function feed(chunk) {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (; ;) {
            if (left > 0) {
                if (buf.length === 0) return;
                const n = Math.min(left, buf.length);
                const part = buf.subarray(0, n);
                if (meta) meta.push(part); else if (cur) onData(part);
                buf = buf.subarray(n);
                left -= n;
                if (left > 0) return;
                if (meta) {
                    const text = Buffer.concat(meta).toString("utf8");
                    if (cur.type === "L") longName = text.replace(/\0.*$/s, "");
                    else for (const line of text.split("\n")) { const m = /^\d+ path=(.*)$/.exec(line); if (m) paxPath = m[1]; }
                    meta = null;
                } else if (cur) onEnd();
                cur = null;
            }
            if (pad > 0) {
                const n = Math.min(pad, buf.length);
                buf = buf.subarray(n);
                pad -= n;
                if (pad > 0) return;
            }
            if (buf.length < 512) return;
            const h = buf.subarray(0, 512);
            buf = buf.subarray(512);
            if (h.every(x => x === 0)) continue;
            const size = parseInt(str(h.subarray(124, 136)).trim() || "0", 8) || 0;
            const type = String.fromCharCode(h[156] || 48);
            const prefix = str(h.subarray(345, 500));
            let name = longName ?? paxPath ?? (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
            left = size;
            pad = (512 - (size % 512)) % 512;
            if (type === "L" || type === "x" || type === "g") {
                cur = { type };
                meta = [];
                if (size === 0) { meta = null; cur = null; }
                continue;
            }
            longName = null;
            paxPath = null;
            cur = { name, size, type };
            onEntry(name, size, type);
            if (size === 0) { onEnd(); cur = null; }
        }
    };
}

/* --------------------------------------------------------------- asar ---- */

/** The files of an asar archive (buffer): [{ path, data }] (unpacked entries listed with data null). */
export function readAsar(buf) {
    const headerSize = buf.readUInt32LE(4);
    const jsonLen = buf.readUInt32LE(12);
    const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString("utf8"));
    const base = 8 + headerSize;
    const out = [];
    const walk = (node, rel) => {
        for (const [n, e] of Object.entries(node.files ?? {})) {
            const p = rel ? `${rel}/${n}` : n;
            if (e.files) walk(e, p);
            else if (e.unpacked) out.push({ path: p, data: null });
            else out.push({ path: p, data: buf.subarray(base + Number(e.offset), base + Number(e.offset) + e.size) });
        }
    };
    walk(header, "");
    return out;
}

/** Printable ASCII runs of at least `min` characters, deduplicated, in order. */
export function printableStrings(buf, min = 6, max = 20_000) {
    const seen = new Set();
    let start = -1;
    for (let i = 0; i <= buf.length; i++) {
        const c = i < buf.length ? buf[i] : 0;
        const ok = c >= 32 && c < 127;
        if (ok && start < 0) start = i;
        else if (!ok && start >= 0) {
            if (i - start >= min) seen.add(buf.toString("latin1", start, i));
            start = -1;
            if (seen.size >= max) break;
        }
    }
    return [...seen];
}

/* ------------------------------------------------------------ collect ---- */

const NATIVE = /(^|\/)(updater\.node|updater_launcher\.exe|updater_bootstrap\.exe|Update\.exe)$/;
const MAC_LAUNCHER = /\/launcher\/[^/]+\.app\/Contents\/MacOS\/[^/]+$/;
const TEXT = /\.(json|toml|conf|plist|txt|sh|ini|xml)$/i;

/** What of a host package entry is kept: "asar", "native", "text" or null. */
export function keepKind(name, size) {
    if (/(^|\/)(app|core)\.asar$/.test(name)) return "asar";
    if ((NATIVE.test(name) || MAC_LAUNCHER.test(name)) && size < 60_000_000) return "native";
    if (TEXT.test(name) && size < 512_000 && !/\/locales?\//i.test(name) && !/\.lproj\//.test(name)) return "text";
    return null;
}

async function pullPackage(url, onFile) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const list = [];
    let parts = null, hash = null, cur = null;
    const feed = tarReader({
        onEntry(name, size, type) { cur = { name, size, file: type === "0" || type === "\0" || type === "7" }; hash = createHash("sha256"); parts = cur.file && keepKind(name, size) ? [] : null; },
        onData(c) { hash.update(c); if (parts) parts.push(c); },
        onEnd() { if (cur.file) list.push({ name: cur.name, size: cur.size, sha256: hash.digest("hex") }); if (parts) onFile(cur.name, Buffer.concat(parts)); parts = null; }
    });
    const br = zlib.createBrotliDecompress();
    br.on("data", c => feed(c));
    const done = new Promise((resolve, reject) => { br.on("end", resolve); br.on("error", reject); });
    for await (const chunk of res.body) { if (!br.write(chunk)) await new Promise(r => br.once("drain", r)); }
    br.end();
    await done;
    return list;
}

async function prettyJs(code, esbuildDir) {
    try {
        const esbuild = esbuildDir ? await import(pathToFileURL(join(esbuildDir, "node_modules", "esbuild", "lib", "main.js")).href) : await import("esbuild");
        return (esbuild.transformSync ?? esbuild.default.transformSync)(code, { loader: "js", logLevel: "silent" }).code;
    } catch {
        return code;
    }
}

async function collectHost({ cdn, platform, arch, version, modules, dir, esbuildDir }) {
    const save = async (rel, data) => { const p = join(dir, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); };
    const notes = [];
    const onFile = prefix => async (name, data) => {
        const kind = keepKind(name, data.length);
        const rel = `${prefix}/${name.replace(/^files\//, "")}`;
        if (kind === "text") return save(rel, data);
        if (kind === "native") return save(`${rel}.strings.txt`, printableStrings(data).join("\n") + "\n");
        if (kind === "asar") {
            for (const f of readAsar(data)) {
                if (!f.data || !/\.(js|json|html)$/.test(f.path) || f.path.includes("node_modules/")) continue;
                await save(`${rel}.unpacked/${f.path}`, f.path.endsWith(".js") ? await prettyJs(f.data.toString("utf8"), esbuildDir) : f.data);
            }
        }
    };
    const pending = [];
    const list = await pullPackage(`${cdn}/${platform}/${arch}/${version}/full.distro`, (n, d) => pending.push(onFile("host")(n, d)));
    await Promise.all(pending);
    writeFileSync(join(dir, "host-files.txt"), list.map(e => `${e.name}\t${e.size}\t${e.sha256}`).join("\n") + "\n");
    for (const [name, mv] of Object.entries(modules)) {
        // The module version under an older host may be lower than the newest's
        // (Canary 1.0.1441 has discord_utils 5, 1.0.1440 only 1): the highest that
        // exists for this host, counting down.
        const tries = Array.from({ length: mv + 1 }, (_, i) => mv - i);
        let got = false;
        for (const v of tries) {
            const p2 = [];
            try {
                const l2 = await pullPackage(`${cdn}/${platform}/${arch}/${version}/${name}/${v}/full.distro`, (n, d) => p2.push(onFile(name)(n, d)));
                await Promise.all(p2);
                writeFileSync(join(dir, `${name}-files.txt`), `module version ${v}\n` + l2.map(e => `${e.name}\t${e.size}\t${e.sha256}`).join("\n") + "\n");
                got = true;
                break;
            } catch { /* next */ }
        }
        if (!got) notes.push(`${name}: no package found for host ${version}`);
    }
    return notes;
}

/** Added, removed and changed files between two "name<TAB>size<TAB>sha256" lists. */
export function fileChanges(oldText, newText) {
    const parse = t => new Map(String(t).split("\n").filter(l => l.includes("\t")).map(l => { const [n, s, h] = l.split("\t"); return [n, { size: Number(s), sha256: h }]; }));
    const a = parse(oldText), b = parse(newText);
    const out = [];
    for (const [n, e] of b) if (!a.has(n)) out.push(`+ ${n} (${e.size} bytes)`);
    for (const [n, e] of a) if (!b.has(n)) out.push(`- ${n} (${e.size} bytes)`);
    for (const [n, e] of b) if (a.has(n) && a.get(n).sha256 !== e.sha256) out.push(`~ ${n} (${a.get(n).size} -> ${e.size} bytes)`);
    return out;
}

async function collect(arg) {
    const channel = arg("--channel"), os = arg("--os"), oldV = arg("--old"), newV = arg("--new"), dir = arg("--dir"), esbuildDir = arg("--esbuild");
    const platform = os === "mac" ? "osx" : "win";
    const arch = os === "mac" ? "universal" : "x64";
    const cdn = `https://${channel}.dl2.discordapp.net/distro/app/${channel}`;
    const latest = await (await fetch(`https://updates.discord.com/distributions/app/manifests/latest?channel=${channel}&platform=${platform}&arch=${os === "mac" ? "arm64" : "x64"}`)).json();
    const core = latest.modules?.discord_desktop_core?.full?.module_version ?? 1;
    const notes = [];
    for (const [label, v] of [["old", oldV], ["new", newV]]) {
        mkdirSync(join(dir, label), { recursive: true });
        notes.push(...(await collectHost({ cdn, platform, arch, version: v, modules: { discord_desktop_core: core }, dir: join(dir, label), esbuildDir })).map(n => `${label}: ${n}`));
    }
    mkdirSync(join(dir, "diff"), { recursive: true });
    const read = p => (existsSync(p) ? readFileSync(p, "utf8") : "");
    const files = [
        "Discord host package (host-files.txt):", ...fileChanges(read(join(dir, "old", "host-files.txt")), read(join(dir, "new", "host-files.txt"))),
        "", "desktop_core module (discord_desktop_core-files.txt):", ...fileChanges(read(join(dir, "old", "discord_desktop_core-files.txt")), read(join(dir, "new", "discord_desktop_core-files.txt")))
    ];
    writeFileSync(join(dir, "diff", "files.txt"), files.join("\n") + "\n");
    for (const [name, a, b] of [["host", "old/host", "new/host"], ["desktop_core", "old/discord_desktop_core", "new/discord_desktop_core"]]) {
        const r = spawnSync("git", ["diff", "--no-index", "--no-color", "-U4", a, b], { cwd: dir, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
        writeFileSync(join(dir, "diff", `${name}.diff`), r.stdout ?? "");
    }
    writeFileSync(join(dir, "collect.json"), JSON.stringify({ channel, os, old: oldV, new: newV, notes }, null, 2));
    console.log(`collected ${channel} ${os} ${oldV} -> ${newV}${notes.length ? `; notes: ${notes.join("; ")}` : ""}`);
    for (const f of ["files.txt", "host.diff", "desktop_core.diff"]) console.log(`  diff/${f}: ${statSync(join(dir, "diff", f)).size} bytes`);
}

/* -------------------------------------------------------------- brief ---- */

export function hostBrief({ channel, os, oldV, newV, code, cases, sizes, notes = [] }) {
    const OS = os === "mac" ? "macOS" : "Windows";
    const CASE_TEXT = {
        cold: "cold: Discord is NOT running when the update comes. The user starts Discord (their shortcut); the splash's updater finds the new host, installs it into a new app-<v> folder and relaunches into it.",
        running: "running: Discord runs on the old host with Subline. Its own update check (the renderer's CHECK_FOR_UPDATES -> core installBackgroundUpdates -> updater.updateToLatest) installs the new host in the background (host-updated). Then \"restart to update\" (QUIT_AND_INSTALL -> updater.quitAndInstallUpdates -> _relaunchToNewHost, app.quit()).",
        tray: "tray: as running, then Discord keeps running for minutes, then quits by app.quit() (the tray's Quit), then the user starts Discord with their shortcut (on Windows from 1.0.9275 the root launcher, else Update.exe --processStart).",
        killed: "killed: as running, then Discord dies without quitting (no before-quit, no will-quit: a shutdown or crash), then the user starts Discord with their shortcut."
    };
    return `You read a Discord desktop update for Subline. Read only; change nothing.

THE UPDATE: Discord ${channel} ${OS}, host ${oldV} -> ${newV}.
${notes.length ? `\nWHAT COULD NOT BE FETCHED (so it is NOT in the files; say so, and never read its absence as "unchanged"):\n${notes.map(n => `- ${n}`).join("\n")}\n` : ""}
THE QUESTION: what did this update change in how Discord updates itself, restarts, starts, picks the folder it runs from, or loads app.asar and its modules; and does any of it touch how Subline persists or loads? Then: which update paths below must a real run exercise to prove Subline is in the first start of the new Discord, and does this update change something that no path below exercises?

WHAT SUBLINE DOES (facts; the code is in ${code}/):
- Windows: Subline replaces resources\\app.asar of the current app-<v> folder with a small stub app.asar that loads Subline's mod and then Discord's original, kept as resources\\_app.asar, with resources\\subline-patch.json beside it (installer/src/patcher/). A new app-<v> folder that Discord's updater creates has none of this. Subline's own code inside the running Discord carries it into the newest app-<v> folder: at the updater's "host-updated" event, at before-quit and will-quit, and periodically (the hook block in installer/scripts/vencordRewrites.mjs: sublinePatchWinHost / WIN_HOST_HOOK_BLOCK). A helper (Windows scheduled task, every 5 minutes and at logon; installer/src/helper/) also repairs it.
- macOS: Subline never writes inside any .app (code signatures). It puts a loader into Discord's desktop_core module index.js under <user data>/<branch>/app-<v>/modules (installer/src/patcher/core.ts); a core guard agent (installer/src/helper/coreGuard.ts, a LaunchAgent watching those folders) gives a new host's desktop_core the loader.
- Proof of Subline in a start is behaviour: Subline's mod, running in Discord's main process and window, stamps its launch (src/userplugins/vcTranslate/statusFile.ts).

THE UPDATE PATHS THE REAL RUN EXERCISES (ids):
${cases.map(c => `- ${CASE_TEXT[c] ?? c}`).join("\n")}
- other: any path that changed and none of the above exercises (for example a new distribution, a new launcher or start path, a new folder layout, a new restart route that none of the above reaches). Name it in "paths" with id "other" and say what it is.

THE FILES (Discord's own code; "old" is ${oldV}, "new" is ${newV}):
- diff/files.txt: files added (+), removed (-) and changed (~) in the host package and the desktop_core module.
- diff/host.diff (${sizes.host} bytes): the host package's text files and app.asar (app_bootstrap: splash, updater, restart, launcher, shortcuts), unpacked and pretty-printed, as a git diff. Large: read it in parts, or grep it.
- diff/desktop_core.diff (${sizes.core} bytes): desktop_core's core.asar (the running app: background update checks, QUIT_AND_INSTALL, tray, quit).
- old/ and new/: the full unpacked files (host/resources/app.asar.unpacked/bundle.js, discord_desktop_core/core.asar.unpacked/bundle.js, ...) and the printable strings of the native updater pieces (*.strings.txt: updater.node, updater_launcher.exe, updater_bootstrap.exe, the macOS launcher). Read them for context around a diff hunk.

HOW TO READ (principles, not keywords): find in the diff what changes behaviour (a new process, folder, file or setting that Discord now writes or reads; a different exe that starts Discord or restarts it; a different order of events at update or quit; a different way app.asar or modules are found or verified), read the surrounding old and new code, then read Subline's code that depends on it. Third-party library churn (Sentry, logging, analytics) and pure refactors change nothing for Subline: say so and move on. A path is in mustCover when this update changed it, or when it is how users get this update and Subline's persistence depends on it. When nothing changed for Subline, mustCover may be empty; the run still exercises every path above.

WHAT "changed": true MEANS (it decides the result): a path is changed when this update changes how a user's Discord gets from the old host to the new one on that path, or which folder, executable or files the new Discord starts from, in a way that could decide whether Subline is in the new Discord's first start (even when the user must opt in). A path the run does not exercise ("other") that you mark changed FAILS the check as not covered, so mark it only for such a change, and say exactly what it is. A new setting, a retry flag or a text change that leaves the start path, the folders and the files as they were is not a changed path.

ANSWER with the structured output: {"changed": [{"area", "what", "evidence": "<file and the code it rests on>"}], "touchesSubline": true|false, "paths": [{"id": one of ${PATH_IDS.join(", ")}, "changed": true|false, "why": "<plain words>"}], "mustCover": [ids], "summary": "<at most 5 plain sentences a non-programmer understands: what changed in how Discord updates and starts, and what it means for Subline>"}.
`;
}

/* ------------------------------------------------------------- decide ---- */

/** The reading from the model's raw answer (string or object). */
export function decideReading(raw) {
    const failed = why => ({ result: "JUDGE-FAILED", why });
    if (raw === null || raw === undefined || (typeof raw === "string" && !raw.trim())) return failed("the model gave no answer");
    let a = raw;
    if (typeof raw === "string") {
        try { a = JSON.parse(raw); } catch { return failed("the model's answer is not JSON"); }
    }
    if (!a || typeof a !== "object") return failed("the model's answer is not an object");
    if (!Array.isArray(a.paths) || !Array.isArray(a.mustCover) || typeof a.summary !== "string" || !a.summary.trim() || typeof a.touchesSubline !== "boolean" || !Array.isArray(a.changed)) return failed("the model's answer misses a field");
    if (a.mustCover.some(p => !PATH_IDS.includes(p)) || a.paths.some(p => !PATH_IDS.includes(p?.id))) return failed("the model named a path that does not exist");
    // A path the model calls changed and touching Subline but left out of mustCover is still a path it named: keep both lists as given.
    return {
        result: "READ",
        touchesSubline: a.touchesSubline,
        mustCover: [...new Set(a.mustCover)],
        paths: a.paths.map(p => ({ id: p.id, changed: Boolean(p.changed), why: String(p.why ?? "").slice(0, 600) })),
        changed: a.changed.slice(0, 30).map(c => ({ area: String(c.area ?? "").slice(0, 120), what: String(c.what ?? "").slice(0, 600), evidence: String(c.evidence ?? "").slice(0, 300) })),
        summary: a.summary.slice(0, 1500)
    };
}

/* --------------------------------------------------------------- main ---- */

async function main(argv) {
    const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
    const cmd = argv[0];
    if (cmd === "collect") return collect(arg);
    if (cmd === "brief") {
        const dir = arg("--dir");
        const size = f => (existsSync(join(dir, "diff", f)) ? statSync(join(dir, "diff", f)).size : 0);
        let notes = [];
        try { notes = JSON.parse(readFileSync(join(dir, "collect.json"), "utf8")).notes ?? []; } catch { notes = ["collect.json is missing: what was fetched is not known"]; }
        writeFileSync(join(dir, "brief.md"), hostBrief({ channel: arg("--channel"), os: arg("--os"), oldV: arg("--old"), newV: arg("--new"), code: arg("--code"), cases: JSON.parse(arg("--cases") || "[]"), sizes: { host: size("host.diff"), core: size("desktop_core.diff") }, notes }));
        return;
    }
    if (cmd === "decide") {
        const file = arg("--answer");
        let raw = null;
        try { raw = readFileSync(file, "utf8"); } catch { /* none */ }
        // Which update was read: the verdict refuses a reading of another update.
        const reading = { ...decideReading(raw), old: arg("--old") || null, new: arg("--new") || null };
        writeFileSync(arg("--out"), JSON.stringify(reading, null, 2) + "\n");
        console.log(reading.result === "READ" ? `reading: must cover [${reading.mustCover.join(", ")}]; ${reading.summary}` : `reading: JUDGE-FAILED (${reading.why})`);
        return;
    }
    console.error("usage: discordHostCode.mjs collect|brief|decide ...");
    process.exitCode = 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    await main(process.argv.slice(2)).catch(e => { console.error(`discordHostCode: ${e?.stack ?? e}`); process.exitCode = 1; });
}
