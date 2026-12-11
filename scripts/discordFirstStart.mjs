#!/usr/bin/env node
/**
 * DISCORD UPDATE: IS SUBLINE IN THE FIRST START? (a real macOS or Windows
 * runner; used by .github/workflows/discord-update-first-start.yml)
 *
 * The owner's rule (2026-12-04): no user may lose Subline because of a Discord
 * update. After every Discord update the FIRST start of the new Discord must
 * already have Subline. This script performs one real Discord update with
 * Discord's own updater and judges exactly that.
 *
 *   node discordFirstStart.mjs run --dist <installer tsc output> --mod <built mod dir> --out <dir>
 *        [--channel stable|ptb|canary] [--old 0.0.424|1.0.9270|auto] [--base none|auto|<v>]
 *        [--expect-new <v>] [--first-wait-s 300] [--update-wait-s 420] [--guard on]
 *
 *   --guard on the guard (0.2.15): after the update, the helper's own run must
 *              repair (a) the new host with Subline removed and (b) Discord
 *              deleted and installed fresh; each judged by a real start.
 *              verdict.guardResult PASS or FAIL.
 *
 *   --channel  Discord Stable (default), PTB or Canary: their own app names,
 *              folders and CDN (discord-host-watch.yml tests every channel).
 *   --old auto the host before the newest one (the newest manifest's delta source).
 *   --base     macOS only. none (default): the old Discord is installed from its
 *              own DMG, a classic full app, so the test is classic -> new.
 *              auto or <v>: an OLDER DMG is installed and Discord's updater
 *              itself takes it to the pinned old host first; when that host
 *              brings the launcher, the test is launcher -> launcher (the path
 *              a user who updated before is on).
 *
 * Steps (everything seen goes to <out>/timeline.txt, one line per change):
 *   1 pin    Discord's own "pinned update manifest" (settings.json
 *            USE_PINNED_UPDATE_MANIFEST + pinned_update.json, read by Discord's
 *            bootstrap) names the OLD host and its modules, with sha256 and
 *            size measured from Discord's own CDN. Without it a fresh Discord
 *            installs the newest host at once and there is nothing to update.
 *   2 old    install the old Discord (macOS: the DMG into /Applications;
 *            Windows: DiscordSetup.exe) and start it once, pinned, until
 *            Discord's updater says the update is complete; then quit it.
 *   3 subline install the mod (installModBundle) and patch Discord with the
 *            product's own locate + patchInstall, as the installer does;
 *            seed Vencord's settings and the beacon; the relay is kept out of
 *            reach (hosts file). Unpin.
 *   4 update a cold start, exactly as a user's next start: Discord's splash
 *            finds the newer host, installs it into a new app-<v> folder and
 *            relaunches into it. Watched every 250 ms (1 s on Windows).
 *   5 judge  PASS only when all hold:
 *              - a main process ran from a NEWER app-<v> folder (the update
 *                really happened),
 *              - the FIRST such process loaded Subline: the mod's main-process
 *                beacon (status.json startedAt = that process's load time,
 *                native.ts noteLaunchWhenPrimary) is stamped within
 *                [start - 3 s, start + 60 s] of that first process's start,
 *              - AND Subline's code ran in that launch's WINDOW: rendererAt
 *                (statusFile.ts noteRendererStarted, stamped when the plugin's
 *                module loads in Discord's window, on the login screen too, so
 *                no login is needed) is at or after that startedAt and within
 *                start + 180 s. startedAt alone is not proof: on 2026-12-11 an
 *                old patcher.js run by Discord's desktop_core loader stamped
 *                startedAt, threw, and the window never had Subline,
 *              - Discord is still running at the end (it started and stayed).
 *
 *   macOS (0.2.15) also: Subline never writes under any .app. Every Discord
 *   .app on the machine (the launcher, every app-<v>/Discord.app) must pass
 *   `codesign --verify --deep --strict` after Subline is installed and after
 *   the first start of the new Discord; `spctl --assess --type execute` is
 *   recorded for each (GitHub's runners do not enforce Gatekeeper's first-
 *   launch check, which is what refused a modified copy on a real Mac on
 *   2026-12-10; a broken seal is what it refuses, and codesign sees it).
 *   Subline goes into Discord's desktop_core index.js (outside the app); the
 *   core guard agent (helper/coreGuard.ts) gives a new copy Subline when the
 *   update is found at a cold start.
 *
 * Writes <out>/verdict.json and <out>/summary.md. Exit 0 unless it crashed;
 * the workflow judges by verdict.json.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { launchProof, RENDERER_WINDOW_MS } from "./firstStartProof.mjs";

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
    const i = argv.indexOf("--" + name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const iso = () => new Date().toISOString();
const MAC = process.platform === "darwin";
const WIN = process.platform === "win32";
if (!MAC && !WIN) throw new Error("macOS or Windows only");

const CHANNEL = opt("channel", "stable");
const CHANNELS = {
    stable: { mac: "Discord", dir: "discord", win: "Discord", file: "Discord" },
    ptb: { mac: "Discord PTB", dir: "discordptb", win: "DiscordPTB", file: "DiscordPTB" },
    canary: { mac: "Discord Canary", dir: "discordcanary", win: "DiscordCanary", file: "DiscordCanary" }
};
const CH = CHANNELS[CHANNEL];
if (!CH) throw new Error(`--channel must be stable, ptb or canary (got ${CHANNEL})`);
/** "Discord PTB.app" (macOS), "DiscordPTB.exe" (Windows). */
const APP = `${CH.mac}.app`;
const WIN_EXE = `${CH.win}.exe`;
/** The macOS executable's name, read from the installed app's Info.plist (installOld). */
let MAC_EXE = CH.mac;
/** Did the last installOld's own first start (no Subline yet) finish Discord's update on the wanted host? */
let lastInstallClean = null;
const esc = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const HOME = homedir();
const APPDATA = process.env.APPDATA ?? "";
const LOCAL = process.env.LOCALAPPDATA ?? "";
/** Discord's user data folder (settings.json, pinned_update.json, logs). */
const USER_DATA = MAC ? join(HOME, "Library", "Application Support", CH.dir) : join(APPDATA, CH.dir);
/** Where Discord's updater puts app-<v> folders. */
const HOST_ROOT = MAC ? USER_DATA : join(LOCAL, CH.win);
const LAUNCHER = `/Applications/${APP}`;
const SUBLINE = MAC ? join(HOME, "Library", "Application Support", "Subline") : join(LOCAL, "Subline");
const BEACON = join(SUBLINE, "status.json");
const VENCORD_SETTINGS = MAC ? join(HOME, "Library", "Application Support", "Vencord", "settings") : join(APPDATA, "Vencord", "settings");
const PLATFORM = MAC ? "osx" : "win";
const ARCH = MAC ? "universal" : "x64";
const MANIFEST_ARCH = MAC ? "arm64" : "x64";
const CDN = `https://${CHANNEL}.dl2.discordapp.net/distro/app/${CHANNEL}`;
const LATEST_URL = `https://updates.discord.com/distributions/app/manifests/latest?channel=${CHANNEL}&platform=${PLATFORM}&arch=${MANIFEST_ARCH}`;

