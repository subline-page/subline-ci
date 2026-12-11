#!/usr/bin/env node
/**
 * DISCORD UPDATE HOOK check (macOS runner only; used by
 * .github/workflows/discord-update-hook-check.yml).
 *
 * The question (owner Mac, 2026-11-13): Discord's updater put host 0.0.422 into
 * ~/Library/Application Support/discord/app-0.0.422/Discord.app and let it WAIT
 * for hours while 0.0.421 ran from /Applications. At the restart the new copy
 * replaced /Applications/Discord.app with a clean app.asar, so Discord started
 * once without Subline. If Subline's patch is put into the WAITING copy first,
 * does Discord take it and start the new version WITH Subline, or does the
 * updater check the copy's signature and refuse or download it again?
 *
 *   node discordUpdateHook.mjs run --mode control|hook|waiting-*|delta-control|delta-subline --dist <installer/dist>
 *        --mod <installed mod dir> --out <dir> [--wait-s 600] [--hook-wait-s 45]
 *   node discordUpdateHook.mjs patch <Discord.app> --dist <dir> --mod <dir>
 *   node discordUpdateHook.mjs state <Discord.app> --dist <dir>
 *   node discordUpdateHook.mjs install-mod <unzipped mod dir> --dist <dir> --mod <dest>
 *
 * run, step by step (everything seen goes to <out>/timeline.txt, one line per
 * change, polled every second):
 *   1  cold start: open /Applications/Discord.app (already patched by the
 *      workflow with the helper's own patchInstall) and watch for up to
 *      --wait-s seconds. Either the update is applied at once (the version in
 *      /Applications changes with no restart: "cold-start-immediate"), or a
 *      staged copy app-<ver>/Discord.app appears and waits while the old one
 *      runs ("staged-waiting"), or nothing happens ("no-update").
 *   2  hook mode only, on a staged copy: once it has not changed for
 *      --hook-wait-s seconds (0 = the moment it is complete), patch it with the
 *      same patchInstall the helper uses.
 *   3  a user's restart: quit Discord (an Apple Event quit, as Cmd+Q; SIGTERM
 *      when that is refused), wait until every Discord process is gone, then
 *      open /Applications/Discord.app again and watch for 240 s.
 *   4  the end state: the version in /Applications, whether app.asar is our
 *      stub, _app.asar, the marker, codesign, which Discord.app the main process
 *      runs from, and whether Subline loaded after the restart: the plugin's
 *      own beacon (Subline/status.json: loadedAt is written by the plugin when
 *      Vencord starts it in Discord's window; startedAt by the mod in Discord's
 *      main process), both compared with the restart time.
 * It never judges pass or fail by exit code: it writes <out>/verdict.json and
 * <out>/summary.md, and the workflow shows them. Exit 0 unless it crashed.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const command = argv[0];
const opt = (name, fallback) => {
    const i = argv.indexOf("--" + name);
    return i > 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toISOString();

const LIVE_APP = "/Applications/Discord.app";
const USER_DATA = join(homedir(), "Library", "Application Support", "discord");
const BEACON = join(homedir(), "Library", "Application Support", "Subline", "status.json");

let dist;
async function patcher() {
    if (dist === undefined) throw new Error("--dist is required");
    const load = rel => import(pathToFileURL(join(dist, rel)).href);
    const [locate, patch, stub, marker] = await Promise.all([
        load("patcher/locate.js"), load("patcher/patch.js"), load("patcher/stub.js"), load("patcher/marker.js")
    ]);
    return { locate, patch, stub, marker };
}

function plist(app, key) {
    try {
        return execFileSync("plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
        return null;
    }
}

function fileFacts(path) {
    try {
        const s = statSync(path);
        return { bytes: s.size, inode: s.ino, mtime: s.mtime.toISOString() };
    } catch {
        return null;
    }
}

/** Everything about one Discord.app that matters here. */
async function appState(app) {
    if (!existsSync(app)) return { app, exists: false };
    const { stub, marker } = await patcher();
    const res = join(app, "Contents", "Resources");
    const asarPath = join(res, "app.asar");
    let asar = "missing";
    let loader = null;
    if (existsSync(asarPath)) {
        const kind = stub.classifyAsar(asarPath);
        if (!kind.ok) asar = `error:${kind.error?.code ?? "?"}`;
        else {
            asar = kind.value.kind;
            if (kind.value.kind === "stub") loader = kind.value.stub.loaderPath;
        }
    }
    let buildInfo = null;
    try {
        buildInfo = JSON.parse(readFileSync(join(res, "build_info.json"), "utf8")).version ?? null;
    } catch { /* none */ }
    return {
        app,
        exists: true,
        version: plist(app, "CFBundleShortVersionString"),
        buildInfo,
        asar,
        loader,
        asarFile: fileFacts(asarPath),
        backup: fileFacts(join(res, "_app.asar")),
        marker: existsSync(marker.markerPathFor(res)),
        signature: existsSync(join(app, "Contents", "_CodeSignature", "CodeResources"))
    };
}

/** The staged copies Discord's updater keeps in its user-data folder. */
function stagedApps() {
    let names = [];
    try {
        names = readdirSync(USER_DATA);
    } catch {
        return [];
    }
    return names.filter(n => /^app-\d+\.\d+\.\d+$/.test(n)).sort()
        .map(n => join(USER_DATA, n, "Discord.app"))
        .filter(p => existsSync(p));
}

