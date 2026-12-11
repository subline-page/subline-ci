/**
 * BRING AN OLD COMPUTER'S HELPER UP TO THE GUARD (0.2.15).
 *
 * The guard (installer src/helper/guard.ts) lives in the APP. Apps from 0.2.12
 * to 0.2.14 cannot update themselves, and the feed replaces only the mod. This
 * file is in the mod, so it reaches them: from Discord's main process, every
 * few minutes (with the helper ask, native.ts), it checks whether the
 * registered helper is a guard, and when it is not, makes it one.
 *
 * macOS. Discord must NOT write into /Applications/Subline.app: that bundle is
 * another developer's (Subline's team), and macOS App Management blocks the
 * write and shows a notification. So this:
 *   1. downloads the feed's Subline dmg (size and SHA-256 from the feed, a
 *      Subline release host only), opens it read-only and copies Subline.app
 *      into Subline's OWN folder (Application Support/Subline/guard-staging);
 *   2. checks the copy: codesign (deep, strict), Subline's team L6X42YFVTT and
 *      bundle id com.subline.installer, Gatekeeper says notarized, the version
 *      the feed names, and the app itself starts (`--self-check`);
 *   3. moves it to guard/Subline.app (the old copy aside first, put back if
 *      the move fails), writes guard-copy.json (names the user's own app);
 *   4. points the LaunchAgent at the copy: only the program path in the plist
 *      changes, the old plist is kept, launchctl bootout + bootstrap, and the
 *      registration is read back. Anything failing puts the OLD plist back and
 *      loads it again: the computer never ends with no helper.
 * The copy, run by launchd (so it acts as itself, not as Discord), brings
 * /Applications/Subline.app up to date with its own app update (same team:
 * allowed), points the LaunchAgent back and the next run removes the copy
 * (installer src/helper/guardCopy.ts).
 *
 * Also: a LaunchAgent that is GONE (a cleaner app removed it) while the
 * user's Subline.app is a guard is registered again (case 23), and a user who
 * opened the old app (which re-points the LaunchAgent at itself) is pointed
 * back at the existing copy without a new download (case 28).
 *
 * Never when: Subline does not manage this Discord (no mod folder), the user's
 * Subline.app is gone (the Trash = uninstall, case 20), the helper is running
 * right now (bootout would stop it mid-repair), or a failure waits its
 * backoff (30 min, doubling, at most 12 h).
 *
 * Windows. No App Management. The feed's installer is downloaded (size and
 * SHA-256), and a hidden PowerShell started outside Discord (WMI) backs up
 * the install folder, runs the installer silently (/S), checks the new
 * Subline.exe's version, puts the backup back on any failure and makes sure
 * the helper's scheduled task exists. The same script the 0.2.15 app uses
 * for its own update (installer appUpdate.ts renderWindowsUpdateScript); an
 * installer test proves the two are identical.
 *
 * MAIN PROCESS ONLY. NOTHING HERE THROWS, and nothing here ever blocks
 * Discord: it runs after start, in the background, one at a time.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { compareVersions } from "./appNotice";
import { readAppVersionSync } from "./appSignals";
import { HELPER_LABEL, HELPER_TASK_NAME, RELEASE_FEED_URL } from "./helperKick";
import { statusDirFor } from "./statusFile";

/* Restated from the installer (the plugin cannot import it). Stable contracts. */
/** installer guardCopy.ts GUARD_COPY_DIRNAME / GUARD_COPY_RECORD / format. */
export const GUARD_COPY_DIRNAME = "guard";
export const GUARD_COPY_RECORD = "guard-copy.json";
/** installer appUpdate.ts MAC_TEAM_ID / MAC_BUNDLE_ID / SELF_CHECK_FLAG. */
export const MAC_TEAM_ID = "L6X42YFVTT";
export const MAC_BUNDLE_ID = "com.subline.installer";
export const SELF_CHECK_FLAG = "--self-check";
/** installer release.ts ALLOWED_RELEASE_HOSTS. */
export const RELEASE_HOSTS: readonly string[] = ["github.com", "api.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];
/** installer launchAgent.ts DEFAULT_INTERVAL_SECONDS and HELPER_FLAG. */
export const HELPER_INTERVAL_SECONDS = 300;
export const HELPER_FLAG = "--helper";

/** The first app with the guard. */
export const GUARD_APP_VERSION = "0.2.15";
export const UPGRADE_MEMORY_FILE = "helper-upgrade.json";
export const STAGING_DIRNAME = "guard-staging";
export const WIN_DIRNAME = "guard-upgrade";
export const RETRY_BASE_MS = 30 * 60_000;
export const RETRY_MAX_MS = 12 * 60 * 60_000;
/** A Windows hand-off with no result after this long counts as failed. */
export const HANDOFF_LOST_MS = 60 * 60_000;
/** Another Discord's attempt holding the lock longer than this is dead. */
export const LOCK_STALE_MS = 30 * 60_000;
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024;

/* ======================================================== the feed's app == */

export interface AppDownload { name: string; url: string; bytes: number; sha256: string }

export function isReleaseUrl(url: string): boolean {
    try {
        const u = new URL(url);
        return u.protocol === "https:" && RELEASE_HOSTS.includes(u.hostname);
    } catch {
        return false;
    }
}

/** The feed's app version and this computer's download, or null. Strict, like installer parseAppRelease. */
export function feedAppFor(raw: string | null, platform: NodeJS.Platform, arch: string): { version: string; download: AppDownload } | null {
    if (raw === null) return null;
    try {
        const doc = JSON.parse(raw) as { product?: unknown; app?: any };
        if (doc?.product !== "subline" || !doc.app || typeof doc.app !== "object") return null;
        const version = doc.app.version;
        if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return null;
        const d = platform === "darwin" ? doc.app.mac?.[arch === "arm64" ? "arm64" : "x64"] : platform === "win32" ? doc.app.win?.x64 : undefined;
        if (!d || typeof d !== "object") return null;
        if (typeof d.name !== "string" || !/^[\w.-]+$/.test(d.name)) return null;
        if (typeof d.url !== "string" || !isReleaseUrl(d.url)) return null;
        if (typeof d.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(d.sha256)) return null;
        if (typeof d.bytes !== "number" || !Number.isSafeInteger(d.bytes) || d.bytes <= 0 || d.bytes > MAX_DOWNLOAD_BYTES) return null;
        return { version, download: { name: d.name, url: d.url, bytes: d.bytes, sha256: d.sha256 } };
    } catch {
        return null;
    }
}

/* ============================================================== memory == */

export interface UpgradeMemory {
    format: 1;
    failures: number;
    nextTryAt: number | null;
    lastError: string | null;
    lastResult: string | null;
    at: number | null;
    /** Windows: the installer was started for this version, at this time. */
    handedOffTo: string | null;
    handedOffAt: number | null;
}

export function emptyUpgradeMemory(): UpgradeMemory {
    return { format: 1, failures: 0, nextTryAt: null, lastError: null, lastResult: null, at: null, handedOffTo: null, handedOffAt: null };
}

export function parseUpgradeMemory(text: string | null): UpgradeMemory {
    const m = emptyUpgradeMemory();
    if (text === null) return m;
    try {
        const v = JSON.parse(text) as Record<string, unknown>;
        if (!v || typeof v !== "object") return m;
        const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
        const str = (x: unknown, n = 300) => (typeof x === "string" ? x.slice(0, n) : null);
        m.failures = Math.min(num(v.failures) ?? 0, 100);
        m.nextTryAt = num(v.nextTryAt);
        m.lastError = str(v.lastError);
        m.lastResult = str(v.lastResult, 60);
        m.at = num(v.at);
        m.handedOffTo = typeof v.handedOffTo === "string" && /^\d+\.\d+\.\d+$/.test(v.handedOffTo) ? v.handedOffTo : null;
        m.handedOffAt = num(v.handedOffAt);
        return m;
    } catch {
        return m;
    }
}

export function retryDelayMs(failures: number): number {
    return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

/** A wait that is due, or one the clock put absurdly far ahead (a clock that jumped), is over. */
export function inBackoff(m: UpgradeMemory, now: number): boolean {
    return m.nextTryAt !== null && m.nextTryAt > now && m.nextTryAt - now <= RETRY_MAX_MS;
}

/* ============================================================ the plist == */

function xml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function unxml(value: string): string {
    return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/** The program the LaunchAgent runs (ProgramArguments' first string), or null. */
export function plistProgram(text: string | null): string | null {
    if (text === null) return null;
    const m = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(text);
    return m ? unxml(m[1]!) : null;
}

/** The .app a program path is inside, or null. */
export function appOfProgram(program: string | null): string | null {
    if (program === null) return null;
    const m = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(program);
    return m ? m[1]! : null;
}

/**
 * The plist that runs `program`: the old one with only the program path
 * changed when there is one (its WatchPaths stay), else the installer's own
 * plist with no WatchPaths (the helper's first run writes the full one).
 * MUST match installer launchAgent.ts renderLaunchAgentPlist (a test checks).
 */
export function plistFor(program: string, old: string | null): string {
    const was = plistProgram(old);
    if (old !== null && was !== null) {
        const from = `<string>${xml(was)}</string>`;
        const at = old.indexOf(from);
        if (at >= 0 && old.indexOf(from, at + 1) < 0) return `${old.slice(0, at)}<string>${xml(program)}</string>${old.slice(at + from.length)}`;
    }
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xml(HELPER_LABEL)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xml(program)}</string>
        <string>${HELPER_FLAG}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>${HELPER_INTERVAL_SECONDS}</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>LowPriorityIO</key>
    <true/>
</dict>
</plist>
`;
}

export function bundleVersion(infoPlist: string | null): string | null {
    if (infoPlist === null) return null;
    const v = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(infoPlist)?.[1]?.trim() ?? "";
    return /^\d+\.\d+\.\d+$/.test(v) ? v : null;
}

/* ========================================================= the decision == */

export interface MacFacts {
    /** The LaunchAgent's program, or null (no plist). */
    program: string | null;
    copyApp: string;
    /** The copy's version when its executable is there. */
    copyVersion: string | null;
    /** The user's own Subline.app (never the copy), or null. */
    userApp: string | null;
    userVersion: string | null;
    /** The version of the app the LaunchAgent names. */
    registeredVersion: string | null;
}

export type MacDecision =
    | { act: "none"; why: "no-app" | "on-copy" | "current" | "backoff" }
    | { act: "register"; app: string; why: "registration-missing" | "back-to-copy" }
    | { act: "install-copy" };

const atLeast = (v: string | null, min: string) => v !== null && compareVersions(v, min) >= 0;

export function decideMac(f: MacFacts, memory: UpgradeMemory, now: number): MacDecision {
    // The Trash is how a Mac user uninstalls: never bring Subline back.
    if (f.userApp === null) return { act: "none", why: "no-app" };
    const onCopy = f.program !== null && f.program.startsWith(`${f.copyApp}/`);
    if (onCopy && atLeast(f.copyVersion, GUARD_APP_VERSION)) return { act: "none", why: "on-copy" };
    if (!onCopy && f.program !== null && atLeast(f.registeredVersion, GUARD_APP_VERSION)) return { act: "none", why: "current" };
    if (inBackoff(memory, now)) return { act: "none", why: "backoff" };
    if (f.program === null && atLeast(f.userVersion, GUARD_APP_VERSION)) return { act: "register", app: f.userApp, why: "registration-missing" };
    if (atLeast(f.copyVersion, GUARD_APP_VERSION)) return { act: "register", app: f.copyApp, why: "back-to-copy" };
    return { act: "install-copy" };
}

export type WinDecision =
    | { act: "none"; why: "current" | "backoff" | "waiting" }
    | { act: "collect" }
    | { act: "install" };

export function decideWin(installedVersion: string | null, memory: UpgradeMemory, now: number): WinDecision {
    if (atLeast(installedVersion, GUARD_APP_VERSION)) return { act: "none", why: "current" };
    if (memory.handedOffTo !== null && memory.handedOffAt !== null) {
        return now - memory.handedOffAt < HANDOFF_LOST_MS && now >= memory.handedOffAt ? { act: "none", why: "waiting" } : { act: "collect" };
    }
    if (inBackoff(memory, now)) return { act: "none", why: "backoff" };
    return { act: "install" };
}

/* =========================================================== the ports == */

export interface RunResult { code: number | null; stdout: string; stderr: string }

export interface UpgradePorts {
    platform: NodeJS.Platform;
    arch: string;
    uid: number | null;
    home: string;
    productDir: string | null;
    now(): number;
    exists(path: string): boolean;
    readText(path: string): string | null;
    /** Write beside, then rename over. */
    writeAtomic(path: string, text: string): boolean;
    rename(from: string, to: string): boolean;
    remove(path: string): void;
    mkdirp(path: string): boolean;
    /** Create `path` only if it does not exist (a lock). */
    createExclusive(path: string, text: string): boolean;
    mtimeOf(path: string): number | null;
    run(file: string, args: string[], timeoutMs: number): Promise<RunResult>;
    fetchText(url: string): Promise<string | null>;
    /** Download to `dest`; null when the size and SHA-256 match, else why not. */
    download(d: AppDownload, dest: string): Promise<string | null>;
    /** Windows: the installed app's version (app-version.json), or null (old). */
    installedAppVersion(): string | null;
    log(event: string, data?: Record<string, unknown>): void;
}

export type UpgradeResult =
    | "not-desktop" | "not-managed" | "busy" | "locked" | "helper-running"
    | "no-app" | "on-copy" | "current" | "backoff" | "waiting" | "no-feed-app" | "no-task"
    | "registered" | "copy-installed" | "handed-off" | "installed" | "failed";

const LAUNCHCTL = "/bin/launchctl";

/* ============================================================ the flow == */

/** One check, and the one step it calls for. Never throws. */
export async function runHelperUpgradeWith(p: UpgradePorts): Promise<UpgradeResult> {
    try {
        if (p.platform !== "darwin" && p.platform !== "win32") return "not-desktop";
        if (p.productDir === null) return "not-desktop";
        // Subline manages this Discord only when its mod folder is there.
        if (!p.exists(join(p.productDir, "mod"))) return "not-managed";
        return p.platform === "darwin" ? await macFlow(p, p.productDir) : await winFlow(p, p.productDir);
    } catch (e) {
        p.log("upgrade-error", { cause: String((e as Error)?.message ?? e).slice(0, 200) });
        return "failed";
    }
}

function memoryPath(productDir: string): string { return join(productDir, UPGRADE_MEMORY_FILE); }

function saveMemory(p: UpgradePorts, productDir: string, m: UpgradeMemory): void {
    if (!p.writeAtomic(memoryPath(productDir), `${JSON.stringify(m, null, 4)}\n`)) p.log("memory-not-saved");
}

function fail(p: UpgradePorts, productDir: string, m: UpgradeMemory, why: string): "failed" {
    const now = p.now();
    m.failures += 1;
    m.nextTryAt = now + retryDelayMs(m.failures);
    m.lastError = why.slice(0, 300);
    m.lastResult = "failed";
    m.at = now;
    saveMemory(p, productDir, m);
    p.log("upgrade-failed", { why, failures: m.failures });
    return "failed";
}

function succeed<T extends UpgradeResult>(p: UpgradePorts, productDir: string, m: UpgradeMemory, result: T): T {
    m.failures = 0;
    m.nextTryAt = null;
    m.lastError = null;
    m.lastResult = result;
    m.at = p.now();
    saveMemory(p, productDir, m);
    p.log(`upgrade-${result}`);
    return result;
}

/** Hold the lock for `fn` (two Discords, Stable and PTB, may both ask). */
async function withLock(p: UpgradePorts, productDir: string, fn: () => Promise<UpgradeResult>): Promise<UpgradeResult> {
    const lock = join(productDir, "helper-upgrade.lock");
    if (!p.createExclusive(lock, String(p.now()))) {
        const at = p.mtimeOf(lock);
        if (at !== null && p.now() - at < LOCK_STALE_MS && at <= p.now()) return "locked";
        p.remove(lock);
        if (!p.createExclusive(lock, String(p.now()))) return "locked";
    }
    try {
        return await fn();
    } finally {
        p.remove(lock);
    }
}

function macFacts(p: UpgradePorts, productDir: string): { facts: MacFacts; plistPath: string; plistText: string | null; record: string | null } {
    const plistPath = join(p.home, "Library", "LaunchAgents", `${HELPER_LABEL}.plist`);
    const plistText = p.readText(plistPath);
    const program = plistProgram(plistText);
    const copyApp = join(productDir, GUARD_COPY_DIRNAME, "Subline.app");
    const versionOf = (app: string | null) => (app === null ? null : bundleVersion(p.readText(join(app, "Contents", "Info.plist"))));
    const isApp = (app: string | null) => app !== null && app !== copyApp && p.exists(join(app, "Contents", "MacOS", "Subline"));
    let recorded: string | null = null;
    try {
        const r = JSON.parse(p.readText(join(productDir, GUARD_COPY_RECORD)) ?? "null") as { installedApp?: unknown } | null;
        recorded = typeof r?.installedApp === "string" && /\/Subline\.app$/.test(r.installedApp) ? r.installedApp : null;
    } catch { recorded = null; }
    const registeredApp = appOfProgram(program);
    const candidates = [recorded, registeredApp, "/Applications/Subline.app", join(p.home, "Applications", "Subline.app")];
    const userApp = candidates.find(isApp) ?? null;
    const copyVersion = p.exists(join(copyApp, "Contents", "MacOS", "Subline")) ? versionOf(copyApp) : null;
    return {
        facts: { program, copyApp, copyVersion, userApp, userVersion: versionOf(userApp), registeredVersion: registeredApp !== null && p.exists(join(registeredApp, "Contents", "MacOS")) ? versionOf(registeredApp) : null },
        plistPath, plistText, record: recorded
    };
}

async function macFlow(p: UpgradePorts, productDir: string): Promise<UpgradeResult> {
    const memory = parseUpgradeMemory(p.readText(memoryPath(productDir)));
    const first = macFacts(p, productDir);
    const decision = decideMac(first.facts, memory, p.now());
    if (decision.act === "none") return decision.why;
    if (p.uid === null) return "not-desktop";
    return withLock(p, productDir, async () => {
        if (await helperRunning(p)) return "helper-running";
        const { facts, plistPath, plistText } = macFacts(p, productDir);
        let app: string;
        if (decision.act === "install-copy") {
            const feed = feedAppFor(await p.fetchText(RELEASE_FEED_URL), p.platform, p.arch);
            if (feed === null || compareVersions(feed.version, GUARD_APP_VERSION) < 0) return "no-feed-app";
            const made = await installCopy(p, productDir, feed, facts);
            if (made !== null) return fail(p, productDir, memory, made);
            app = facts.copyApp;
        } else {
            app = decision.app;
        }
        const reg = await register(p, plistPath, plistText, join(app, "Contents", "MacOS", "Subline"));
        if (reg !== null) return fail(p, productDir, memory, reg);
        return succeed(p, productDir, memory, decision.act === "install-copy" ? "copy-installed" : "registered");
    });
}

async function helperRunning(p: UpgradePorts): Promise<boolean> {
    const out = await p.run(LAUNCHCTL, ["print", `gui/${p.uid}/${HELPER_LABEL}`], 15_000);
    return out.code === 0 && /^\s*state = running\s*$/m.test(out.stdout);
}

/** Make, check and place the copy. Null on success, else why. The staging folder is always removed. */
async function installCopy(p: UpgradePorts, productDir: string, feed: { version: string; download: AppDownload }, facts: MacFacts): Promise<string | null> {
    const stage = join(productDir, STAGING_DIRNAME);
    p.remove(stage);
    if (!p.mkdirp(stage)) return "staging-not-created";
    try {
        const dmg = join(stage, "Subline.dmg");
        const got = await p.download(feed.download, dmg);
        if (got !== null) return `download:${got}`;
        const mount = join(stage, "mnt");
        if (!p.mkdirp(mount)) return "mount-point-not-created";
        const staged = join(stage, "Subline.app");
        const attach = await p.run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount, dmg], 300_000);
        if (attach.code !== 0) return `hdiutil-attach:${attach.stderr.trim().slice(0, 120)}`;
        try {
            const copy = await p.run("/usr/bin/ditto", [join(mount, "Subline.app"), staged], 600_000);
            if (copy.code !== 0) return `ditto:${copy.stderr.trim().slice(0, 120)}`;
        } finally {
            const det = await p.run("/usr/bin/hdiutil", ["detach", mount], 60_000);
            if (det.code !== 0) await p.run("/usr/bin/hdiutil", ["detach", "-force", mount], 60_000);
        }
        const bad = await checkApp(p, staged, feed.version, stage);
        if (bad !== null) return bad;
        // Place it: the old copy aside, the new one in, the old one back if that fails.
        const guardDir = dirname(facts.copyApp);
        if (!p.mkdirp(guardDir)) return "guard-folder-not-created";
        const aside = `${facts.copyApp}.old`;
        p.remove(aside);
        const hadOld = p.exists(facts.copyApp);
        if (hadOld && !p.rename(facts.copyApp, aside)) return "old-copy-not-moved";
        if (!p.rename(staged, facts.copyApp)) {
            if (hadOld) p.rename(aside, facts.copyApp);
            return "copy-not-placed";
        }
        p.remove(aside);
        const record = { format: 1, installedApp: facts.userApp, version: feed.version, at: p.now() };
        if (!p.writeAtomic(join(productDir, GUARD_COPY_RECORD), `${JSON.stringify(record, null, 4)}\n`)) return "record-not-written";
        return null;
    } finally {
        p.remove(stage);
    }
}

/** codesign, team, bundle id, notarized, version, and it starts. Null when all hold. */
export async function checkApp(p: UpgradePorts, app: string, version: string, workDir: string): Promise<string | null> {
    const verify = await p.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], 300_000);
    if (verify.code !== 0) return "codesign-refused";
    const shown = await p.run("/usr/bin/codesign", ["--display", "--verbose=2", app], 60_000);
    const text = `${shown.stdout}\n${shown.stderr}`;
    const team = /^TeamIdentifier=(\S+)$/m.exec(text)?.[1] ?? null;
    const id = /^Identifier=(\S+)$/m.exec(text)?.[1] ?? null;
    if (team !== MAC_TEAM_ID) return `team:${team ?? "none"}`;
    if (id !== MAC_BUNDLE_ID) return `bundle:${id ?? "none"}`;
    const assess = await p.run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", app], 300_000);
    const said = `${assess.stdout}\n${assess.stderr}`;
    if (assess.code !== 0 || !(/source=Notarized Developer ID/.test(said) || /override=security disabled/.test(said))) return "not-notarized";
    if (bundleVersion(p.readText(join(app, "Contents", "Info.plist"))) !== version) return "wrong-version";
    const out = join(workDir, "self-check.json");
    await p.run(join(app, "Contents", "MacOS", "Subline"), [`${SELF_CHECK_FLAG}=${out}`], 120_000);
    let ran: unknown = null;
    try { ran = (JSON.parse(p.readText(out) ?? "null") as { version?: unknown } | null)?.version; } catch { ran = null; }
    if (ran !== version) return "self-check-failed";
    return null;
}

/**
 * Point the LaunchAgent at `program`. On any failure the old plist goes back
 * and is loaded again. Null on success, else why.
 */
export async function register(p: UpgradePorts, plistPath: string, old: string | null, program: string): Promise<string | null> {
    const domain = `gui/${p.uid}`;
    if (!p.mkdirp(dirname(plistPath))) return "launchagents-folder";
    if (!p.writeAtomic(plistPath, plistFor(program, old))) return "plist-not-written";
    await p.run(LAUNCHCTL, ["bootout", `${domain}/${HELPER_LABEL}`], 30_000);
    const boot = await p.run(LAUNCHCTL, ["bootstrap", domain, plistPath], 30_000);
    const shown = boot.code === 0 ? await p.run(LAUNCHCTL, ["print", `${domain}/${HELPER_LABEL}`], 15_000) : null;
    if (shown !== null && shown.code === 0 && shown.stdout.includes(program)) return null;
    // Put the old registration back.
    if (old !== null) {
        if (p.writeAtomic(plistPath, old)) {
            await p.run(LAUNCHCTL, ["bootout", `${domain}/${HELPER_LABEL}`], 30_000);
            await p.run(LAUNCHCTL, ["bootstrap", domain, plistPath], 30_000);
        }
    } else {
        p.remove(plistPath);
    }
    return boot.code === 0 ? "not-loaded-after-bootstrap" : `bootstrap:${boot.code}:${boot.stderr.trim().slice(0, 100)}`;
}

/* ============================================================ Windows == */

/** installer appUpdate.ts psQuote, restated. */
export function psQuote(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

export interface WindowsScriptOptions { helperPid: number; setupPath: string; installDir: string; resultPath: string; taskXmlPath: string; version: string }

/** installer appUpdate.ts renderWindowsUpdateScript, restated line for line (an installer test compares them). */
export function renderWindowsUpgradeScript(o: WindowsScriptOptions): string {
    return [
        "$ErrorActionPreference = 'Stop'",
        `$helperPid = ${Math.max(0, Math.floor(o.helperPid))}`,
        `$setup = ${psQuote(o.setupPath)}`,
        `$installDir = ${psQuote(o.installDir)}`,
        `$backup = ${psQuote(`${o.installDir}.previous`)}`,
        `$result = ${psQuote(o.resultPath)}`,
        `$taskXml = ${psQuote(o.taskXmlPath)}`,
        `$version = ${psQuote(o.version)}`,
        "$taskName = '\\Subline\\Helper'",
        "function Write-Result([bool]$ok, [string]$reason) {",
        "  $doc = @{ format = 1; version = $version; ok = $ok; reason = $reason; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }",
        "  [IO.File]::WriteAllText($result, ($doc | ConvertTo-Json -Compress))",
        "}",
        "function Norm([string]$v) { if ($null -eq $v) { return '' }; return ($v.Trim() -replace '(\\.0)+$', '') }",
        "function Restore-Backup {",
        "  if (Test-Path -LiteralPath $backup) {",
        "    robocopy $backup $installDir /MIR /R:3 /W:2 /NFL /NDL /NJH /NJS /NP | Out-Null",
        "    if ($LASTEXITCODE -ge 8) { return \"restore-failed:$LASTEXITCODE\" }",
        "    return 'restored'",
        "  }",
        "  return 'no-backup'",
        "}",
        "function Ensure-Task {",
        "  schtasks /Query /TN $taskName 2>$null | Out-Null",
        "  if ($LASTEXITCODE -eq 0) { return 'task-ok' }",
        "  if (Test-Path -LiteralPath $taskXml) { schtasks /Create /TN $taskName /XML $taskXml /F 2>$null | Out-Null; if ($LASTEXITCODE -eq 0) { return 'task-restored' } }",
        "  return 'task-missing'",
        "}",
        "$backedUp = $false",
        "try {",
        "  if ($helperPid -gt 0) { try { Wait-Process -Id $helperPid -Timeout 600 -ErrorAction SilentlyContinue } catch { } }",
        "  schtasks /Query /TN $taskName /XML 2>$null | Out-File -LiteralPath $taskXml -Encoding unicode",
        "  if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }",
        "  robocopy $installDir $backup /MIR /R:3 /W:2 /NFL /NDL /NJH /NJS /NP | Out-Null",
        "  if ($LASTEXITCODE -ge 8) { Write-Result $false \"backup-failed:$LASTEXITCODE\"; exit 1 }",
        "  $backedUp = $true",
        "  $p = Start-Process -FilePath $setup -ArgumentList '/S' -PassThru -WindowStyle Hidden",
        "  if (-not $p.WaitForExit(900000)) { try { $p.Kill() } catch { }; throw 'the installer did not finish in 15 minutes' }",
        "  $exe = Join-Path $installDir 'Subline.exe'",
        "  $got = if (Test-Path -LiteralPath $exe) { (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion } else { '' }",
        "  if ((Norm $got) -ne (Norm $version)) { throw \"after the installer Subline.exe is '$got' (exit $($p.ExitCode))\" }",
        "  $task = Ensure-Task",
        "  Remove-Item -LiteralPath $setup -Force -ErrorAction SilentlyContinue",
        "  Write-Result $true \"installed;$task\"",
        "  exit 0",
        "} catch {",
        "  $why = $_.Exception.Message",
        "  $restore = if ($backedUp) { Restore-Backup } else { 'untouched' }",
        "  $task = Ensure-Task",
        "  Remove-Item -LiteralPath $setup -Force -ErrorAction SilentlyContinue",
        "  Write-Result $false \"$why;$restore;$task\"",
        "  exit 1",
        "}",
        ""
    ].join("\r\n");
}

/** The helper task's program (Subline.exe), from `schtasks /Query /XML`, or null. */
export function taskCommand(xmlText: string): string | null {
    const m = /<Command>([^<]+)<\/Command>/.exec(xmlText);
    if (!m) return null;
    const cmd = unxml(m[1]!.trim()).replace(/^"|"$/g, "");
    return /\\Subline\.exe$/i.test(cmd) ? cmd : null;
}

async function winFlow(p: UpgradePorts, productDir: string): Promise<UpgradeResult> {
    const memory = parseUpgradeMemory(p.readText(memoryPath(productDir)));
    const now = p.now();
    const decision = decideWin(p.installedAppVersion(), memory, now);
    const work = join(productDir, WIN_DIRNAME);
    const resultPath = join(work, "result.json");
    if (decision.act === "none") {
        if (decision.why === "current" && memory.handedOffTo !== null) {
            memory.handedOffTo = null; memory.handedOffAt = null;
            p.remove(work);
            return succeed(p, productDir, memory, "installed");
        }
        return decision.why;
    }
    if (decision.act === "collect") {
        let res: { ok?: unknown; reason?: unknown } | null = null;
        try { res = JSON.parse(p.readText(resultPath) ?? "null"); } catch { res = null; }
        memory.handedOffTo = null; memory.handedOffAt = null;
        p.remove(work);
        if (res?.ok === true) return succeed(p, productDir, memory, "installed");
        return fail(p, productDir, memory, `windows:${typeof res?.reason === "string" ? res.reason.slice(0, 200) : "no-result"}`);
    }
    return withLock(p, productDir, async () => {
        const feed = feedAppFor(await p.fetchText(RELEASE_FEED_URL), p.platform, p.arch);
        if (feed === null || compareVersions(feed.version, GUARD_APP_VERSION) < 0) return "no-feed-app";
        const q = await p.run("schtasks", ["/Query", "/TN", HELPER_TASK_NAME, "/XML"], 30_000);
        const exe = q.code === 0 ? taskCommand(q.stdout) : null;
        if (exe === null) return "no-task";
        p.remove(work);
        if (!p.mkdirp(work)) return fail(p, productDir, memory, "work-folder");
        const setup = join(work, feed.download.name);
        const got = await p.download(feed.download, setup);
        if (got !== null) { p.remove(work); return fail(p, productDir, memory, `download:${got}`); }
        const script = renderWindowsUpgradeScript({
            helperPid: 0, setupPath: setup, installDir: exe.replace(/\\[^\\]+$/, ""), resultPath, taskXmlPath: join(work, "task.xml"), version: feed.version
        });
        const scriptPath = join(work, "upgrade.ps1");
        if (!p.writeAtomic(scriptPath, `﻿${script}`)) { p.remove(work); return fail(p, productDir, memory, "script-not-written"); }
        const command = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;
        // WMI starts it outside Discord's process tree: Discord quitting cannot end it.
        const started = await p.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
            `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(command)} }; "$($r.ReturnValue)"`], 60_000);
        if (started.code !== 0 || started.stdout.trim().split(/\r?\n/).pop()?.trim() !== "0") { p.remove(work); return fail(p, productDir, memory, "not-started"); }
        memory.handedOffTo = feed.version;
        memory.handedOffAt = p.now();
        memory.lastResult = "handed-off";
        saveMemory(p, productDir, memory);
        p.log("upgrade-handed-off", { version: feed.version });
        return "handed-off";
    });
}

/* ======================================================= the real ports == */

function runReal(file: string, args: string[], timeoutMs: number): Promise<RunResult> {
    return new Promise(resolve => {
        try {
            execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
                const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : null;
                resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
            });
        } catch (e) {
            resolve({ code: null, stdout: "", stderr: String((e as Error)?.message ?? e) });
        }
    });
}

async function downloadReal(d: AppDownload, dest: string): Promise<string | null> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15 * 60_000);
    let fd: number | null = null;
    try {
        const res = await fetch(d.url, { signal: ac.signal, redirect: "follow" });
        if (!res.ok || res.body === null) return `http-${res.status}`;
        let host = "";
        try { host = new URL(res.url || d.url).hostname; } catch { host = ""; }
        if (!RELEASE_HOSTS.includes(host)) return "redirected-off-release-host";
        fd = openSync(dest, "w");
        const hash = createHash("sha256");
        let total = 0;
        const reader = res.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > d.bytes) { ac.abort(); return "too-big"; }
            hash.update(value);
            writeSync(fd, value);
        }
        if (total !== d.bytes) return "wrong-size";
        if (hash.digest("hex") !== d.sha256) return "wrong-sha256";
        return null;
    } catch (e) {
        const code = (e as { code?: unknown })?.code;
        return typeof code === "string" ? code : "network";
    } finally {
        clearTimeout(timer);
        if (fd !== null) try { closeSync(fd); } catch { /* closed */ }
    }
}

export function realPorts(): UpgradePorts {
    const platform = process.platform;
    const home = homedir();
    return {
        platform, arch: process.arch, home,
        uid: typeof process.getuid === "function" ? process.getuid() : null,
        productDir: statusDirFor(platform, process.env, home),
        now: () => Date.now(),
        exists: path => { try { return existsSync(path); } catch { return false; } },
        readText: path => { try { return readFileSync(path, "utf8"); } catch { return null; } },
        writeAtomic: (path, text) => {
            const temp = `${path}.${process.pid}.tmp`;
            try { writeFileSync(temp, text, "utf8"); renameSync(temp, path); return true; } catch {
                try { rmSync(temp, { force: true }); } catch { /* gone */ }
                return false;
            }
        },
        rename: (from, to) => { try { renameSync(from, to); return true; } catch { return false; } },
        remove: path => { try { rmSync(path, { recursive: true, force: true }); } catch { /* left for the next try */ } },
        mkdirp: path => { try { mkdirSync(path, { recursive: true }); return true; } catch { return false; } },
        createExclusive: (path, text) => {
            try { const fd = openSync(path, "wx"); try { writeSync(fd, text); } finally { closeSync(fd); } return true; } catch { return false; }
        },
        mtimeOf: path => { try { return statSync(path).mtimeMs; } catch { return null; } },
        run: runReal,
        fetchText: async url => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 10_000);
            try {
                const res = await fetch(url, { signal: ac.signal, redirect: "follow", cache: "no-store" });
                if (!res.ok) return null;
                const text = await res.text();
                return text.length > 64 * 1024 ? null : text;
            } catch { return null; } finally { clearTimeout(timer); }
        },
        download: downloadReal,
        installedAppVersion: () => readAppVersionSync(),
        log: (event, data) => { try { console.warn(`[Subline] helper upgrade: ${event}`, data ?? ""); } catch { /* never */ } }
    };
}

let inFlight: Promise<UpgradeResult> | null = null;

/** The real check, from Discord's main process: one at a time. Never throws. */
export function upgradeHelper(): Promise<UpgradeResult> {
    if (inFlight !== null) return Promise.resolve("busy");
    let ports: UpgradePorts;
    try { ports = realPorts(); } catch { return Promise.resolve("failed"); }
    inFlight = runHelperUpgradeWith(ports).finally(() => { inFlight = null; });
    return inFlight;
}