let out = resolve(opt("out", "out"));
let timeline;
function log(text) {
    const line = `${iso()} ${text}`;
    console.log(line);
    if (timeline) appendFileSync(timeline, line + "\n");
}

let dist;
async function product() {
    const load = rel => import(pathToFileURL(join(dist, rel)).href);
    const [locate, patch, stub, modInstall, core, coreGuard] = await Promise.all([
        load("patcher/locate.js"), load("patcher/patch.js"), load("patcher/stub.js"), load("app/modInstall.js"), load("patcher/core.js"), load("helper/coreGuard.js")
    ]);
    return { locate, patch, stub, modInstall, core, coreGuard };
}

/* ------------------------------------------------------------------------ *
 * Versions and host folders
 * ------------------------------------------------------------------------ */

const verParts = v => String(v).split(".").map(Number);
function cmp(a, b) {
    const pa = verParts(a);
    const pb = verParts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
}

function hostDirs() {
    let names = [];
    try {
        names = readdirSync(HOST_ROOT);
    } catch {
        return [];
    }
    return names.filter(n => /^\.?app-\d+(\.\d+)*(\.installing)?$/.test(n)).sort();
}

function resourcesOf(dirName) {
    return MAC ? join(HOST_ROOT, dirName, APP, "Contents", "Resources") : join(HOST_ROOT, dirName, "resources");
}

let stubModule;
let coreModule;
function asarKind(resources) {
    const path = join(resources, "app.asar");
    if (!existsSync(path)) return "none";
    try {
        const r = stubModule.classifyAsar(path);
        if (!r.ok) return `error:${r.error?.code}`;
        return r.value.kind === "stub" ? `stub(${String(r.value.stub.loaderPath).includes("Subline") ? "subline" : "other"})` : r.value.kind;
    } catch (e) {
        return `throw:${e?.code ?? e}`;
    }
}

/** macOS: each desktop_core of a host folder: original, subline (+marker) or foreign. */
function coreKind(dirName) {
    if (!MAC) return "";
    const modules = join(HOST_ROOT, dirName, "modules");
    let names = [];
    try {
        names = readdirSync(modules).filter(n => /^discord_desktop_core(-\d+)?$/.test(n));
    } catch {
        return ",core:none";
    }
    return names.map(n => {
        const dir = /-\d+$/.test(n) ? join(modules, n, "discord_desktop_core") : join(modules, n);
        let text = null;
        try {
            text = readFileSync(join(dir, "index.js"), "utf8");
        } catch { /* none */ }
        const kind = text === null ? "none" : coreModule.isOriginalCoreIndex(text) ? "original" : coreModule.parseCoreLoaderPath(text) !== null ? "subline" : "foreign";
        return `,${n.replace("discord_desktop_core", "core")}:${kind}${existsSync(join(dir, "subline-patch.json")) ? "+marker" : ""}`;
    }).join("") || ",core:none";
}

function hostState() {
    return hostDirs().map(name => {
        const res = resourcesOf(name);
        return `${name}[${asarKind(res)}${existsSync(join(res, "_app.asar")) ? ",_app" : ""}${existsSync(join(res, "subline-patch.json")) ? ",marker" : ""}${coreKind(name)}]`;
    }).join(" ");
}

/* ------------------------------------------------------------------------ *
 * macOS: the seal of every Discord .app (Subline never writes under one)
 * ------------------------------------------------------------------------ */

/** Every Discord .app on this machine: the launcher (or full app) in /Applications, and each app-<v>/<App> and its launcher copy. */
function discordApps() {
    if (!MAC) return [];
    const apps = [];
    if (existsSync(LAUNCHER)) apps.push(LAUNCHER);
    for (const name of hostDirs().filter(n => /^app-/.test(n))) {
        for (const p of [join(HOST_ROOT, name, APP), join(HOST_ROOT, name, "launcher", APP)]) if (existsSync(p)) apps.push(p);
    }
    return apps;
}

function sealCheck(label) {
    const rows = discordApps().map(app => {
        const cs = spawnSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], { encoding: "utf8", timeout: 120_000 });
        const sp = spawnSync("spctl", ["--assess", "--type", "execute", "-vv", app], { encoding: "utf8", timeout: 120_000 });
        const text = r => `${(r.stdout ?? "").trim()} ${(r.stderr ?? "").trim()}`.trim().replace(/\s+/g, " ").slice(0, 400);
        return { app: app.replace(HOME, "~"), codesign: cs.status === 0 ? "valid" : `INVALID(exit ${cs.status})`, codesignOut: text(cs), spctl: sp.status === 0 ? "accepted" : `rejected(exit ${sp.status})`, spctlOut: text(sp) };
    });
    for (const r of rows) log(`SEAL ${label}: ${r.app} codesign=${r.codesign} spctl=${r.spctl} | ${r.codesignOut} | ${r.spctlOut}`);
    return { label, ok: rows.length > 0 && rows.every(r => r.codesign === "valid"), rows };
}

function coreGuardLog() {
    try {
        return readFileSync(join(SUBLINE, "core-guard.log"), "utf8").trim().split("\n").slice(-20);
    } catch {
        return [];
    }
}

function launcherKind() {
    if (!MAC) return "n/a";
    if (!existsSync(LAUNCHER)) return "absent";
    const res = join(LAUNCHER, "Contents", "Resources");
    if (existsSync(join(res, "launcher.conf")) && !existsSync(join(res, "app.asar"))) {
        // Leftovers of a patched full app (an old helper reading a stray
        // _app.asar as a half-patched Discord) are named.
        const stray = ["_app.asar", "subline-patch.json"].filter(n => existsSync(join(res, n)));
        return stray.length ? `launcher(+${stray.join(",")})` : "launcher";
    }
    return `full(${asarKind(res)})`;
}

function appToml() {
    try {
        return /next\s*=\s*"([^"]+)"/.exec(readFileSync(join(USER_DATA, "install-state", "app.toml"), "utf8"))?.[1] ?? "?";
    } catch {
        return "-";
    }
}

/* ------------------------------------------------------------------------ *
 * Processes
 * ------------------------------------------------------------------------ */

/** Discord MAIN processes (no --type=), with exe path and start time (ms). */
function discordMains() {
    if (MAC) {
        const text = spawnSync("ps", ["-axo", "pid=,lstart=,command="], { encoding: "utf8" }).stdout ?? "";
        const mains = [];
        for (const line of text.split("\n")) {
            const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
            if (!m) continue;
            const exe = new RegExp(`^(.*?/${esc(APP)}/Contents/MacOS/${esc(MAC_EXE)})(\\s|$)`).exec(m[3]);
            if (!exe || / --type=/.test(m[3])) continue;
            mains.push({ pid: Number(m[1]), start: Date.parse(m[2]), exe: exe[1] });
        }
        return mains;
    }
    const ps = `Get-CimInstance Win32_Process -Filter \"Name='${WIN_EXE}'\" | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.CreationDate.ToUniversalTime().ToString('o'), $_.ExecutablePath, $_.CommandLine }`;
    const text = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 20_000 }).stdout ?? "";
    return text.split(/\r?\n/).filter(Boolean).map(l => {
        const [pid, created, exe, ...cmd] = l.split("|");
        return { pid: Number(pid), start: Date.parse(created), exe: exe ?? "", cmd: cmd.join("|") };
    }).filter(p => !/ --type=/.test(p.cmd ?? ""));
}

