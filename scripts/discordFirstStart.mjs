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
 * --case (each host check runs every case, each on its own runner):
 *   cold     the steps above: the update is found at a cold start, by the splash.
 *   running  Discord is RUNNING on the old host with Subline when Discord
 *            publishes the new host (the field miss of 1.0.9275, 2026-12-21):
 *            Discord's own update endpoint setting (NEW_UPDATE_ENDPOINT, read
 *            by app_bootstrap) points at a local endpoint that says "the old
 *            host is the newest" (scripts/discordUpdateEndpoint.mjs), so the old
 *            Discord starts and stays; Subline must run in it. Then the endpoint
 *            passes Discord's real answers through, and the running Discord is
 *            asked, over the DevTools port, exactly what its web client asks
 *            (scripts/discordCdp.mjs): CHECK_FOR_UPDATES (the native updater
 *            installs the new host in the background and emits "host-updated"),
 *            then QUIT_AND_INSTALL ("restart to update": Discord's own
 *            quitAndInstallUpdates relaunches into the new host and quits).
 *   tray     as running, but after the background update Discord keeps running
 *            (--tray-wait-s, default 330 s, so every periodic hook of Subline
 *            and the helper had its turn), then quits as the tray's Quit does
 *            (app.quit(): DevTools Browser.close, else the window's close with
 *            MINIMIZE_TO_TRAY off; macOS: the app's Quit), and the user starts
 *            Discord again the way their shortcut does.
 *   killed   as tray, but Discord is killed right after the background update
 *            (a shutdown or a crash: no before-quit, no will-quit), then started
 *            the way the user's shortcut does.
 *   In every case the real product is installed as a user has it, the helper
 *   (scheduled task / LaunchAgent) included, and the same PASS rule as above
 *   judges the FIRST start of the new host.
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

import { cdpBrowserClose, cdpEvaluate, cdpTargets, pickMainWindow } from "./discordCdp.mjs";
import { startEndpoint } from "./discordUpdateEndpoint.mjs";
import { CASES, caseResult, guardResult, splitWinArgs } from "./firstStartCases.mjs";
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

const CASE = opt("case", "cold");
if (!CASES.includes(CASE)) throw new Error(`--case must be one of ${CASES.join(", ")} (got ${CASE})`);
/** The DevTools port of the old Discord in the background cases (127.0.0.1 only). */
const CDP_PORT = 9339;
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
        return { startedAt: b.startedAt ?? null, rendererAt: b.rendererAt ?? null, pid: b.pid ?? null, exe: b.exe ?? null, loadedAt: b.loadedAt ?? null, previous: b.previous ?? null };
    } catch {
        return null;
    }
}

/** Poll until launchProof says renderer, or the window for it has passed. */
async function awaitRenderer(startMs, pid = null) {
    let proof = launchProof(beacon(), startMs, pid);
    while (!proof.renderer && Date.now() <= startMs + RENDERER_WINDOW_MS + 5_000) {
        await sleep(1_000);
        proof = launchProof(beacon(), startMs, pid);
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

/**
 * Windows: what the user's own shortcut starts (Start menu, then Desktop).
 * Discord 1.0.9275 repoints these from Update.exe --processStart to its root
 * launcher (%LOCALAPPDATA%\Discord\Discord.exe, a copy of updater_launcher.exe;
 * app_bootstrap repointSquirrelShortcutsToLauncher), so a user's next start goes
 * through whatever the installed Discord set up, never a path this check picks.
 */
function userShortcut() {
    const name = CHANNEL === "stable" ? "Discord" : `Discord ${CHANNEL === "ptb" ? "PTB" : "Canary"}`;
    const ps = `$s = New-Object -ComObject WScript.Shell; foreach ($p in @("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Discord Inc\\${name}.lnk", "$env:USERPROFILE\\Desktop\\${name}.lnk")) { if (Test-Path -LiteralPath $p) { $l = $s.CreateShortcut($p); Write-Output ($p + '|' + $l.TargetPath + '|' + $l.Arguments); break } }`;
    const text = (spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 20_000 }).stdout ?? "").trim();
    if (!text) return null;
    const [path, target, args] = text.split(/\r?\n/)[0].split("|");
    return target ? { path, target, args: splitWinArgs(args ?? "") } : null;
}