function userDataTop() {
    try {
        return readdirSync(USER_DATA).filter(n => !/^(Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|blob_storage|Session Storage|Local Storage|IndexedDB|Service Worker|WebStorage|Shared Dictionary|shared_proto_db|VideoDecodeStats|Crashpad|sentry|Network|Partitions)$/.test(n)).sort();
    } catch {
        return [];
    }
}

/** Discord's main processes (not its helpers), with where they run from. */
function discordMains() {
    const out = spawnSync("ps", ["-axo", "pid=,lstart=,command="], { encoding: "utf8" }).stdout ?? "";
    const mains = [];
    for (const line of out.split("\n")) {
        const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
        if (!m) continue;
        const cmd = m[3];
        const exe = /^(.*?\/Discord\.app\/Contents\/MacOS\/Discord)(\s|$)/.exec(cmd);
        if (!exe) continue;
        mains.push({ pid: Number(m[1]), started: m[2], exe: exe[1], args: cmd.slice(exe[1].length).trim().slice(0, 200) });
    }
    return mains;
}
function anyDiscordProcess() {
    const out = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
    return out.split("\n").filter(l => /Discord(\.app| Helper)/.test(l) && !/discordUpdateHook/.test(l)).length;
}

function beacon() {
    try {
        const b = JSON.parse(readFileSync(BEACON, "utf8"));
        return { loadedAt: b.loadedAt ?? null, startedAt: b.startedAt ?? null, buildId: b.buildId ?? null, pluginVersion: b.pluginVersion ?? null };
    } catch {
        return null;
    }
}

function short(s) {
    if (!s || !s.exists) return "absent";
    return `${s.version ?? "?"} asar=${s.asar}${s.asarFile ? `(${s.asarFile.bytes}b#${s.asarFile.inode})` : ""} _app=${s.backup ? `${s.backup.bytes}b` : "no"} marker=${s.marker ? "yes" : "no"}`;
}

async function snapshot() {
    const live = await appState(LIVE_APP);
    const staged = [];
    for (const app of stagedApps()) staged.push(await appState(app));
    return { at: now(), live, staged, mains: discordMains(), beacon: beacon(), userData: userDataTop() };
}

function lineOf(s) {
    const mains = s.mains.map(m => `${m.pid}@${m.exe.replace(homedir(), "~").replace("/Contents/MacOS/Discord", "")}`).join(",") || "none";
    const staged = s.staged.map(x => `${x.app.replace(USER_DATA + "/", "")}: ${short(x)}`).join(" | ") || "none";
    const b = s.beacon ? `loaded=${s.beacon.loadedAt ?? "-"} started=${s.beacon.startedAt ?? "-"}` : "none";
    return `live: ${short(s.live)} || staged: ${staged} || main: ${mains} || beacon: ${b} || userData: ${s.userData.join(",")}`;
}

let timelineFile;
let lastLine = "";
function log(text) {
    const line = `${now()} ${text}`;
    console.log(line);
    if (timelineFile) appendFileSync(timelineFile, line + "\n");
}
async function poll() {
    const s = await snapshot();
    const line = lineOf(s);
    if (line !== lastLine) {
        lastLine = line;
        log("STATE " + line);
    }
    return s;
}

let shotCount = 0;
function shot(out, label) {
    shotCount++;
    const file = join(out, `shot-${String(shotCount).padStart(2, "0")}-${label}.jpg`);
    const r = spawnSync("screencapture", ["-x", "-t", "jpg", file], { timeout: 20_000 });
    log(`SHOT ${file.replace(out + "/", "")}${r.status === 0 ? "" : " (failed)"}`);
}

function listing(out, label) {
    const r = spawnSync("bash", ["-c", `find "${USER_DATA}" -maxdepth 4 \\( -path '*/Cache' -o -path '*/Code Cache' -o -path '*/GPUCache' -o -path '*/Discord.app/Contents/Frameworks' -o -path '*/Partitions' \\) -prune -o -print 2>/dev/null | sed "s|${USER_DATA}|~UD|" | sort | head -n 400`], { encoding: "utf8" });
    writeFileSync(join(out, `listing-${label}.txt`), r.stdout ?? "");
    log(`LISTING listing-${label}.txt (${(r.stdout ?? "").split("\n").length - 1} lines)`);
}

function codesign(app) {
    if (!existsSync(app)) return "absent";
    const r = spawnSync("codesign", ["--verify", "--deep", "--strict", app], { encoding: "utf8", timeout: 120_000 });
    if (r.status === 0) return "valid";
    const why = (r.stderr ?? "").split("\n").filter(Boolean).slice(0, 3).join(" / ").replace(app, "<app>");
    return `invalid: ${why}`.slice(0, 300);
}

async function patchApp(app) {
    const { locate, patch } = await patcher();
    const mod = resolve(opt("mod"));
    const found = locate.locateDiscordInstalls({ platform: "darwin", explicitPaths: [app], searchRoots: [] });
    if (!found.ok) return { ok: false, code: found.error?.code, message: found.error?.message };
    const install = found.value.find(i => i.rootPath === app) ?? found.value[0];
    const r = patch.patchInstall(install, { modBundleDir: mod, productVersion: opt("product-version", "0.2.11") });
    if (!r.ok) return { ok: false, code: r.error?.code, message: r.error?.message };
    return { ok: true, previousState: r.value.previousState, backupCreated: r.value.backupCreated, alreadyPatched: r.value.alreadyPatched, discordVersion: r.value.discordVersion, loaderPath: r.value.loaderPath };
}

function openDiscord(out, label) {
    let r = spawnSync("open", ["-a", LIVE_APP, "--stdout", join(out, `stdout-${label}.log`), "--stderr", join(out, `stderr-${label}.log`)], { encoding: "utf8", timeout: 30_000 });
    log(`OPEN ${LIVE_APP} (${label}): exit ${r.status}${r.stderr ? " " + r.stderr.trim().slice(0, 200) : ""}`);
    if (r.status !== 0) {
        r = spawnSync("open", [LIVE_APP], { encoding: "utf8", timeout: 30_000 });
        log(`OPEN again without output files: exit ${r.status}${r.stderr ? " " + r.stderr.trim().slice(0, 200) : ""}`);
    }
}

async function quitDiscord() {
    const mains = discordMains();
    log(`QUIT asked; main processes: ${mains.map(m => `${m.pid} ${m.exe}`).join(", ") || "none"}`);
    let method = "none running";
    if (mains.length > 0) {
        // Only to a running Discord: a quit event can launch an app that is not running.
        const q = spawnSync("osascript", ["-e", 'tell application id "com.hnc.Discord" to quit'], { encoding: "utf8", timeout: 20_000 });
        log(`QUIT apple event: exit ${q.status ?? "timeout"} ${(q.stderr ?? "").trim().slice(0, 200)}`);
        method = "apple-event";
    }
    for (let i = 0; i < 30 && discordMains().length > 0; i++) {
        await poll();
        await sleep(1_000);
    }
    if (discordMains().length > 0) {
        method = "sigterm";
        for (const m of discordMains()) {
            try { process.kill(m.pid, "SIGTERM"); } catch { /* gone */ }
        }
        log("QUIT sent SIGTERM");
        for (let i = 0; i < 30 && discordMains().length > 0; i++) {
            await poll();
            await sleep(1_000);
        }
    }
    // Whatever runs after the quit (an installer step of the updater) is watched too.
    for (let i = 0; i < 20; i++) {
        await poll();
        await sleep(1_000);
    }
    log(`QUIT done by ${method}; main processes left: ${discordMains().length}; any Discord process: ${anyDiscordProcess()}`);
    return method;
}

function newer(a, b) {
    const pa = String(a ?? "").split(".").map(Number);
    const pb = String(b ?? "").split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
    }
    return false;
}