/** "0.0.425" for a main process running from a host folder, else null (the launcher, the old /Applications app). */
function hostVersionOfExe(exe) {
    const m = MAC ? new RegExp(`/app-(\\d+(?:\\.\\d+)*)/${esc(APP)}/Contents/MacOS/${esc(MAC_EXE)}$`).exec(exe)
        : new RegExp(`\\\\app-(\\d+(?:\\.\\d+)*)\\\\${esc(WIN_EXE)}$`, "i").exec(exe);
    return m ? m[1] : null;
}

function beacon() {
    try {
        const b = JSON.parse(readFileSync(BEACON, "utf8"));
        return { startedAt: b.startedAt ?? null, rendererAt: b.rendererAt ?? null, loadedAt: b.loadedAt ?? null, previous: b.previous ?? null };
    } catch {
        return null;
    }
}

/** Poll until launchProof says renderer, or the window for it has passed. */
async function awaitRenderer(startMs) {
    let proof = launchProof(beacon(), startMs);
    while (!proof.renderer && Date.now() <= startMs + RENDERER_WINDOW_MS + 5_000) {
        await sleep(1_000);
        proof = launchProof(beacon(), startMs);
    }
    return proof;
}

function macHostRecord() {
    try {
        return JSON.parse(readFileSync(join(SUBLINE, "mac-host-patch.json"), "utf8"));
    } catch {
        return null;
    }
}

let lastLine = "";
function poll() {
    const mains = discordMains();
    const b = beacon();
    const line = `hosts: ${hostState() || "none"} || launcher: ${launcherKind()} next=${MAC ? appToml() : "n/a"} || mains: ${mains.map(m => `${m.pid}@${hostVersionOfExe(m.exe) ?? m.exe.replace(HOME, "~")}`).join(",") || "none"} || beacon: started=${b?.startedAt ?? "-"} window=${b?.rendererAt ?? "-"}`;
    if (line !== lastLine) {
        lastLine = line;
        log("STATE " + line);
    }
    return { mains, beacon: b };
}

function startDiscord(label) {
    if (MAC) {
        const r = spawnSync("open", ["-a", LAUNCHER], { encoding: "utf8", timeout: 30_000 });
        log(`OPEN ${LAUNCHER} (${label}): exit ${r.status} ${(r.stderr ?? "").trim().slice(0, 200)}`);
        return;
    }
    const update = join(HOST_ROOT, "Update.exe");
    if (existsSync(update)) {
        spawn(update, ["--processStart", WIN_EXE], { detached: true, stdio: "ignore" }).unref();
        log(`START ${update} --processStart ${WIN_EXE} (${label})`);
        return;
    }
    const newest = hostDirs().filter(n => /^app-/.test(n)).sort((a, b) => cmp(a.slice(4), b.slice(4))).pop();
    const exe = newest ? join(HOST_ROOT, newest, WIN_EXE) : null;
    if (exe && existsSync(exe)) {
        spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
        log(`START ${exe} (${label}, no Update.exe)`);
    } else log(`START failed (${label}): no Update.exe and no app folder`);
}

async function quitDiscord(label) {
    log(`QUIT (${label}) mains: ${discordMains().map(m => m.pid).join(",") || "none"}`);
    if (MAC) {
        if (discordMains().length > 0) spawnSync("osascript", ["-e", `tell application "${CH.mac}" to quit`], { timeout: 20_000 });
        for (let i = 0; i < 30 && discordMains().length > 0; i++) await sleep(1_000);
        for (const m of discordMains()) try { process.kill(m.pid, "SIGTERM"); } catch { /* gone */ }
    } else {
        spawnSync("taskkill", ["/F", "/T", "/IM", WIN_EXE], { encoding: "utf8" });
        spawnSync("taskkill", ["/F", "/T", "/IM", "Update.exe"], { encoding: "utf8" });
    }
    for (let i = 0; i < 30 && discordMains().length > 0; i++) await sleep(1_000);
    await sleep(3_000);
    log(`QUIT done (${label}); mains left: ${discordMains().length}`);
}

/* ------------------------------------------------------------------------ *
 * The pinned manifest
 * ------------------------------------------------------------------------ */

async function measure(url) {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, status: res.status };
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of res.body) {
        hash.update(chunk);
        size += chunk.length;
    }
    return { ok: true, sha256: hash.digest("hex"), size };
}

async function pinOld(old) {
    const latest = await (await fetch(LATEST_URL)).json();
    log(`PIN latest is ${latest.full.host_version.join(".")}; pinning ${old}`);
    if (cmp(latest.full.host_version.join("."), old) <= 0) throw new Error(`The old host ${old} is not older than the latest ${latest.full.host_version.join(".")}: nothing to update to. Pick an older --old.`);
    const hostVersion = verParts(old);
    const fullUrl = `${CDN}/${PLATFORM}/${ARCH}/${old}/full.distro`;
    const names = Object.keys(latest.modules);
    const [full, ...mods] = await Promise.all([measure(fullUrl), ...names.map(name => {
        const mv = latest.modules[name].full.module_version;
        return measure(`${CDN}/${PLATFORM}/${ARCH}/${old}/${name}/${mv}/full.distro`).then(r => ({ name, mv, r }));
    })]);
    if (!full.ok) throw new Error(`The old host package is not on Discord's CDN: ${fullUrl} -> ${full.status}`);
    const modules = {};
    const dropped = [];
    for (const { name, mv, r } of mods) {
        if (!r.ok) {
            dropped.push(`${name}(${r.status})`);
            continue;
        }
        modules[name] = {
            full: { host_version: hostVersion, module_version: mv, package_sha256: r.sha256, package_size: r.size, url: `${CDN}/${PLATFORM}/${ARCH}/${old}/${name}/${mv}/full.distro` },
            deltas: []
        };
    }
    const required = (latest.required_modules ?? []).filter(n => modules[n] !== undefined);
    const missingRequired = (latest.required_modules ?? []).filter(n => modules[n] === undefined);
    if (missingRequired.length > 0) throw new Error(`Required modules missing for ${old}: ${missingRequired.join(",")}`);
    const manifest = {
        full: { host_version: hostVersion, package_sha256: full.sha256, package_size: full.size, url: fullUrl },
        deltas: [],
        modules,
        required_modules: required,
        metadata_version: latest.metadata_version ?? null,
        required_update: false
    };
    mkdirSync(USER_DATA, { recursive: true });
    writeFileSync(join(USER_DATA, "pinned_update.json"), JSON.stringify(manifest));
    setDiscordSetting("USE_PINNED_UPDATE_MANIFEST", true);
    log(`PIN written: host ${old} ${full.size}b, ${Object.keys(modules).length} modules${dropped.length ? `, dropped ${dropped.join(" ")}` : ""}`);
    return latest.full.host_version.join(".");
}