/** Start Discord the way the user does: macOS the app in /Applications; Windows the user's shortcut, else Update.exe --processStart. */
function startDiscord(label) {
    if (MAC) {
        const r = spawnSync("open", ["-a", LAUNCHER], { encoding: "utf8", timeout: 30_000 });
        log(`OPEN ${LAUNCHER} (${label}): exit ${r.status} ${(r.stderr ?? "").trim().slice(0, 200)}`);
        return;
    }
    const sc = userShortcut();
    if (sc && existsSync(sc.target)) {
        spawn(sc.target, sc.args, { detached: true, stdio: "ignore" }).unref();
        log(`START ${sc.target} ${sc.args.join(" ")} (${label}; the user's shortcut ${sc.path})`);
        return;
    }
    if (sc) log(`START: the shortcut ${sc.path} names ${sc.target}, which is not there`);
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
    // A module's version can be newer on the newest host than on the old one
    // (Canary 1.0.1441 has discord_utils 5 and discord_voice 2; 1.0.1440 has
    // only 1 of each on the CDN): the old host's own is the newest that exists.
    const moduleOf = async name => {
        let r = null;
        for (let mv = latest.modules[name].full.module_version; mv >= 1; mv--) {
            r = await measure(`${CDN}/${PLATFORM}/${ARCH}/${old}/${name}/${mv}/full.distro`);
            if (r.ok) return { name, mv, r };
        }
        return { name, mv: latest.modules[name].full.module_version, r };
    };
    const [full, ...mods] = await Promise.all([measure(fullUrl), ...names.map(moduleOf)]);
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
    let from = (latest.deltas ?? []).map(d => d.host_version.join(".")).sort(cmp).pop();
    if (!from) {
        // A manifest with no delta still has older hosts on Discord's CDN: the
        // newest older host package that exists (never a skip: the watch passes
        // "auto" for such a host).
        const parts = latest.full.host_version;
        for (let step = 1; step <= 10 && parts[parts.length - 1] - step >= 0 && !from; step++) {
            const v = [...parts.slice(0, -1), parts[parts.length - 1] - step].join(".");
            if ((await fetch(`${CDN}/${PLATFORM}/${ARCH}/${v}/full.distro`, { method: "HEAD" })).ok) from = v;
        }
        if (!from) throw new Error(`--old auto: Discord's ${CHANNEL} manifest has no delta and no older host package is on the CDN within 10 versions`);
        log(`OLD auto: no delta in the manifest; the newest older host package on the CDN is ${from}`);
    }
    log(`OLD auto: ${CHANNEL} latest ${latest.full.host_version.join(".")}, previous ${from}`);
    return from;
}