async function run() {
    const mode = opt("mode", "control");
    const out = resolve(opt("out", "out"));
    mkdirSync(out, { recursive: true });
    timelineFile = join(out, "timeline.txt");
    if (mode.startsWith("delta-")) return runColdDelta(mode, out);
    const waitS = Number(opt("wait-s", "600"));
    const hookWaitS = Number(opt("hook-wait-s", "45"));
    const waiting = mode.startsWith("waiting-");
    const isHook = mode === "hook" || mode === "waiting-hook";
    const isControl = mode === "control" || mode === "waiting-control";
    const verdict = { mode, startVersion: null, path: "no-update", stagedSeenAt: null, stagedVersion: null, stagedWaitedS: 0, swappedAt: null, hook: null, quit: null, restartAt: null, end: null, notes: [] };

    const first = await poll();
    verdict.startVersion = first.live.version;
    verdict.startLive = first.live;
    verdict.codesignBefore = codesign(LIVE_APP);
    log(`START mode=${mode} live=${short(first.live)} codesign=${verdict.codesignBefore}`);
    listing(out, "0-before");

    // 1. Cold start.
    const t0 = Date.now();
    openDiscord(out, "cold");
    let stagedSince = null;
    let stagedKey = "";
    let lastShot = 0;
    let swappedAt = null;
    for (; ;) {
        const s = await poll();
        const elapsed = (Date.now() - t0) / 1000;
        if (elapsed - lastShot >= 30 && elapsed <= 240) { lastShot = elapsed; shot(out, `cold-${Math.round(elapsed)}s`); }
        if (swappedAt === null && s.live.version && verdict.startVersion && s.live.version !== verdict.startVersion) {
            swappedAt = Date.now();
            verdict.swappedAt = now();
            verdict.path = stagedSince === null ? "cold-start-immediate" : "cold-start-immediate (a staged copy was seen first)";
            log(`SWAPPED without a restart: /Applications is now ${s.live.version}`);
            shot(out, "swapped");
        }
        if (swappedAt !== null && Date.now() - swappedAt > 90_000) break;
        // A staged copy counts once it is complete: Info.plist, app.asar and its seal.
        const staged = s.staged.find(x => x.exists && x.asarFile && x.signature && newer(x.version, verdict.startVersion));
        if (swappedAt === null && staged) {
            const key = short(staged);
            if (key !== stagedKey) { stagedKey = key; stagedSince = Date.now(); }
            if (verdict.stagedSeenAt === null) {
                verdict.stagedSeenAt = now(); verdict.stagedVersion = staged.version; verdict.stagedApp = staged.app;
                log(`STAGED ${staged.app} ${staged.version}`);
                listing(out, "1-staged");
            }
            const quietS = (Date.now() - stagedSince) / 1000;
            const oldRuns = s.mains.some(m => m.exe.startsWith(LIVE_APP + "/"));
            // control waits 45 s; hook waits --hook-wait-s (0: patch the moment the copy is complete).
            const needQuietS = mode === "hook" ? hookWaitS : 45;
            // waiting-*: only the cold start's swap ends this phase.
            if (waiting) { if (elapsed > waitS) break; await sleep(1_000); continue; }
            if (needQuietS === 0) { verdict.path = "staged (patched at once, a race)"; break; }
            if (oldRuns && quietS >= needQuietS) {
                verdict.path = "staged-waiting";
                verdict.stagedWaitedS = Math.round(quietS);
                break;
            }
        }
        if (elapsed > waitS) { log(`TIMEOUT after ${waitS}s: no swap and no waiting staged copy`); break; }
        const racing = mode === "hook" && hookWaitS === 0 && swappedAt === null;
        await sleep(racing ? 200 : 1_000);
    }
    verdict.beaconAtColdStart = beacon();
    shot(out, "after-cold");
    listing(out, "2-after-cold");

    // 1b. waiting-*: the owner's state, built from the cold start's own result.
    // After the swap Discord's updater copies the new host into
    // app-<new>/Discord.app and records it as installed (its log: self_copy).
    // Quit, put the OLD Discord back in /Applications (patched, as a user's),
    // and Discord sees a newer host installed and waiting, exactly as after
    // the owner's 03:01 download. The next start hands it to ShipIt
    // (UpdateMacOSHostVersion), as the owner's restart did at 12:22:59.
    if (waiting) {
        const liveVersion = (await appState(LIVE_APP)).version;
        const stagedNow = stagedApps().find(p => p.includes(`app-${liveVersion}/`));
        if (verdict.swappedAt === null || !stagedNow) {
            verdict.waitingState = `not built: ${verdict.swappedAt === null ? "Discord did not update at the cold start" : "no copy of the new host in Discord's folder"}`;
            if (isHook) verdict.hook = { done: false, why: verdict.waitingState };
        } else {
            verdict.quitBeforeWaiting = await quitDiscord();
            const oldApp = resolve(opt("old-app", ""));
            const rm = spawnSync("rm", ["-rf", LIVE_APP], { encoding: "utf8" });
            const cp = spawnSync("ditto", [oldApp, LIVE_APP], { encoding: "utf8" });
            const repatch = await patchApp(LIVE_APP);
            const live = await appState(LIVE_APP);
            verdict.stagedApp = stagedNow;
            verdict.stagedVersion = (await appState(stagedNow)).version;
            verdict.waitingState = `/Applications back to ${live.version} (rm ${rm.status}, ditto ${cp.status}, patch ${repatch.ok ? "ok" : repatch.code}), waiting copy ${stagedNow.replace(USER_DATA + "/", "")} ${verdict.stagedVersion}`;
            log(`WAITING STATE ${verdict.waitingState} | live ${short(live)}`);
            listing(out, "2b-waiting");
        }
    }

    // 2. The hook, into the waiting copy.
    if (isHook && verdict.hook === null) {
        const target = verdict.stagedApp && existsSync(verdict.stagedApp) ? verdict.stagedApp : null;
        if (!waiting && verdict.swappedAt !== null && !target) {
            verdict.hook = { done: false, why: "no waiting copy: the update was applied at the cold start before a staged copy could be patched" };
        } else if (!target) {
            verdict.hook = { done: false, why: "no staged copy appeared" };
        } else {
            const before = await appState(target);
            // codesign of the untouched copy only when there is time (it takes seconds).
            const codesignBefore = hookWaitS === 0 && !waiting ? "not checked (race)" : codesign(target);
            const result = await patchApp(target);
            const liveNow = await appState(LIVE_APP);
            const after = await appState(target);
            const codesignAfter = codesign(target);
            const tooLate = liveNow.version !== verdict.startVersion;
            verdict.hook = { done: result.ok && !tooLate, tooLate, target, result, before: short(before), after: short(after), codesignBefore, codesignAfter, at: now() };
            if (tooLate) verdict.hook.why = `too late: /Applications was already ${liveNow.version} when the patch was written`;
            log(`HOOK patched ${target}: ${JSON.stringify(result)} | before ${short(before)} | after ${short(after)} | codesign ${codesignBefore} -> ${codesignAfter}`);
        }
        await sleep(10_000);
        await poll();
    }

    // 3. A user's restart.
    if (discordMains().length > 0 || verdict.path !== "no-update") {
        verdict.quit = await quitDiscord();
        listing(out, "3-after-quit");
        verdict.afterQuit = await snapshot();
        verdict.restartAt = now();
        const tr = Date.now();
        openDiscord(out, "restart");
        const shotsAt = [20, 60, 150, 235];
        for (; ;) {
            const s = await poll();
            if (!verdict.swappedAfterRestartAt && s.live.version && s.live.version !== verdict.afterQuit.live.version) {
                verdict.swappedAfterRestartAt = now();
                log(`SWAPPED at the restart: /Applications is now ${s.live.version}`);
            }
            const el = (Date.now() - tr) / 1000;
            if (shotsAt.length && el >= shotsAt[0]) { shot(out, `restart-${shotsAt.shift()}s`); }
            if (el > 240) break;
            await sleep(1_000);
        }
    }

    // 4. The end state.
    const end = await snapshot();
    listing(out, "4-end");
    verdict.end = {
        live: end.live,
        staged: end.staged,
        mains: end.mains,
        beacon: end.beacon,
        codesignLive: codesign(LIVE_APP),
        codesignStaged: end.staged.map(x => ({ app: x.app, codesign: codesign(x.app) }))
    };
    const restartMs = verdict.restartAt ? Date.parse(verdict.restartAt) : null;
    const after = iso => (iso && restartMs !== null ? Date.parse(iso) >= restartMs : false);
    verdict.sublineLoadedAfterRestart = after(end.beacon?.loadedAt);
    verdict.sublineMainAfterRestart = after(end.beacon?.startedAt);
    // The mod's main process (native.ts noteLaunchWhenPrimary) stamps startedAt
    // in a beacon that exists (the workflow seeds one): no login needed. The old
    // patched Discord stamps it too before it hands over to ShipIt, so only a
    // stamp AFTER the swap counts for the new Discord.
    verdict.sublineMainAfterSwap = !!(verdict.swappedAfterRestartAt && end.beacon?.startedAt && Date.parse(end.beacon.startedAt) >= Date.parse(verdict.swappedAfterRestartAt));
    verdict.discordUpAtEnd = end.mains.length > 0;
    verdict.launchesAfterRestart = (await import("node:fs")).readFileSync(timelineFile, "utf8").split("\n")
        .filter(l => l > `${verdict.restartAt}` && / main: \d+@/.test(l)).map(l => / main: (\d+)@/.exec(l)[1]).filter((p, i, a) => a.indexOf(p) === i).length;
    verdict.liveRunsFrom = end.mains.map(m => m.exe);
    verdict.updatedInApplications = newer(end.live.version, verdict.startVersion);
    verdict.liveIsOurStub = end.live.asar === "stub" && !!end.live.loader && end.live.loader.startsWith(resolve(opt("mod", "")));
    verdict.liveHasBackup = !!end.live.backup;
    if (verdict.hook?.done && verdict.hook.after && end.live.asarFile) {
        const hookedInode = /#(\d+)\)/.exec(verdict.hook.after)?.[1];
        verdict.swapKind = hookedInode && String(end.live.asarFile.inode) === hookedInode ? "move (same app.asar inode)" : "copy or re-download (new app.asar inode)";
    }

    // The signal itself (waiting-control): the helper's repair of the clean new
    // Discord, then a restart: Subline's beacon must show the plugin loaded.
    // Proves that "loaded: false" above is a real absence, not a blind check.
    if (mode === "waiting-control" && end.mains.length > 0) {
        const repaired = await patchApp(LIVE_APP);
        await quitDiscord();
        const ts = Date.now();
        openDiscord(out, "signal");
        let b = null;
        for (let i = 0; i < 150; i++) {
            await poll();
            b = beacon();
            if ((b?.loadedAt && Date.parse(b.loadedAt) >= ts) || (b?.startedAt && Date.parse(b.startedAt) >= ts)) break;
            await sleep(1_000);
        }
        shot(out, "signal");
        verdict.signal = { repaired: repaired.ok ? "ok" : repaired.code, version: (await appState(LIVE_APP)).version, loadedAt: b?.loadedAt ?? null, startedAt: b?.startedAt ?? null, ok: !!(b?.startedAt && Date.parse(b.startedAt) >= ts) };
        log(`SIGNAL ${JSON.stringify(verdict.signal)}`);
    }

    // The answer, in words.
    let result;
    if (verdict.path === "no-update") result = "COULD NOT TEST: Discord applied no update and staged none";
    else if (isControl) {
        result = verdict.updatedInApplications && end.live.asar === "original" && !verdict.sublineLoadedAfterRestart
            ? "GAP SHOWN: Discord updated with a clean app.asar and started without Subline"
            : verdict.updatedInApplications && verdict.liveIsOurStub
                ? "NO GAP: the update kept our stub (unexpected for a control)"
                : !verdict.updatedInApplications ? "NOT UPDATED: /Applications kept " + end.live.version : "UNCLEAR: see the timeline";
    } else if (!verdict.hook?.done) result = "COULD NOT TEST: " + (verdict.hook?.why ?? verdict.hook?.result?.message ?? "the hook was not applied");
    else if (verdict.updatedInApplications && verdict.liveIsOurStub && verdict.liveHasBackup && (verdict.sublineLoadedAfterRestart || verdict.sublineMainAfterSwap) && verdict.discordUpAtEnd) result = "ACCEPTED: Discord swapped in the hooked copy and started " + end.live.version + " WITH Subline";
    else if (verdict.updatedInApplications && verdict.liveIsOurStub && verdict.liveHasBackup) result = "SWAPPED WITH OUR STUB, but Subline's load after the restart was not seen";
    else if (verdict.updatedInApplications && end.live.asar === "original") result = "REFUSED OR REPLACED: Discord updated but with a clean app.asar (the hooked copy was not used)";
    else if (!verdict.updatedInApplications) result = "REFUSED: /Applications kept " + end.live.version + (verdict.discordUpAtEnd ? "" : `, and Discord is NOT running at the end (${verdict.launchesAfterRestart} launches seen after the restart)`);
    else result = "UNCLEAR: see the timeline";
    verdict.result = result;
    log(`RESULT ${result}`);
    writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict, null, 2) + "\n");

    const row = (k, v) => `| ${k} | ${String(v ?? "").replace(/[|\n]/g, " ")} |`;
    const md = [
        `### ${mode}: ${result}`,
        "",
        "| What | Seen |",
        "|---|---|",
        row("Update path at a cold start", verdict.path + (verdict.stagedSeenAt ? ` (staged ${verdict.stagedVersion} seen ${verdict.stagedSeenAt}, waited ${verdict.stagedWaitedS}s)` : "")),
        row("Start", short(verdict.startLive) + `, codesign ${verdict.codesignBefore}`),
        row("Subline at the cold start (proves the signal)", `loadedAt ${verdict.beaconAtColdStart?.loadedAt ?? "none"}, startedAt ${verdict.beaconAtColdStart?.startedAt ?? "none"}`),
        ...(waiting ? [row("Waiting state (built from the cold start)", verdict.waitingState)] : []),
        ...(isHook ? [row("Hook into the staged copy", verdict.hook?.done ? `${verdict.hook.after}; codesign ${verdict.hook.codesignBefore} -> ${verdict.hook.codesignAfter}` : verdict.hook?.why ?? JSON.stringify(verdict.hook?.result))] : []),
        row("Quit", verdict.quit),
        row("After quit (before reopening)", verdict.afterQuit ? short(verdict.afterQuit.live) : "-"),
        row("End: /Applications", short(end.live) + `, codesign ${verdict.end.codesignLive}`),
        row("End: staged copies", end.staged.map(x => `${x.app.replace(USER_DATA + "/", "")} ${short(x)}`).join("; ") || "none"),
        row("End: main process runs from", verdict.liveRunsFrom.join(", ") || "none"),
        row("Subline after the restart", `mod in the main process after the swap: ${verdict.sublineMainAfterSwap} (startedAt ${end.beacon?.startedAt ?? "-"}, swap at ${verdict.swappedAfterRestartAt ?? "none"}), restart at ${verdict.restartAt ?? "-"}`),
        row("Discord at the end", `${verdict.discordUpAtEnd ? "running" : "NOT running"}; Discord launches seen after the restart: ${verdict.launchesAfterRestart}`),
        ...(verdict.swapKind ? [row("Swap kind", verdict.swapKind)] : []),
        ...(verdict.signal ? [row("Signal check: helper-style repair of the new Discord + restart", `Subline's main process ran in ${verdict.signal.version}: ${verdict.signal.ok} (startedAt ${verdict.signal.startedAt ?? "-"}; plugin loadedAt ${verdict.signal.loadedAt ?? "-"}: the plugin starts only after login; repair ${verdict.signal.repaired})`)] : []),
        ""
    ].join("\n");
    writeFileSync(join(out, "summary.md"), md);
}