/** --old auto: the host before the newest (the newest manifest's delta source). */
async function resolveOld(value) {
    if (value !== "auto") return value;
    const latest = await (await fetch(LATEST_URL)).json();
    const from = (latest.deltas ?? []).map(d => d.host_version.join(".")).sort(cmp).pop();
    if (!from) throw new Error(`--old auto: Discord's ${CHANNEL} manifest has no delta, so no previous host is named`);
    log(`OLD auto: ${CHANNEL} latest ${latest.full.host_version.join(".")}, previous ${from}`);
    return from;
}

/** --base auto (macOS): the newest DMG OLDER than old, at most 6 steps back. */
async function resolveBase(value, old) {
    if (!MAC || value === "none" || value === undefined) return old;
    if (value !== "auto") return value;
    const parts = verParts(old);
    for (let step = 1; step <= 6 && parts[parts.length - 1] - step >= 0; step++) {
        const v = [...parts.slice(0, -1), parts[parts.length - 1] - step].join(".");
        const res = await fetch(`${CDN}/osx/universal/${v}/${CH.file}.dmg`, { method: "HEAD" });
        if (res.ok) {
            log(`BASE auto: ${v} (a DMG older than ${old})`);
            return v;
        }
    }
    log(`BASE auto: no DMG older than ${old} within 6 versions; installing ${old} itself`);
    return old;
}

function setDiscordSetting(key, value) {
    const path = join(USER_DATA, "settings.json");
    let settings = {};
    try {
        settings = JSON.parse(readFileSync(path, "utf8"));
    } catch { /* none yet */ }
    if (value === undefined) delete settings[key];
    else settings[key] = value;
    mkdirSync(USER_DATA, { recursive: true });
    writeFileSync(path, JSON.stringify(settings, null, 2));
}

function unpin() {
    setDiscordSetting("USE_PINNED_UPDATE_MANIFEST", undefined);
    rmSync(join(USER_DATA, "pinned_update.json"), { force: true });
    log("UNPIN done");
}

/* ------------------------------------------------------------------------ *
 * Steps
 * ------------------------------------------------------------------------ */

function updaterLogTail() {
    try {
        const dir = join(USER_DATA, "logs");
        const file = readdirSync(dir).filter(n => /updater.*CURRENT/i.test(n)).map(n => join(dir, n))[0];
        return file ? readFileSync(file, "utf8") : "";
    } catch {
        return "";
    }
}