/** --base auto (macOS): the newest DMG OLDER than old, at most 6 steps back. */
async function resolveBase(value, old) {
    if (value === "none" || value === undefined) return old;
    if (value !== "auto") return value;
    const kind = MAC ? "DMG" : "Setup.exe";
    const parts = verParts(old);
    for (let step = 1; step <= 6 && parts[parts.length - 1] - step >= 0; step++) {
        const v = [...parts.slice(0, -1), parts[parts.length - 1] - step].join(".");
        const res = await fetch(MAC ? `${CDN}/osx/universal/${v}/${CH.file}.dmg` : `${CDN}/win/x64/${v}/${CH.file}Setup.exe`, { method: "HEAD" });
        if (res.ok) {
            log(`BASE auto: ${v} (a ${kind} older than ${old})`);
            return v;
        }
    }
    log(`BASE auto: no ${kind} older than ${old} within 6 versions; installing ${old} itself`);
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
        execFileSync("curl.exe", ["-fsSL", "--retry", "3", "-o", setup, `${CDN}/win/x64/${base}/${CH.file}Setup.exe`]);
        spawn(setup, ["--silent"], { detached: true, stdio: "ignore" }).unref();
        log(`OLD setup ${base} started (--silent)${base === old ? "" : `; Discord's updater takes it to the pinned ${old}`}`);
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
        // Windows keeps the old app folder after an update: on <old> = a main runs from app-<old>.
        const onOld = base === old || WIN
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
    // As the installer does (app/flow.ts rememberPatchedInstall): the record
    // the helper reads to find a PTB or Canary Discord. Without it the helper
    // searches Stable only, and every PTB and Canary guard check said
    // "no-discord" for a Discord that was there (2026-12-21 to 12-24).
    const [{ rememberPatchedInstall }, { productDirFor }] = await Promise.all(["app/patchedInstalls.js", "bundle/layout.js"].map(rel => import(pathToFileURL(join(dist, rel)).href)));
    const remembered = rememberPatchedInstall(productDirFor(), install);
    log(`SUBLINE install recorded (${install.branch}, ${install.stableId}): ${remembered.ok ? remembered.value : remembered.error.code + " " + remembered.error.message}`);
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

/**
 * Watch for the first main process of a NEWER host, from `begin()` on (the
 * cold case: Discord's cold start; the background cases: the restart, quit or
 * kill and the user's next start). Processes only: it decides nothing.
 */
async function update(old, waitS, begin = () => startDiscord("cold start (the update)")) {
    const verdict = { updateStartedAt: iso(), newHosts: [], firstNew: null, launchesNew: 0, hostDirSeenAt: null };
    await begin();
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
            const proof = launchProof(p.beacon, m.start, m.pid);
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
    const last = seen ? launchProof(poll().beacon, seen.start, seen.pid) : null;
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
        const proof = m ? launchProof(p.beacon, m.start, m.pid) : null;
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
        // The verdict is the real start (owner rule: no static verdict). The
        // install kinds and the helper's counts are diagnostics. A wipe that did
        // not happen (still ours before the helper ran) makes the check not run.
        const seen = await startAndSee("guard: start after the repair");
        const valid = before.every(k => k !== "patched-by-us");
        out.wiped = { before, after, registered: run.registered, runs: run.runs.map(r => ({ at: r.at, by: r.startedBy, repatched: r.repatched.length, uninstalled: r.uninstalled, state: r.guard?.state ?? null, error: r.error ? r.error.slice(0, 200) : null })), start: seen, valid, ok: valid && seen.ok };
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
        const seen = await startAndSee("guard: start after the fresh install");
        const valid = installs.length > 0 && before.every(k => k !== "patched-by-us");
        out.fresh = { before, after, cleanStart, registered: run.registered, runs: run.runs.map(r => ({ at: r.at, by: r.startedBy, repatched: r.repatched.length, uninstalled: r.uninstalled, state: r.guard?.state ?? null, error: r.error ? r.error.slice(0, 200) : null })), start: seen, valid, ok: valid && seen.ok };
    } catch (e) {
        out.fresh = { ok: false, error: String(e?.message ?? e).slice(0, 300) };
    }
    out.result = guardResult(out.wiped, out.fresh);
    return out;
}

/* ------------------------------------------------------------------------ *
 * THE BACKGROUND CASES (running, tray, killed): Discord runs on the old host
 * with Subline when the new host comes.
 * ------------------------------------------------------------------------ */

/** The local update endpoint of a background case (closed at the end). */
let endpoint = null;

/** The old host's executable, started with the DevTools port (the old Discord a user has running). */
function startOldWithDevtools(old) {
    const inner = MAC ? join(HOST_ROOT, `app-${old}`, APP, "Contents", "MacOS", MAC_EXE) : join(HOST_ROOT, `app-${old}`, WIN_EXE);
    const exe = existsSync(inner) ? inner : MAC ? join(LAUNCHER, "Contents", "MacOS", MAC_EXE) : null;
    if (!exe || !existsSync(exe)) throw new Error(`the old host's executable is not there: ${inner}`);
    spawn(exe, [`--remote-debugging-port=${CDP_PORT}`], { detached: true, stdio: "ignore" }).unref();
    log(`START ${exe} --remote-debugging-port=${CDP_PORT} (the old Discord, running)`);
}

const isOldMain = (m, old) => hostVersionOfExe(m.exe) === old || (MAC && m.exe.startsWith("/Applications/"));
const newerDirs = old => hostDirs().filter(n => /^app-/.test(n) && cmp(n.slice(4), old) > 0);

/** Every Discord process gone, hard (a shutdown or a crash): no before-quit, no will-quit. */
async function killDiscord(label) {
    if (MAC) {
        const text = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
        const pids = text.split("\n").map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(m => m && m[2].includes(`/${APP}/Contents/`)).map(m => Number(m[1]));
        for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
        log(`KILL (${label}): SIGKILL ${pids.join(",") || "none"}`);
    } else {
        const r = spawnSync("taskkill", ["/F", "/T", "/IM", WIN_EXE], { encoding: "utf8" });
        log(`KILL (${label}): taskkill /F /T /IM ${WIN_EXE}: exit ${r.status}`);
    }
    for (let i = 0; i < 30 && discordMains().length > 0; i++) await sleep(1_000);
}

/** Discord quits as the tray's Quit does (app.quit()); "forced" when it did not, so the case cannot pass. */
async function quitLikeTray() {
    const gone = async s => { for (let i = 0; i < s && discordMains().length > 0; i++) await sleep(1_000); return discordMains().length === 0; };
    // "forced" only when Discord was really asked and did not quit; when no ask
    // got through, the check failed to ask ("ask-failed": SETUP-FAILED, never a break).
    let asked = false;
    if (MAC) {
        const r = spawnSync("osascript", ["-e", `tell application "${CH.mac}" to quit`], { timeout: 20_000 });
        // osascript waits for the app's answer: killed at 20 s (signal or timeout) means
        // Discord got the quit and hung on it (a FAIL), not that the ask failed.
        asked = !r.error || r.signal !== null || r.error?.code === "ETIMEDOUT";
        log(`TRAY QUIT: the app's Quit (osascript quit: app.quit()): exit ${r.status}${r.signal ? ` signal ${r.signal}` : ""}${r.error ? ` error ${r.error.code ?? r.error.message}` : ""}`);
        if (await gone(60)) return "app-quit";
    } else {
        try {
            await cdpBrowserClose(CDP_PORT);
            asked = true;
            log("TRAY QUIT: DevTools Browser.close (Electron: app.quit())");
        } catch (e) {
            log(`TRAY QUIT: Browser.close failed: ${e?.message ?? e}`);
        }
        if (await gone(30)) return "browser-close";
        // MINIMIZE_TO_TRAY is off in this case: Discord's main window close handler calls app.quit().
        const r = spawnSync("taskkill", ["/IM", WIN_EXE], { encoding: "utf8" });
        asked = asked || r.status === 0;
        log(`TRAY QUIT: window close (taskkill without /F, MINIMIZE_TO_TRAY off: Discord's close handler calls app.quit()): exit ${r.status}`);
        if (await gone(45)) return "window-close";
    }
    await killDiscord("Discord did not quit");
    return asked ? "forced" : "ask-failed";
}

/**
 * Old Discord running with Subline, then the new host installed in the
 * background by Discord's own updater. Returns { updated, exit }: exit() is the
 * case's way out of the old Discord (restart to update; tray quit and the
 * user's next start; kill and the user's next start). Sets verdict.result to
 * SETUP-FAILED and throws when the old Discord could not be had as a user has it.
 */
async function backgroundUpdate(old, install, verdict) {
    const setupFailed = why => { verdict.result = "SETUP-FAILED"; verdict.notes.push(why); return new Error(`setup: ${why}`); };
    const hold = JSON.parse(readFileSync(join(USER_DATA, "pinned_update.json"), "utf8"));
    unpin();
    endpoint = await startEndpoint({ hold, log });
    setDiscordSetting("NEW_UPDATE_ENDPOINT", endpoint.url);
    if (CASE === "tray" && WIN) setDiscordSetting("MINIMIZE_TO_TRAY", false);
    log(`ENDPOINT ${endpoint.url} holds host ${old} (Discord setting NEW_UPDATE_ENDPOINT)`);
    // The helper, as a real install has it (installer: scheduled task / LaunchAgent).
    writeShim();
    verdict.helperRegistered = await registerHelper([install]);

    // 1 The old Discord, running, with Subline in it.
    const before = Date.now();
    startOldWithDevtools(old);
    let oldMain = null, proof = null;
    for (const t0 = Date.now(); Date.now() - t0 < 240_000 + RENDERER_WINDOW_MS;) {
        const p = poll();
        if (newerDirs(old).length > 0) break;
        const m = p.mains.find(x => x.start >= before - 2_000 && isOldMain(x, old));
        if (m) {
            oldMain = m;
            proof = launchProof(p.beacon, m.start, m.pid);
            if (proof.main && proof.renderer) break;
        }
        await sleep(1_000);
    }
    verdict.oldDiscord = { pid: oldMain?.pid ?? null, start: oldMain ? new Date(oldMain.start).toISOString() : null, proof, endpointRequestsAtStart: endpoint.requests.length };
    if (newerDirs(old).length > 0) throw setupFailed(`the old Discord installed ${newerDirs(old).join(",")} at its own start although the endpoint held ${old} (endpoint requests: ${endpoint.requests.length})`);
    if (!oldMain) throw setupFailed(`the old Discord (${old}) did not start`);
    if (!(proof?.main && proof?.renderer)) throw setupFailed(`Subline did not run in the old Discord ${old} (main ${proof?.main}, window ${proof?.renderer}): nothing to carry into an update`);
    log(`OLD DISCORD running: main ${oldMain.pid} on ${old} with Subline (beacon ${proof.startedAt}, window ${proof.rendererAt})`);

    // 2 Its window, over the DevTools port.
    let ws = null;
    let seen = "no answer on the DevTools port";
    for (const t0 = Date.now(); Date.now() - t0 < 120_000 && ws === null; await sleep(2_000)) {
        const targets = await cdpTargets(CDP_PORT);
        if (targets.length > 0) seen = "targets " + targets.map(x => `${x?.type} ${String(x?.url).slice(0, 80)}`).join(" | ");
        const t = pickMainWindow(targets);
        if (!t) continue;
        try {
            const kind = await cdpEvaluate(t.webSocketDebuggerUrl, "typeof DiscordNative?.ipc?.send");
            if (kind === "function") ws = t.webSocketDebuggerUrl;
            else seen = `${t.url}: DiscordNative.ipc.send is ${kind}`;
        } catch (e) {
            seen = `${t.url}: ${String(e?.message ?? e).slice(0, 200)}`;
        }
    }
    if (ws === null) throw setupFailed(`the old Discord's window never offered DiscordNative over the DevTools port (last seen: ${seen})`);

    // 3 It has been running a while (Subline's start-up work is done).
    await sleep(Number(opt("running-wait-s", "90")) * 1000);
    if (discordMains().every(m => m.pid !== oldMain.pid)) throw setupFailed("the old Discord quit by itself while it ran");

    // 4 Discord publishes the new host; the running Discord's update check finds it.
    endpoint.release();
    const ask = async n => {
        try {
            log(`CHECK_FOR_UPDATES #${n}: ${await cdpEvaluate(ws, 'DiscordNative.ipc.send("CHECK_FOR_UPDATES"), "sent"')}`);
        } catch (e) {
            log(`CHECK_FOR_UPDATES #${n} failed: ${e?.message ?? e}`);
        }
    };
    await ask(1);
    let seenAt = null, lastState = "", stableSince = Date.now(), asked = 1;
    for (const t0 = Date.now(); Date.now() - t0 < Number(opt("update-wait-s", "420")) * 1000;) {
        await sleep(2_000);
        poll();
        const state = hostState();
        if (state !== lastState) { lastState = state; stableSince = Date.now(); }
        if (seenAt === null && newerDirs(old).length > 0) { seenAt = Date.now(); log("NEW host folder seen (background update)"); }
        // Installed: the new host folder is there and nothing has changed for 30 s (Discord's updater is done).
        if (seenAt !== null && Date.now() - stableSince > 30_000) break;
        // No new host yet: ask again, as Discord's web client does on its own schedule.
        if (seenAt === null && Date.now() - t0 > asked * 90_000) await ask(++asked);
    }
    verdict.backgroundInstall = { hostFolderSeenAt: seenAt ? new Date(seenAt).toISOString() : null, hosts: hostState(), asked, endpointRequests: endpoint.requests.length };
    if (seenAt === null) {
        verdict.notes.push(`the running Discord did not install the new host after ${asked} update check(s) (endpoint requests after release: ${endpoint.requests.filter(r => r.route === "proxy").length})`);
        return { updated: false };
    }
    if (discordMains().every(m => m.pid !== oldMain.pid)) verdict.notes.push("the old Discord was no longer running when its background update finished");

    // 5 The way out of the old Discord. Windows: the old Discord's own will-quit
    // hook (installer/scripts/vencordRewrites.mjs QUIT_HOOK_BLOCK) writes
    // discord-quit.json { at, pid } in Subline's folder: the behavioural proof
    // that before-quit and will-quit ran (a real quit), or did not (a kill).
    const quitFile = join(SUBLINE, "discord-quit.json");
    const quitProof = from => {
        if (MAC) return { proof: null, why: "macOS: no will-quit record" };
        let rec = null;
        try { rec = JSON.parse(readFileSync(quitFile, "utf8")); } catch { /* none */ }
        const proof = rec !== null && rec.pid === oldMain.pid && Number(rec.at) >= from - 1_000;
        return { proof, record: rec, oldPid: oldMain.pid, from: new Date(from).toISOString() };
    };
    const oldGone = async s => { for (let i = 0; i < s && discordMains().some(m => m.pid === oldMain.pid); i++) await sleep(1_000); return !discordMains().some(m => m.pid === oldMain.pid); };
    // The old Discord must still be the one running when its way out comes: one
    // that already exited (or relaunched itself) was never this path, and a kill
    // then would hit a new host that nobody examined.
    const goneBefore = () => {
        if (discordMains().some(m => m.pid === oldMain.pid)) return false;
        verdict.exitBy = "gone-before";
        verdict.notes.push(`the old Discord (pid ${oldMain.pid}) had already exited before its way out (${CASE}); mains then: ${discordMains().map(m => `${m.pid}@${hostVersionOfExe(m.exe) ?? "?"}`).join(",") || "none"}`);
        return true;
    };
    const exit = async () => {
        if (CASE === "running") {
            if (goneBefore()) return;
            const from = Date.now();
            let sent = false;
            try {
                sent = (await cdpEvaluate(ws, 'DiscordNative.ipc.send("QUIT_AND_INSTALL"), "sent"')) === "sent";
                log("QUIT_AND_INSTALL: sent");
            } catch (e) {
                // The window may go before it answers: Discord is restarting (the old main gone tells).
                log(`QUIT_AND_INSTALL: ${e?.message ?? e}`);
            }
            verdict.exitBy = "restart-to-update";
            if (!(await oldGone(75))) {
                verdict.exitBy = sent ? "forced" : "ask-failed";
                verdict.notes.push(sent ? "the old Discord did not quit within 75 s of \"restart to update\"; it was killed" : "the check could not send \"restart to update\" to the old Discord; it was killed");
                await killDiscord("Discord did not quit on restart to update");
            }
            verdict.quitProof = quitProof(from);
            return;
        }
        const from = Date.now() + (CASE === "tray" ? Number(opt("tray-wait-s", "330")) * 1000 : 10_000);
        if (CASE === "tray") {
            await sleep(Number(opt("tray-wait-s", "330")) * 1000);
            if (goneBefore()) return;
            verdict.exitBy = await quitLikeTray();
            if (verdict.exitBy === "forced") verdict.notes.push("Discord did not quit when asked as the tray's Quit asks (app.quit()); it was killed");
            if (verdict.exitBy === "ask-failed") verdict.notes.push("the check could not ask Discord to quit (Browser.close and the window close both failed); it was killed");
        } else {
            await sleep(10_000);
            if (goneBefore()) return;
            await killDiscord("a shutdown or a crash after the background update");
            verdict.exitBy = "killed";
        }
        verdict.quitProof = quitProof(from);
        await sleep(3_000);
        startDiscord("the user's next start");
    };
    return { updated: true, exit };
}

async function run() {
    dist = resolve(opt("dist"));
    const modSrc = resolve(opt("mod"));
    mkdirSync(out, { recursive: true });
    timeline = join(out, "timeline.txt");
    ({ stub: stubModule, core: coreModule } = await product());
    const verdict = { case: CASE, platform: process.platform, channel: CHANNEL, old: opt("old", MAC ? "0.0.424" : "1.0.9270"), base: null, expectNew: opt("expect-new", null), result: "CRASHED", notes: [] };
    const save = () => writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict, null, 2));
    let old = verdict.old;
    try {
        old = verdict.old = await resolveOld(verdict.old);
        // Windows, the background cases: Discord's updater must know the old host
        // as installed, as on every real user's machine. A host only Squirrel's
        // setup installed is unknown to it: with the old manifest held it tries
        // to install the running host again ("InconsistentInstallerState:
        // Attempt to install host that is currently running") and the splash
        // never opens the window (run 50719127792). So setup installs an older
        // host and Discord's own updater installs <old>.
        const base = verdict.base = await resolveBase(WIN ? (CASE === "cold" ? "none" : "auto") : opt("base", "none"), old);
        verdict.latestAtPin = await pinOld(old);
        if (verdict.expectNew && verdict.latestAtPin !== verdict.expectNew) {
            // The run was started for another host: a result here would be filed
            // under that host's key. Never a pass; the verdict job tells the relay,
            // and the watch starts the newer host's own check.
            verdict.result = "OTHER-HOST";
            verdict.notes.push(`Discord's newest ${CHANNEL} host is ${verdict.latestAtPin} now, not ${verdict.expectNew} (the host this run was started for): not run`);
            throw new Error(`other host: ${verdict.latestAtPin}, not ${verdict.expectNew}`);
        }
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
        const background = CASE !== "cold";
        if (opt("guard", "off") === "on" || background) {
            // As the installer does: the helper's memory knows this Discord is Subline's.
            const state = await import(pathToFileURL(join(dist, "helper/state.js")).href);
            state.seedHelperMemory(SUBLINE, install.stableId, { discordVersion: old, buildId: null, patchedAt: Date.now() });
        }
        // What the update starts from: macOS "launcher" (Discord's launcher layout) or "classic" (a full app in /Applications).
        verdict.fromLayout = MAC ? (launcherKind().startsWith("launcher") ? "launcher" : "classic") : "squirrel";
        verdict.patched = { root: install.rootPath, target: install.target ?? "asar", resources: install.resourcesPath, hosts: hostState() };
        if (MAC) verdict.sealAfterInstall = sealCheck("after Subline was installed");
        if (!background) {
            unpin();
            save();
            Object.assign(verdict, await update(old, Number(opt("update-wait-s", "420"))));
        } else {
            const bg = await backgroundUpdate(old, install, verdict);
            save();
            if (bg.updated) Object.assign(verdict, await update(old, Number(opt("update-wait-s", "420")), bg.exit));
            else Object.assign(verdict, { newHosts: [], firstNew: null, launchesNew: 0 });
        }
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
            let proof = launchProof(b, f, first.pid);
            // The window may still be loading discord.com: wait for it, within RENDERER_WINDOW_MS.
            if (proof.main && !proof.renderer) {
                proof = await awaitRenderer(f, first.pid);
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
        // macOS: no Discord .app may have been changed by Subline (a broken seal is "damaged" to Gatekeeper on a real Mac).
        verdict.sealsValid = MAC ? Boolean(verdict.sealAfterInstall?.ok && verdict.sealAfterFirstStart?.ok) : null;
        if (MAC && !verdict.sealsValid) verdict.notes.push("a Discord .app failed codesign --verify --deep --strict");
        // The launch record names the host it ran in when the mod writes its exe (process.execPath).
        const recordHost = verdict.firstStartProof?.exe ? hostVersionOfExe(verdict.firstStartProof.exe) : null;
        if (recordHost !== null && updated && recordHost !== first.version) verdict.notes.push(`the launch record tied to the first new main names host ${recordHost}, not ${first.version}`);
        verdict.result = caseResult({
            updated, main: Boolean(verdict.firstStartProof?.main), renderer: Boolean(verdict.firstStartProof?.renderer), recordHost, firstVersion: first?.version ?? null,
            expectNew: verdict.expectNew, up, sealsValid: verdict.sealsValid,
            exit: CASE === "cold" ? null : { how: verdict.exitBy ?? null, quitProof: verdict.quitProof?.proof ?? null }
        });
        if (verdict.result === "OTHER-HOST") verdict.notes.push(`the new Discord is ${first?.version}, not ${verdict.expectNew} (the host this run was started for)`);
        if (verdict.result === "PATH-NOT-RUN") verdict.notes.push(`the way out of the old Discord (${verdict.exitBy}) is not proven by Discord's own quit: ${JSON.stringify(verdict.quitProof)}`);
        // Who carried Subline into the new host before its first start: the helper's runs (the mod's own carry leaves no run).
        const firstMs = updated ? Date.parse(first.start) : Infinity;
        verdict.helperRunsBeforeFirstStart = guardRuns().filter(r => Date.parse(r.at) < firstMs).map(r => ({ at: r.at, repatched: r.repatched?.length ?? 0, error: r.error ? String(r.error).slice(0, 160) : null }));
        if (MAC && CASE === "cold" && verdict.result === "PASS") {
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
        if (verdict.result !== "SETUP-FAILED" && verdict.result !== "OTHER-HOST") verdict.result = "CRASHED";
        verdict.error = String(e?.stack ?? e).slice(0, 2000);
        log(`CRASH ${verdict.error}`);
    }
    if (endpoint) {
        verdict.endpointRequests = endpoint.requests.slice(-80);
        await endpoint.close().catch(() => { });
    }
    save();
    const lines = [
        `**${verdict.result}** — case ${CASE}, ${process.platform} ${CHANNEL}: Discord ${old} → ${verdict.firstNew?.version ?? "?"}${verdict.path ? ` (${verdict.path})` : ""}${verdict.base && verdict.base !== old ? `, installed from ${verdict.base}` : ""}`,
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
        CASE !== "cold" ? `- old Discord running with Subline: ${JSON.stringify(verdict.oldDiscord ?? null).slice(0, 400)}` : "",
        CASE !== "cold" ? `- background update: ${JSON.stringify(verdict.backgroundInstall ?? null).slice(0, 400)}; way out of the old Discord: ${verdict.exitBy ?? "-"}` : "",
        CASE !== "cold" ? `- helper runs before the first start (who else could have carried Subline): ${JSON.stringify(verdict.helperRunsBeforeFirstStart ?? null).slice(0, 300)}` : "",
        verdict.notes.length ? `- notes: ${verdict.notes.join("; ")}` : "",
        verdict.error ? `- error: ${verdict.error.split("\n")[0]}` : ""
    ].filter(Boolean);
    writeFileSync(join(out, "summary.md"), lines.join("\n") + "\n");
    console.log(lines.join("\n"));
    // Diagnostics for the artifact (never a verdict): the mod's Windows host-patch record, the helper's runs.
    for (const n of ["win-host-patch.json", "mac-host-patch.json", "core-guard.log", "helper.log"]) {
        try { copyFileSync(join(SUBLINE, n), join(out, `subline-${n}`)); } catch { /* none */ }
    }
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