/**
 * delta-control | delta-subline: the COLD-START PARTIAL update.
 *
 * Discord picks its partial host update ("…/0.0.422/from/0.0.421") only when
 * its installer database (installer.db, one key_values table) records the
 * running host as installed: a fresh install has no record, so the runner
 * always got the full package (from_version: None). A user's Discord has the
 * record (the updater installed that version itself). This writes that record
 * the way Discord stores it (host/app/stable/osx/<arch>: host_version,
 * install_state "Installed", distro_manifest of the app's files as New/Sha256
 * and Link entries, no modules, so the update is required and the splash
 * waits), puts the clean old host into app-<ver>/Discord.app as the updater
 * leaves it, and, for delta-subline only, patches /Applications with the
 * helper's own patchInstall. Then ONE cold start, watched for up to 6 min: no
 * user restart. The control (no patch) shows the partial path is really taken.
 */
function appManifest(app) {
    const files = {};
    const walk = (dir, rel) => {
        for (const d of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const p = join(dir, d.name);
            const r = rel + "/" + d.name;
            if (d.isSymbolicLink()) files[r] = { Link: readlinkSync(p) };
            else if (d.isDirectory()) walk(p, r);
            else if (d.isFile()) files[r] = { New: { Sha256: createHash("sha256").update(readFileSync(p)).digest("hex") } };
        }
    };
    walk(app, "Discord.app");
    return files;
}