async function installOld(old, waitS, base = old) {
    if (MAC) {
        const dmg = join(out, "..", "old.dmg");
        execFileSync("curl", ["-fsSL", "--retry", "3", "-o", dmg, `${CDN}/osx/universal/${base}/${CH.file}.dmg`]);
        const mnt = join(out, "..", "dmg");
        execFileSync("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mnt, dmg], { stdio: "ignore" });
        if (!existsSync(join(mnt, APP))) throw new Error(`The ${base} DMG has no ${APP}: ${readdirSync(mnt).join(", ")}`);
        execFileSync("ditto", [join(mnt, APP), LAUNCHER]);
        spawnSync("hdiutil", ["detach", mnt]);
        const exe = spawnSync("plutil", ["-extract", "CFBundleExecutable", "raw", join(LAUNCHER, "Contents", "Info.plist")], { encoding: "utf8" }).stdout?.trim();
        if (exe) MAC_EXE = exe;
        log(`OLD executable name: ${MAC_EXE}`);
        log(`OLD installed ${base}${base === old ? "" : ` (Discord's updater takes it to the pinned ${old})`} into ${LAUNCHER}: ${launcherKind()}`);
        startDiscord("first start, pinned");
    } else {
        const setup = join(out, "..", `${CH.file}Setup.exe`);
        execFileSync("curl.exe", ["-fsSL", "--retry", "3", "-o", setup, `${CDN}/win/x64/${old}/${CH.file}Setup.exe`]);
        spawn(setup, ["--silent"], { detached: true, stdio: "ignore" }).unref();
        log(`OLD setup ${old} started (--silent)`);
    }
    const t0 = Date.now();
    let started = false;
    for (; ;) {
        const { mains } = poll();
        const el = (Date.now() - t0) / 1000;
        if (WIN && !started && el > 60 && mains.length === 0) {
            started = true;
            startDiscord("first start after setup");
        }
        const done = /Update to latest complete/.test(updaterLogTail());
        // macOS: a DMG install runs the full app in /Applications until Discord's
        // 0.0.425 launcher takes over (run 47250629060 waited 300 s for app-<old>).
        // Two steps (--base older): Discord's updater has installed app-<old> and
        // removed app-<base>. It relaunches through /Applications (still the full
        // app until that quits), so the running path does not tell; the quit
        // below makes /Applications the launcher (host watch run 47299978543
        // waited 300 s for a main in app-<old> that never came).
        const onOld = base === old
            ? mains.some(m => hostVersionOfExe(m.exe) === old || (MAC && m.exe.startsWith("/Applications/")))
            : mains.length > 0 && hostDirs().includes(`app-${old}`) && !hostDirs().includes(`app-${base}`);
        if (done && onOld && el > 30) {
            lastInstallClean = true;
            break;
        }
        if (el > waitS) {
            lastInstallClean = false;
            log(`OLD first start: timeout after ${waitS}s (updater done=${done}, on ${old}=${onOld})`);
            break;
        }
        await sleep(1_000);
    }
    await sleep(15_000);
    poll();
    await quitDiscord("after first start");
    return poll();
}

async function installSubline(modSrc, old) {
    const { locate, patch, modInstall } = await product();
    const modDir = join(SUBLINE, "mod");
    const installed = modInstall.installModBundle({ sourceDir: modSrc, destDir: modDir });
    if (!installed.ok) throw new Error(`installModBundle: ${installed.error.code} ${installed.error.message}`);
    const found = locate.locateDiscordInstalls({ branches: [CHANNEL], onIgnoredError: d => log(`LOCATE ignored ${JSON.stringify(d)}`) });
    if (!found.ok) throw new Error(`locate: ${found.error.code} ${found.error.message}`);
    const install = found.value.find(i => i.rootPath.includes(`app-${old}`)) ?? found.value[0];
    const r = patch.patchInstall(install, { modBundleDir: modDir, productVersion: "0.2.15" });
    if (!r.ok) throw new Error(`patchInstall ${install.rootPath}: ${r.error.code} ${r.error.message}`);
    log(`SUBLINE patched ${install.rootPath} (Discord ${r.value.discordVersion}, ${r.value.previousState} -> ${install.target === "core" ? `desktop_core ${install.resourcesPath}` : "stub"})`);
    if (MAC) {
        // As the installer does (main/ports.ts installHelperFor -> ensureCoreGuardFor): the core guard agent.
        const { coreGuard } = await product();
        const helperPorts = await import(pathToFileURL(join(dist, "helper/ports.js")).href);
        const branch = coreGuard.branchDirOfCore(install.resourcesPath);
        const g = await coreGuard.ensureCoreGuard({ loaderPath: join(modDir, "patcher.js"), branchDirs: branch ? [branch] : [], uid: process.getuid(), launchctl: helperPorts.createLaunchctl(), platform: "darwin" });
        log(`SUBLINE core guard: ${g.ok ? JSON.stringify(g.value) : g.error.code + " " + g.error.message}`);
    }
    mkdirSync(VENCORD_SETTINGS, { recursive: true });
    writeFileSync(join(VENCORD_SETTINGS, "settings.json"), JSON.stringify({ plugins: { VcTranslate: { enabled: true, targetLang: "en" } } }) + "\n");
    // A beacon from an old load: the mod's main process stamps startedAt into
    // an EXISTING beacon at every Discord start (native.ts), with no login.
    writeFileSync(BEACON, JSON.stringify({ format: 2, product: "subline", pluginVersion: "0.2.15", buildId: "f894b615fa154384", loadedAt: "2026-01-01T00:00:00.000Z" }) + "\n");
    const hosts = MAC ? "/etc/hosts" : "C:\\Windows\\System32\\drivers\\etc\\hosts";
    try {
        appendFileSync(hosts, "\n127.0.0.1 relay.subline.page\n127.0.0.1 subline.page\n");
    } catch (e) {
        if (MAC) spawnSync("sudo", ["sh", "-c", `printf '127.0.0.1 relay.subline.page\\n127.0.0.1 subline.page\\n' >> /etc/hosts`]);
        else log(`HOSTS not written: ${e?.code}`);
    }
    return install;
}

async function update(old, waitS) {
    const verdict = { updateStartedAt: iso(), newHosts: [], firstNew: null, launchesNew: 0, hostDirSeenAt: null };
    startDiscord("cold start (the update)");
    const t0 = Date.now();
    const seenNew = new Map();
    let firstSeenState = null;
    for (; ;) {
        const { mains } = poll();
        const el = (Date.now() - t0) / 1000;
        if (verdict.hostDirSeenAt === null && hostDirs().some(n => /^app-/.test(n) && cmp(n.slice(4), old) > 0)) {
            verdict.hostDirSeenAt = iso();
            log("NEW host folder seen");
        }
        for (const m of mains) {
            const v = hostVersionOfExe(m.exe);
            if (v === null || cmp(v, old) <= 0 || seenNew.has(m.pid)) continue;
            seenNew.set(m.pid, { pid: m.pid, version: v, start: m.start, seenAt: Date.now() });
            if (firstSeenState === null) {
                firstSeenState = hostState();
                log(`NEW host main ${m.pid} (${v}) started ${new Date(m.start).toISOString()}; hosts then: ${firstSeenState}`);
            }
        }
        const firstNew = [...seenNew.values()].sort((a, b) => a.start - b.start || a.pid - b.pid)[0];
        if (firstNew && Date.now() - firstNew.seenAt > 60_000) break;
        if (el > waitS) {
            log(`UPDATE: timeout after ${waitS}s`);
            break;
        }
        await sleep(WIN ? 1_000 : 250);
    }
    const all = [...seenNew.values()].sort((a, b) => a.start - b.start || a.pid - b.pid);
    verdict.newHosts = all.map(x => ({ pid: x.pid, version: x.version, start: new Date(x.start).toISOString() }));
    verdict.firstNew = verdict.newHosts[0] ?? null;
    verdict.launchesNew = all.length;
    verdict.hostsWhenFirstNewSeen = firstSeenState;
    return verdict;
}

/** macOS: quit, start through the launcher, and see Subline load in the new process. */
async function launcherRestart(old) {
    await quitDiscord("before the launcher restart");
    const before = Date.now();
    startDiscord("launcher restart");
    let seen = null;
    for (const t0 = Date.now(); Date.now() - t0 < 120_000 + RENDERER_WINDOW_MS;) {
        const p = poll();
        const m = p.mains.find(x => {
            const v = hostVersionOfExe(x.exe);
            return v !== null && cmp(v, old) > 0 && x.start >= before - 2_000;
        });
        if (m) {
            seen = m;
            // Subline in the main process AND in its window (launchProof).
            const proof = launchProof(p.beacon, m.start);
            if (proof.main && proof.renderer) {
                await sleep(10_000);
                const up = poll().mains.some(x => x.pid === m.pid);
                log(`LAUNCHER RESTART: main ${m.pid} loaded Subline (beacon ${proof.startedAt}, window ${proof.rendererAt}); still up after 10 s: ${up}`);
                return { ok: up, pid: m.pid, start: new Date(m.start).toISOString(), beacon: proof.startedAt, rendererAt: proof.rendererAt, upAfter10s: up };
            }
            if (!proof.renderer && Date.now() > m.start + RENDERER_WINDOW_MS) break;
        }
        await sleep(1_000);
    }
    const last = seen ? launchProof(poll().beacon, seen.start) : null;
    log(`LAUNCHER RESTART: no Subline in a new main's window (main seen: ${seen?.pid ?? "none"}; main-process start ${last?.startedAt ?? "-"}; window ${last?.rendererAt ?? "-"})`);
    return { ok: false, pid: seen?.pid ?? null, start: seen ? new Date(seen.start).toISOString() : null, beacon: poll().beacon?.startedAt ?? null, mainOnly: Boolean(last?.main && !last.renderer) };
}

/* ------------------------------------------------------------------------ *
 * THE GUARD (--guard on, 0.2.15): the background helper's own run, with the
 * product's real ports, must put Subline back after (a) a Discord update that
 * left the new host without Subline and (b) Discord deleted and installed
 * fresh. Each is then judged by a real start: Subline loads in it.
 * ------------------------------------------------------------------------ */

/**
 * The helper as a real install has it: the LaunchAgent (macOS) or the
 * scheduled task (Windows), written and registered by the installer's own
 * code (installLaunchAgent / installScheduledTask). Its program is this
 * runner's node with a small shim that calls the product's runHelperOnce
 * with the product's real ports (createHelperPorts), because CI builds no
 * Subline.app/.exe; everything after the program path is the real thing.
 * launchd / Task Scheduler start it, not this script (case 12).
 */
const SHIM = () => join(out, "ci-helper.mjs");
const RESULTS = () => join(out, "guard-runs.jsonl");

function writeShim() {
    writeFileSync(SHIM(), `import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [dist, results] = process.argv.slice(2).filter(a => a !== "--helper");
const at = new Date().toISOString();
const lines = [];
const line = level => (event, fields) => lines.push((level + " " + event + " " + JSON.stringify(fields ?? {})).slice(0, 400));
try {
    const load = rel => import(pathToFileURL(join(dist, rel)).href);
    const [{ createHelperPorts }, { runHelperOnce }, { hash16 }] = await Promise.all([load("helper/ports.js"), load("helper/helper.js"), load("helper/guardPorts.js")]);
    const ports = createHelperPorts({ productVersion: "0.2.15", log: { info: line("info"), warn: line("warn"), error: line("error") }, releaseManifestUrl: null });
    const reports = [];
    ports.guard = { send: async r => { reports.push(r); return true; }, installHash: () => null, randomId: () => "c".repeat(32), hash16, appPresent: () => true, runningFromCopy: () => false };
    const report = await runHelperOnce(ports);
    appendFileSync(results, JSON.stringify({ at, end: new Date().toISOString(), startedBy: process.env.XPC_SERVICE_NAME || null, ppid: process.ppid,
        repatched: report.repatched ?? [], uninstalled: report.uninstalled === true, guard: reports.at(-1) ?? null,
        decisions: (report.decisions ?? []).slice(-40).map(d => (d.outcome + ": " + d.reason).slice(0, 220)), log: lines.slice(-60) }) + "\\n");
} catch (e) {
    appendFileSync(results, JSON.stringify({ at, error: String(e && e.stack || e).slice(0, 1500), log: lines.slice(-60) }) + "\\n");
}
`);
}

function guardRuns() {
    try {
        return readFileSync(RESULTS(), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
    } catch {
        return [];
    }
}

async function registerHelper(installs) {
    const load = rel => import(pathToFileURL(join(dist, rel)).href);
    const ports = await load("helper/ports.js");
    const args = [SHIM(), dist, RESULTS(), "--helper"];
    if (MAC) {
        const la = await load("helper/launchAgent.js");
        const spec = { label: la.HELPER_LABEL, programArguments: [process.execPath, ...args], intervalSeconds: 300,
            watchPaths: la.launchAgentWatchPaths(installs.map(i => i.resourcesPath)), runAtLoad: true };
        const r = await la.installLaunchAgent({ plistPath: la.launchAgentPlistPath(HOME), spec, uid: process.getuid(), launchctl: ports.createLaunchctl() });
        log(`GUARD helper registered (LaunchAgent): ${r.ok ? JSON.stringify(r.value) : r.error.code + " " + r.error.message}`);
        return r.ok;
    }
    const st = await load("helper/scheduledTask.js");
    const spec = { name: st.HELPER_TASK_NAME, executablePath: process.execPath, arguments: args, intervalSeconds: 300, runAtLogon: true, author: "Subline" };
    const r = await st.installScheduledTask({ spec, workDir: SUBLINE, schtasks: ports.createSchtasks() });
    log(`GUARD helper registered (scheduled task): ${r.ok ? JSON.stringify(r.value) : r.error.code + " " + r.error.message}`);
    if (r.ok) {
        // Task Scheduler starts it now, as the mod's "run it now" does.
        const run = spawnSync("schtasks", ["/Run", "/TN", st.HELPER_TASK_NAME], { encoding: "utf8" });
        log(`GUARD schtasks /Run: exit ${run.status} ${(run.stdout + run.stderr).trim().slice(0, 200)}`);
    }
    return r.ok;
}

function unregisterHelper() {
    if (MAC) {
        spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/com.subline.helper`]);
        rmSync(join(HOME, "Library", "LaunchAgents", "com.subline.helper.plist"), { force: true });
    } else {
        spawnSync("schtasks", ["/Delete", "/TN", "\\Subline\\Helper", "/F"]);
    }
    log("GUARD helper unregistered");
}

/** Wait for a helper run (started by launchd / Task Scheduler) that leaves a Discord patched. */
async function guardRun(label, installs, kick) {
    const seen = guardRuns().length;
    if (!await registerHelper(installs)) return { runs: [], registered: false };
    for (const t0 = Date.now(); Date.now() - t0 < 12 * 60_000;) {
        await sleep(5_000);
        const runs = guardRuns().slice(seen);
        let patched = false;
        for (const i of installs) if ((await inspectKind(i)) === "patched-by-us") patched = true;
        if (runs.length > 0 && patched) {
            await sleep(3_000);
            break;
        }
        // A run that changed nothing: let the system start the next one (macOS: kickstart, like the mod's "run it now").
        if (runs.length > 0 && kick && MAC && Date.now() - t0 > 60_000 && Date.now() - t0 < 70_000) {
            spawnSync("launchctl", ["kickstart", `gui/${process.getuid()}/com.subline.helper`]);
            log("GUARD kickstart");
        }
    }
    const runs = guardRuns().slice(seen);
    for (const r of runs) log(`GUARD ${label}: run ${r.at} started by ${r.startedBy ?? "ppid " + r.ppid}: repatched ${JSON.stringify(r.repatched)} uninstalled ${r.uninstalled} guard ${JSON.stringify(r.guard)}${r.error ? " ERROR " + r.error.slice(0, 300) : ""}`);
    unregisterHelper();
    return { runs, registered: true };
}

function kinds() {
    return product().then(({ locate }) => {
        const found = locate.locateDiscordInstalls({ branches: [CHANNEL] });
        if (!found.ok) return { installs: [], text: found.error.code };
        return { installs: found.value, text: found.value.map(i => i.rootPath.replace(HOME, "~")).join(",") };
    });
}

async function inspectKind(install) {
    const st = await import(pathToFileURL(join(dist, "patcher/state.js")).href);
    const r = st.inspectInstall(install);
    return r.ok ? r.value.kind : r.error.code;
}

/** Start Discord and see Subline load in a main process started after now; still up 10 s later. */
async function startAndSee(label) {
    const before = Date.now();
    startDiscord(label);
    for (const t0 = Date.now(); Date.now() - t0 < 150_000 + RENDERER_WINDOW_MS;) {
        const p = poll();
        const m = p.mains.find(x => x.start >= before - 2_000);
        // Subline in the main process AND in its window (launchProof).
        const proof = m ? launchProof(p.beacon, m.start) : null;
        if (m && proof.main && proof.renderer) {
            await sleep(10_000);
            const up = poll().mains.some(x => x.pid === m.pid);
            log(`GUARD ${label}: main ${m.pid} loaded Subline (beacon ${proof.startedAt}, window ${proof.rendererAt}); up after 10 s: ${up}`);
            return { ok: up, pid: m.pid, beacon: proof.startedAt, rendererAt: proof.rendererAt };
        }
        await sleep(1_000);
    }
    log(`GUARD ${label}: no Subline in a new start's window within ${(150_000 + RENDERER_WINDOW_MS) / 1000} s`);
    return { ok: false };
}

async function guardChecks(latest, older) {
    const out = { wiped: null, fresh: null };
    const { patch } = await product();
    // (a) WIPED: the new host without Subline, as after an update the mod could not carry.
    try {
        await quitDiscord("guard: before the wipe");
        const { installs, text } = await kinds();
        log(`GUARD wiped: installs ${text}`);
        const before = [];
        for (const i of installs) {
            if ((await inspectKind(i)) === "patched-by-us") { const u = patch.unpatchInstall(i); log(`GUARD wiped: unpatch ${i.rootPath} -> ${u.ok ? "ok" : u.error.code}`); }
            before.push(await inspectKind(i));
        }
        writeShim();
        const run = await guardRun("wiped", installs, true);
        const after = [];
        for (const i of installs) after.push(await inspectKind(i));
        const seen = after.includes("patched-by-us") ? await startAndSee("guard: start after the repair") : { ok: false };
        out.wiped = { before, after, registered: run.registered, runs: run.runs.map(r => ({ at: r.at, by: r.startedBy, repatched: r.repatched.length, uninstalled: r.uninstalled, state: r.guard?.state ?? null, error: r.error ? r.error.slice(0, 200) : null })), start: seen, ok: run.registered && run.runs.some(r => r.repatched.length > 0 && !r.uninstalled) && before.every(k => k !== "patched-by-us") && after.includes("patched-by-us") && seen.ok };
    } catch (e) {
        out.wiped = { ok: false, error: String(e?.message ?? e).slice(0, 300) };
    }
    // (b) FRESH: Discord deleted and installed again from Discord's own installer.
    try {
        await quitDiscord("guard: before the fresh install");
        if (MAC) rmSync(LAUNCHER, { recursive: true, force: true });
        else rmSync(HOST_ROOT, { recursive: true, force: true });
        rmSync(USER_DATA, { recursive: true, force: true });
        log("GUARD fresh: Discord removed");
        await installOld(latest, Number(opt("first-wait-s", "300")));
        // Windows, runs 48684773509 and 48687884506: a fresh install from the
        // newest setup (1.0.9273) stalled in Discord's OWN updater before
        // Subline was added ("InconsistentInstallerState: Attempt to install
        // host that is currently running"); the splash never left
        // "checking-for-updates", so no window could ever prove Subline. That is
        // Discord, not us: install fresh again from the older setup, which then
        // updates itself as a user's would. A clean Discord that still cannot
        // finish its own start leaves this check FAIL (nothing to judge).
        if (WIN && lastInstallClean === false && older && older !== latest) {
            out.freshRetry = `Discord's own first start of a fresh ${latest} did not finish without Subline; installed fresh from the ${older} setup instead`;
            log(`GUARD fresh: ${out.freshRetry}`);
            await quitDiscord("guard: before the second fresh install");
            rmSync(HOST_ROOT, { recursive: true, force: true });
            rmSync(USER_DATA, { recursive: true, force: true });
            await installOld(older, Number(opt("first-wait-s", "300")));
        }
        const cleanStart = lastInstallClean;
        const { installs, text } = await kinds();
        const before = [];
        for (const i of installs) before.push(await inspectKind(i));
        log(`GUARD fresh: installs ${text} kinds ${before.join(",")}`);
        const run = await guardRun("fresh", installs, true);
        const after = [];
        for (const i of installs) after.push(await inspectKind(i));
        const seen = after.includes("patched-by-us") ? await startAndSee("guard: start after the fresh install") : { ok: false };
        out.fresh = { before, after, cleanStart, registered: run.registered, runs: run.runs.map(r => ({ at: r.at, by: r.startedBy, repatched: r.repatched.length, uninstalled: r.uninstalled, state: r.guard?.state ?? null, error: r.error ? r.error.slice(0, 200) : null })), start: seen, ok: run.registered && run.runs.some(r => r.repatched.length > 0 && !r.uninstalled) && installs.length > 0 && before.every(k => k !== "patched-by-us") && after.includes("patched-by-us") && seen.ok };
    } catch (e) {
        out.fresh = { ok: false, error: String(e?.message ?? e).slice(0, 300) };
    }
    out.result = out.wiped?.ok && out.fresh?.ok ? "PASS" : "FAIL";
    return out;
}

async function run() {
    dist = resolve(opt("dist"));
    const modSrc = resolve(opt("mod"));
    mkdirSync(out, { recursive: true });
    timeline = join(out, "timeline.txt");
    ({ stub: stubModule, core: coreModule } = await product());
    const verdict = { platform: process.platform, channel: CHANNEL, old: opt("old", MAC ? "0.0.424" : "1.0.9270"), base: null, expectNew: opt("expect-new", null), result: "CRASHED", notes: [] };
    const save = () => writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict, null, 2));
    let old = verdict.old;
    try {
        old = verdict.old = await resolveOld(verdict.old);
        const base = verdict.base = await resolveBase(opt("base", "none"), old);
        verdict.latestAtPin = await pinOld(old);
        if (verdict.expectNew && verdict.latestAtPin !== verdict.expectNew) verdict.notes.push(`Discord's newest ${CHANNEL} host is ${verdict.latestAtPin} now, not ${verdict.expectNew}`);
        await installOld(old, Number(opt("first-wait-s", "300")), base);
        verdict.afterFirstStart = { hosts: hostState(), launcher: launcherKind(), next: MAC ? appToml() : null };
        const oldRunning = hostDirs().includes(`app-${old}`);
        if (!oldRunning) verdict.notes.push(`no app-${old} folder after the first start: ${hostState()}`);
        const tooNew = hostDirs().filter(n => /^app-/.test(n) && cmp(n.slice(4), old) > 0);
        if (tooNew.length > 0) {
            // The pin did not hold: Discord is already on the newer host, so this run cannot see an update.
            verdict.result = "SETUP-FAILED";
            verdict.notes.push(`already updated before Subline was installed: ${tooNew.join(",")}`);
            throw new Error("setup: Discord updated during the pinned first start");
        }
        const install = await installSubline(modSrc, old);
        if (opt("guard", "off") === "on") {
            // As the installer does: the helper's memory knows this Discord is Subline's.
            const state = await import(pathToFileURL(join(dist, "helper/state.js")).href);
            state.seedHelperMemory(SUBLINE, install.stableId, { discordVersion: old, buildId: null, patchedAt: Date.now() });
        }
        // What the update starts from: macOS "launcher" (Discord's launcher layout) or "classic" (a full app in /Applications).
        verdict.fromLayout = MAC ? (launcherKind().startsWith("launcher") ? "launcher" : "classic") : "squirrel";
        verdict.patched = { root: install.rootPath, target: install.target ?? "asar", resources: install.resourcesPath, hosts: hostState() };
        if (MAC) verdict.sealAfterInstall = sealCheck("after Subline was installed");
        unpin();
        save();
        Object.assign(verdict, await update(old, Number(opt("update-wait-s", "420"))));
        const end = poll();
        const b = end.beacon;
        verdict.end = { hosts: hostState(), launcher: launcherKind(), next: MAC ? appToml() : null, mains: end.mains.map(m => ({ pid: m.pid, exe: m.exe, start: new Date(m.start).toISOString() })), beacon: b, macHostPatch: MAC ? macHostRecord() : null, coreGuardLog: MAC ? coreGuardLog() : null };
        if (MAC) verdict.sealAfterFirstStart = sealCheck("after the first start of the new Discord");
        const first = verdict.firstNew;
        const updated = first !== null;
        let inFirst = false;
        if (updated) {
            // ps lstart has 1 s resolution; the mod loads within seconds of the
            // start. A later launch overwrote startedAt: the first launch's
            // stamp is kept as previous (launchProof reads both).
            const f = Date.parse(first.start);
            let proof = launchProof(b, f);
            // The window may still be loading discord.com: wait for it, within RENDERER_WINDOW_MS.
            if (proof.main && !proof.renderer) {
                proof = await awaitRenderer(f);
                verdict.end.beacon = beacon();
            }
            verdict.firstStartProof = proof;
            verdict.sublineInFirstMain = proof.main;
            verdict.sublineInFirstWindow = proof.renderer;
            // BOTH: the main process started Subline AND Subline's code ran in
            // the window. Main only is the field bug of 2026-12-11.
            inFirst = proof.main && proof.renderer;
            if (proof.main && !proof.renderer) {
                verdict.notes.push("Subline started in the first new main process (startedAt) but never ran in its window (no rendererAt): Discord started without Subline (an old patcher.js, as on 2026-12-11, does exactly this)");
            }
        }
        const up = end.mains.some(m => {
            const v = hostVersionOfExe(m.exe);
            return v !== null && cmp(v, old) > 0;
        });
        verdict.toLayout = MAC ? (String(verdict.end.launcher).startsWith("launcher") ? "launcher" : "classic") : "squirrel";
        verdict.path = `${verdict.fromLayout}->${verdict.toLayout}`;
        verdict.updated = updated;
        verdict.sublineInFirstStart = inFirst;
        verdict.discordUpAtEnd = up;
        verdict.result = updated && inFirst && up ? "PASS" : !updated ? "NO-UPDATE" : "FAIL";
        // macOS: no Discord .app may have been changed by Subline (a broken seal is "damaged" to Gatekeeper on a real Mac).
        verdict.sealsValid = MAC ? Boolean(verdict.sealAfterInstall?.ok && verdict.sealAfterFirstStart?.ok) : null;
        if (MAC && !verdict.sealsValid) {
            verdict.notes.push("a Discord .app failed codesign --verify --deep --strict");
            if (verdict.result === "PASS") verdict.result = "FAIL";
        }
        if (MAC && verdict.result === "PASS") {
            // Discord's launcher starting the patched app again, as every later
            // start does: quit, open /Applications/Discord.app, Subline must load.
            verdict.launcherRestart = await launcherRestart(old);
            if (!verdict.launcherRestart.ok) verdict.result = "FAIL";
            verdict.sealAfterRestart = sealCheck("after the launcher restart");
            if (!verdict.sealAfterRestart.ok) verdict.result = "FAIL";
        }
        // The guard runs whatever the first start did: it is the net under it.
        if (opt("guard", "off") === "on") {
            if (MAC) {
                // The guard checks judge the HELPER's repair; the core guard agent
                // would otherwise give the wiped and the fresh Discord Subline first.
                const { coreGuard } = await product();
                const helperPorts = await import(pathToFileURL(join(dist, "helper/ports.js")).href);
                const removed = await coreGuard.removeCoreGuard({ uid: process.getuid(), launchctl: helperPorts.createLaunchctl() });
                log(`GUARD core guard removed for the helper checks: ${removed.ok ? removed.value : removed.error.code}`);
            }
            if (updated) verdict.guard = await guardChecks(first.version, old);
            else verdict.guard = { result: "NOT-RUN", why: "no update happened" };
            verdict.guardResult = verdict.guard.result;
            if (MAC) {
                verdict.sealAfterGuard = sealCheck("after the guard checks");
                if (!verdict.sealAfterGuard.ok && verdict.guardResult === "PASS") verdict.guardResult = "FAIL";
            }
        }
    } catch (e) {
        if (verdict.result !== "SETUP-FAILED") verdict.result = "CRASHED";
        verdict.error = String(e?.stack ?? e).slice(0, 2000);
        log(`CRASH ${verdict.error}`);
    }
    save();
    const lines = [
        `**${verdict.result}** — ${process.platform} ${CHANNEL}: Discord ${old} → ${verdict.firstNew?.version ?? "?"}${verdict.path ? ` (${verdict.path})` : ""}${verdict.base && verdict.base !== old ? `, installed from ${verdict.base}` : ""}`,
        "",
        `- update happened (a main process ran from a newer app folder): ${verdict.updated ?? "-"}`,
        `- Subline in the FIRST start of the new Discord: ${verdict.sublineInFirstStart ?? "-"} (main process: ${verdict.sublineInFirstMain ?? "-"}, window: ${verdict.sublineInFirstWindow ?? "-"}; first new main ${verdict.firstNew?.pid ?? "-"} started ${verdict.firstNew?.start ?? "-"}; startedAt ${verdict.firstStartProof?.startedAt ?? verdict.end?.beacon?.startedAt ?? "-"}; rendererAt ${verdict.firstStartProof?.rendererAt ?? "-"})`,
        `- launches of the new Discord seen: ${verdict.launchesNew ?? "-"}; Discord up at the end: ${verdict.discordUpAtEnd ?? "-"}`,
        `- new host folder seen at ${verdict.hostDirSeenAt ?? "-"}; hosts when the first new main was seen: ${verdict.hostsWhenFirstNewSeen ?? "-"}`,
        `- end: ${verdict.end?.hosts ?? "-"} launcher=${verdict.end?.launcher ?? "-"} next=${verdict.end?.next ?? "-"}`,
        MAC ? `- mod host patch record: ${JSON.stringify(verdict.end?.macHostPatch ?? null).slice(0, 600)}` : "",
        MAC ? `- core guard log: ${JSON.stringify(verdict.end?.coreGuardLog ?? null).slice(0, 600)}` : "",
        MAC ? `- seals (codesign --verify --deep --strict; spctl recorded): ${["sealAfterInstall", "sealAfterFirstStart", "sealAfterRestart", "sealAfterGuard"].map(k => verdict[k] ? `${verdict[k].label}: ${verdict[k].ok ? "ALL VALID" : "INVALID"} [${verdict[k].rows.map(r => `${r.app.split("/").slice(-3).join("/")} ${r.codesign}/${r.spctl}`).join("; ")}]` : "").filter(Boolean).join(" | ")}` : "",
        MAC ? `- launcher restart (quit, open the launcher, Subline loads): ${JSON.stringify(verdict.launcherRestart ?? null)}` : "",
        verdict.guard ? `- guard: ${verdict.guardResult} (wiped: ${JSON.stringify(verdict.guard.wiped ?? null).slice(0, 300)}; fresh: ${JSON.stringify(verdict.guard.fresh ?? null).slice(0, 300)})` : "",
        verdict.notes.length ? `- notes: ${verdict.notes.join("; ")}` : "",
        verdict.error ? `- error: ${verdict.error.split("\n")[0]}` : ""
    ].filter(Boolean);
    writeFileSync(join(out, "summary.md"), lines.join("\n") + "\n");
    console.log(lines.join("\n"));
    // Discord's own logs, for the artifact.
    try {
        const logs = join(USER_DATA, "logs");
        mkdirSync(join(out, "discord-logs"), { recursive: true });
        for (const n of readdirSync(logs)) {
            const p = join(logs, n);
            if (statSync(p).isFile() && statSync(p).size < 8_000_000) copyFileSync(p, join(out, "discord-logs", n));
        }
    } catch { /* none */ }
}

const command = argv[0];
if (command === "run") await run();
else {
    console.error("usage: discordFirstStart.mjs run --dist <dir> --mod <dir> --out <dir> [--old <version>]");
    process.exit(2);
}