function seedInstallerDb(version, files, arch) {
    mkdirSync(USER_DATA, { recursive: true });
    const db = join(USER_DATA, "installer.db");
    rmSync(db, { force: true });
    const host = { name: "app", release_channel: "stable", platform: "osx", arch };
    const entry = [{ host_version: { host, version }, install_state: "Installed", distro_manifest: { manifest_version: 1, files }, modules: [] }];
    const q = v => "'" + v.replace(/'/g, "''") + "'";
    const sql = [
        "CREATE TABLE key_values (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL);",
        `INSERT INTO key_values VALUES (${q("install_id")}, ${q(JSON.stringify(randomUUID()))});`,
        `INSERT INTO key_values VALUES (${q(`host/app/stable/osx/${arch}`)}, ${q(JSON.stringify(entry))});`,
        ""
    ].join("\n");
    const r = spawnSync("sqlite3", [db], { input: sql, encoding: "utf8" });
    const check = spawnSync("sqlite3", [db, "select key, length(value) from key_values"], { encoding: "utf8" });
    return { status: r.status, error: (r.stderr ?? "").trim().slice(0, 200), rows: (check.stdout ?? "").trim().split("\n") };
}

const UPDATER_LOG = join(USER_DATA, "logs", "Discord_updater_rCURRENT.log");
function updaterLines() {
    try {
        return readFileSync(UPDATER_LOG, "utf8").split("\n");
    } catch {
        return [];
    }
}
function keyLine(l) {
    return l.replace(/HostTaskIdentifier \{ version: HostVersionIdentifier \{ host: HostIdentifier \{[^}]*\}, version: /, "")
        .replace(/\b([0-9a-f]{8})[0-9a-f]{56}\b/g, "$1…")
        .replace(/ \+00:00\] INFO \[updater_client(::\w+)*\]:/, "]")
        .replace(/, skip_module_delta: \{\}, skip_all_module_delta: false/, "")
        .replace(/, manifest_timeout_ms: None, allow_interleaved_install_progress: true/, "")
        .slice(0, 330);
}

async function runColdDelta(mode, out) {
    const subline = mode === "delta-subline";
    const oldApp = resolve(opt("old-app", ""));
    const verdict = { mode, setup: {}, notes: [] };
    const arch = process.arch === "arm64" ? "arm64" : "x64";

    // 0. The user's state before the cold start.
    if (discordMains().length > 0) await quitDiscord();
    rmSync(LIVE_APP, { recursive: true, force: true });
    const cp = spawnSync("ditto", [oldApp, LIVE_APP], { encoding: "utf8" });
    const versionText = plist(LIVE_APP, "CFBundleShortVersionString");
    const version = String(versionText).split(".").map(Number);
    const files = appManifest(LIVE_APP);
    for (const n of (existsSync(USER_DATA) ? readdirSync(USER_DATA) : []).filter(n => /^\.?app-\d/.test(n))) rmSync(join(USER_DATA, n), { recursive: true, force: true });
    const hostCopy = join(USER_DATA, `app-${versionText}`, "Discord.app");
    mkdirSync(join(USER_DATA, `app-${versionText}`), { recursive: true });
    const cp2 = spawnSync("ditto", [oldApp, hostCopy], { encoding: "utf8" });
    const db = seedInstallerDb(version, files, arch);
    const asarHash = files["Discord.app/Contents/Resources/app.asar"]?.New?.Sha256 ?? null;
    verdict.setup = { liveCopied: cp.status, hostCopy: hostCopy.replace(homedir(), "~"), hostCopied: cp2.status, version: versionText, arch, manifestFiles: Object.keys(files).length, appAsarSha256: asarHash, db };
    if (subline) verdict.setup.patch = await patchApp(LIVE_APP);
    const first = await poll();
    verdict.startLive = first.live;
    verdict.codesignBefore = codesign(LIVE_APP);
    log(`SETUP ${JSON.stringify(verdict.setup)}`);
    log(`START mode=${mode} live=${short(first.live)} codesign=${verdict.codesignBefore}`);
    listing(out, "0-before");

    // 1. One cold start, no user action after it.
    const t0 = Date.now();
    verdict.coldStartAt = now();
    openDiscord(out, "cold");
    const pids = new Map();
    let swappedAt = null;
    const shotsAt = [8, 20, 45, 90, 180, 300];
    for (; ;) {
        const s = await poll();
        const el = (Date.now() - t0) / 1000;
        for (const m of s.mains) if (!pids.has(m.pid)) pids.set(m.pid, { at: now(), exe: m.exe.replace(homedir(), "~") });
        if (swappedAt === null && s.live.version && s.live.version !== versionText) {
            swappedAt = Date.now();
            verdict.swappedAt = now();
            verdict.swapAfterS = Math.round(el);
            log(`SWAPPED at the cold start: /Applications is now ${s.live.version}`);
            shot(out, "swapped");
        }
        if (shotsAt.length && el >= shotsAt[0]) shot(out, `cold-${shotsAt.shift()}s`);
        if (swappedAt !== null && Date.now() - swappedAt > 120_000) break;
        if (el > 360) { log("TIMEOUT 360 s after the cold start"); break; }
        await sleep(1_000);
    }

    // 2. The end state: does Discord stay up, on which version, and what the updater did.
    const end = await snapshot();
    shot(out, "end");
    listing(out, "4-end");
    const mainsLast = [];
    for (let i = 0; i < 30; i++) { mainsLast.push(discordMains().map(m => m.pid).join(",")); await sleep(1_000); }
    const lines = updaterLines();
    const key = lines.filter(l => /Starting updater main thread|Host to be installed|ERROR|skip_host_delta: true|UpdateMacOSHostVersion|required_update state|update_optional|Already up to date|Finishing pending installation|self_copy\]: (Copying|Running host copy)/.test(l)).map(keyLine);
    writeFileSync(join(out, "updater-key-lines.txt"), key.join("\n") + "\n");
    const fromOld = new RegExp(`from_version: Some\\(HostVersionTriple\\(${version.join(", ")}\\)\\)`);
    const iTried = lines.findIndex(l => /Host to be installed/.test(l) && fromOld.test(l));
    const iFailed = lines.findIndex(l => /ERROR .*Failed/.test(l) && fromOld.test(l));
    const iRetry = iFailed >= 0 ? lines.findIndex((l, i) => i > iFailed && /UpdateToLatest .*skip_host_delta: true/.test(l)) : -1;
    const iFull = lines.findIndex(l => /Host to be installed/.test(l) && /from_version: None/.test(l));
    verdict.updater = {
        partialTried: iTried >= 0,
        partialFailed: iFailed >= 0,
        partialFailure: iFailed >= 0 ? (/(PatchFailed\(.*?\)\))/.exec(lines[iFailed])?.[1] ?? lines[iFailed].slice(-300)).replace(/\b([0-9a-f]{8})[0-9a-f]{56}\b/g, "$1…") : null,
        fullRetryAfterFailure: iRetry >= 0,
        fullTried: iFull >= 0,
        shipItHandOffs: lines.filter(l => /UpdateMacOSHostVersion/.test(l)).length,
        updaterStarts: lines.filter(l => /Starting updater main thread/.test(l)).length,
        partialToFullS: iFailed >= 0 && iRetry >= 0 ? (Date.parse(lines[iRetry].slice(1, 27).replace(" ", "T") + "Z") - Date.parse(lines[iFailed].slice(1, 27).replace(" ", "T") + "Z")) / 1000 : null
    };
    verdict.launches = [...pids.entries()].map(([pid, v]) => `${pid}@${v.at.slice(11, 19)} ${v.exe.replace("/Contents/MacOS/Discord", "")}`);
    verdict.end = { live: end.live, staged: end.staged.map(x => short(x)), mains: end.mains, beacon: end.beacon, codesignLive: codesign(LIVE_APP) };
    verdict.discordUpAtEnd = end.mains.length > 0;
    verdict.stableLast30s = new Set(mainsLast).size === 1 && mainsLast[0] !== "";
    verdict.updated = newer(end.live.version, versionText);
    verdict.sublineAtColdStart = !!(end.beacon?.startedAt && Date.parse(end.beacon.startedAt) >= t0);
    verdict.sublineAfterSwap = !!(verdict.swappedAt && end.beacon?.startedAt && Date.parse(end.beacon.startedAt) >= Date.parse(verdict.swappedAt));

    const u = verdict.updater;
    const up = verdict.discordUpAtEnd && verdict.stableLast30s;
    const n = pids.size;
    let result;
    if (!u.partialTried) result = "PARTIAL PATH NOT TAKEN: the splash never tried the partial update (" + (u.fullTried ? "it took the full package" : "no host install seen") + ")";
    else if (!subline) result = !u.partialFailed && verdict.updated && up
        ? `PARTIAL APPLIED (control): ${versionText} -> ${end.live.version} at the cold start, Discord up, ${n} launches`
        : `UNCLEAR (control): partial failed=${u.partialFailed}, updated=${verdict.updated}, up=${up}`;
    else if (n > 4 || u.updaterStarts > 5) result = `LOOP: ${n} Discord launches, ${u.updaterStarts} updater starts; /Applications ${end.live.version}; up at the end: ${up}`;
    else if (u.partialFailed && u.fullRetryAfterFailure && verdict.updated && up) result = `FELL BACK TO FULL IN THE SAME START: partial refused, full ${end.live.version} installed, Discord up (${n} launches)`;
    else if (!verdict.updated && verdict.discordUpAtEnd) result = `NOT UPDATED: /Applications kept ${end.live.version}; Discord running (stall or old version: see the shots); partial failed=${u.partialFailed}, full retry=${u.fullRetryAfterFailure}`;
    else if (!verdict.discordUpAtEnd) result = `DISCORD NOT RUNNING at the end: /Applications ${end.live.version}, ${n} launches`;
    else result = "UNCLEAR: see the timeline";
    verdict.result = result;
    log(`RESULT ${result}`);
    writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict, null, 2) + "\n");

    const row = (k, v) => `| ${k} | ${String(v ?? "").replace(/[|\n]/g, " ")} |`;
    const md = [
        `### ${mode}: ${result}`,
        "",
        "| What | Seen |",
        "|---|---|",
        row("Setup", `${versionText} (${arch}), installer.db rows ${db.rows.join("; ")}, manifest ${verdict.setup.manifestFiles} files, host copy ${cp2.status === 0 ? "ok" : "failed"}${subline ? ", patch " + JSON.stringify(verdict.setup.patch) : ""}`),
        row("Start", short(verdict.startLive) + `, codesign ${verdict.codesignBefore}`),
        row("Partial tried / refused", `${u.partialTried} / ${u.partialFailed}${u.partialFailure ? ": " + u.partialFailure : ""}`),
        row("Full retry after the refusal", `${u.fullRetryAfterFailure}${u.partialToFullS !== null ? " (" + u.partialToFullS + " s later)" : ""}; full install seen: ${u.fullTried}`),
        row("ShipIt hand-offs / updater starts", `${u.shipItHandOffs} / ${u.updaterStarts}`),
        row("Swap into /Applications", verdict.swappedAt ? `${verdict.swapAfterS} s after the cold start` : "none"),
        row("Discord launches (main pids)", `${n}: ${verdict.launches.join(", ")}`),
        row("End: /Applications", short(end.live) + `, codesign ${verdict.end.codesignLive}`),
        row("End: Discord", `${verdict.discordUpAtEnd ? "running" : "NOT running"}; same main pid for the last 30 s: ${verdict.stableLast30s}; runs from ${end.mains.map(m => m.exe).join(", ") || "-"}`),
        row("Subline's main process", `at the cold start: ${verdict.sublineAtColdStart}; after the swap: ${verdict.sublineAfterSwap} (startedAt ${end.beacon?.startedAt ?? "-"})`),
        "",
        "Updater log (key lines):",
        "",
        "```",
        ...key.slice(0, 45),
        "```",
        ""
    ].join("\n");
    writeFileSync(join(out, "summary.md"), md);
}

dist = opt("dist") ? resolve(opt("dist")) : undefined;
if (command === "run") await run();
else if (command === "patch") console.log(JSON.stringify(await patchApp(resolve(argv[1]))));
else if (command === "install-mod") {
    // The helper's own copy step (modInstall.ts installModBundle) into --mod.
    const { installModBundle } = await import(pathToFileURL(join(dist, "app", "modInstall.js")).href);
    const r = installModBundle({ sourceDir: resolve(argv[1]), destDir: resolve(opt("mod")) });
    console.log(JSON.stringify(r.ok ? { ok: true, buildId: r.value.buildId, pluginVersion: r.value.pluginVersion } : { ok: false, code: r.error?.code, message: r.error?.message }));
    if (!r.ok) process.exit(1);
} else if (command === "state") console.log(JSON.stringify(await appState(resolve(argv[1]))));
else {
    console.error("usage: discordUpdateHook.mjs run|patch|state ... (see the header)");
    process.exit(64);
}
