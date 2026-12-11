/**
 * THE APP UPDATES ITSELF (0.2.15) — the helper replaces Subline.app (macOS) or
 * runs the new Subline installer (Windows) when the feed names a newer app.
 *
 * ## Why this exists
 *
 * Until 0.2.15 the helper updated the MOD only. The app — the helper itself —
 * never changed after the user downloaded it. On 2026-11-26 Discord's new Mac
 * launcher moved where the patch had to go, the 0.2.13 helper could not know,
 * and every Mac user had to download Subline again by hand. A helper that can
 * replace itself turns the next such day into a feed release.
 *
 * It starts working FROM 0.2.15. A 0.2.14 helper has none of this code and
 * ignores the feed's `app` section; those users download 0.2.15 once.
 *
 * ## The feed
 *
 * `subline-release.json` keeps format 1 (every shipped helper reads it, and a
 * new format number would make them all stop updating the mod) and gains an
 * optional `app` object:
 *
 *     "app": { "version": "0.2.15",
 *              "mac": { "arm64": {name,url,bytes,sha256}, "x64": {…} },
 *              "win": { "x64": {…} } }
 *
 * A missing or malformed `app` never touches the mod update: it is parsed
 * on its own and reads as "no app update" with the reason logged.
 *
 * ## What is proved before anything is replaced
 *
 *  - Both: byte count and SHA-256 equal the feed's (the download is streamed to
 *    disk and hashed as it arrives; a half download or a wrong byte is refused).
 *  - macOS: `codesign --verify --deep --strict`, Team ID L6X42YFVTT and bundle id
 *    com.subline.installer, Gatekeeper's own assessment (`spctl --assess`)
 *    saying "Notarized Developer ID", the bundle's version equal to the feed's,
 *    and the new app actually starting (`--self-check`, which writes its
 *    version to a file and exits; no window, no Dock icon).
 *  - Windows: Authenticode. Subline's Windows installer is not signed today, so
 *    an unsigned installer is accepted on SHA-256 alone and the log SAYS so; a
 *    signature that is present must be valid (and, once WINDOWS_SIGNER_SUBJECT
 *    is set, ours).
 *
 * ## The swap (macOS)
 *
 * The new app is copied out of the disk image to a hidden folder BESIDE the
 * installed one (same volume, so renames are atomic), checked there, and then:
 *
 *     Subline.app            → .Subline-previous.app      (rename 1)
 *     .Subline-<v>.staging.app → Subline.app              (rename 2)
 *
 * If rename 2 fails, rename 1 is undone at once. If the new Subline.app then
 * fails its re-check, both are undone. The old app is KEPT as
 * `.Subline-previous.app` until the new version's own helper has run for a day.
 * The LaunchAgent names the path, not the bundle, so it needs no change. The
 * only moment with no Subline.app is between the two renames (microseconds).
 *
 * ## The hand-off (Windows)
 *
 * The running Subline.exe cannot replace its own folder, and the installer
 * force-closes every Subline.exe (packaging/installer.nsh customCheckAppRunning)
 * including the process tree that started it. So the helper writes a small
 * PowerShell script and starts it OUTSIDE its own process tree (WMI
 * Win32_Process.Create). The script waits for this helper to exit, copies the
 * install folder aside, saves the Scheduled Task's XML, runs the installer
 * silently, checks Subline.exe's version and the task, puts the copy back if
 * anything is wrong, and writes a result file the next helper run reports.
 *
 * ## When it does NOT run
 *
 * Never while a Subline window is open (it may be patching Discord, and its
 * files would change under it), never when this run has a restart window to
 * show, never from a disk image or a translocated copy, and never on a dev
 * build. It runs last in the helper run, after every patch is written, so it is
 * never mid-patch. It never restarts Discord, and never starts the app window.
 * Retries back off (30 minutes, doubling, at most 12 hours; at most 30 minutes
 * while translation is broken, because a new app may be the fix).
 */

import { dirname, join } from "node:path";

import { compareVersions } from "../patcher/compareVersions.js";
import type { PatcherErrorCode, Result } from "../patcher/result.js";
import { err, ok } from "../patcher/result.js";

/* ------------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------------ */

/** The Apple Developer Team that signs Subline (release.mjs, notarytool). */
export const MAC_TEAM_ID = "L6X42YFVTT";
/** electron-builder.js appId. */
export const MAC_BUNDLE_ID = "com.subline.installer";
/**
 * The Authenticode subject Subline's Windows installer is signed with, or null
 * while it is not signed (spec §1, §10). Null: an unsigned installer passes on
 * SHA-256 alone, and the log says "sha256 only".
 */
export const WINDOWS_SIGNER_SUBJECT: string | null = null;

/** `Subline --self-check=<file>`: write `{version}` to the file and exit. main.ts handles it first. */
export const SELF_CHECK_FLAG = "--self-check";
/** Where downloads and the Windows script live, under the product folder. */
export const APP_UPDATE_DIRNAME = "app-update";
/** The Windows script's report for the next helper run. */
export const WINDOWS_RESULT_FILENAME = "app-update-result.json";
export const WINDOWS_SCRIPT_FILENAME = "app-update.ps1";

/** First retry after a failure; doubles per failure. */
export const APP_RETRY_BASE_MS = 30 * 60_000;
export const APP_RETRY_MAX_MS = 12 * 60 * 60_000;
/** While translation is broken a new app may be the fix: retry at least this often. */
export const APP_RETRY_BROKEN_MS = 30 * 60_000;
/** Keep the old app this long after the new one's helper first ran. */
export const PREVIOUS_KEEP_MS = 24 * 60 * 60_000;
/** A Windows hand-off with no result after this long is reported as lost. */
export const HANDOFF_LOST_MS = 60 * 60_000;
/** Free space wanted, as a multiple of the download (the image, the copied app, slack). */
export const FREE_SPACE_FACTOR = 4;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/* ------------------------------------------------------------------------ *
 * The feed's app section
 * ------------------------------------------------------------------------ */

export interface AppDownload {
    name: string;
    url: string;
    bytes: number;
    sha256: string;
}

export interface AppRelease {
    version: string;
    mac: { arm64?: AppDownload; x64?: AppDownload };
    win: { x64?: AppDownload };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read one download, or say why not. `trusted` is release.ts assertTrustedUrl,
 * passed in so this module has no import cycle with release.ts.
 */
function parseDownload(raw: unknown, where: string, trusted: (url: string) => boolean): { download: AppDownload | null; problem: string | null } {
    if (raw === undefined) return { download: null, problem: null };
    if (!isRecord(raw)) return { download: null, problem: `${where} is not an object` };
    if (typeof raw.name !== "string" || !/^[\w.-]+$/.test(raw.name)) return { download: null, problem: `${where} has no usable name` };
    if (typeof raw.url !== "string" || !trusted(raw.url)) return { download: null, problem: `${where} URL is not on a Subline release host` };
    if (typeof raw.sha256 !== "string" || !SHA256_PATTERN.test(raw.sha256)) return { download: null, problem: `${where} has no SHA-256` };
    if (typeof raw.bytes !== "number" || !Number.isSafeInteger(raw.bytes) || raw.bytes <= 0) return { download: null, problem: `${where} has no byte count` };
    return { download: { name: raw.name, url: raw.url, bytes: raw.bytes, sha256: raw.sha256 }, problem: null };
}

/**
 * The feed's `app` object. Absent: `{app: null, problem: null}`. Any part
 * malformed: `{app: null, problem}` — the whole section is refused rather
 * than partly used, and the mod update is never affected.
 */
export function parseAppRelease(raw: unknown, trusted: (url: string) => boolean): { app: AppRelease | null; problem: string | null } {
    if (raw === undefined || raw === null) return { app: null, problem: null };
    if (!isRecord(raw)) return { app: null, problem: "the app section is not an object" };
    if (typeof raw.version !== "string" || !VERSION_PATTERN.test(raw.version)) return { app: null, problem: "the app section has no version" };
    const mac = raw.mac === undefined ? {} : raw.mac;
    const win = raw.win === undefined ? {} : raw.win;
    if (!isRecord(mac) || !isRecord(win)) return { app: null, problem: "the app section's mac or win is not an object" };
    const app: AppRelease = { version: raw.version, mac: {}, win: {} };
    for (const arch of ["arm64", "x64"] as const) {
        const read = parseDownload(mac[arch], `app.mac.${arch}`, trusted);
        if (read.problem !== null) return { app: null, problem: read.problem };
        if (read.download !== null) app.mac[arch] = read.download;
    }
    const winRead = parseDownload(win.x64, "app.win.x64", trusted);
    if (winRead.problem !== null) return { app: null, problem: winRead.problem };
    if (winRead.download !== null) app.win.x64 = winRead.download;
    return { app, problem: null };
}

/** The download for this computer, or null. Windows on arm64 runs the x64 installer (emulated). */
export function appDownloadFor(app: AppRelease, platform: NodeJS.Platform, arch: string): AppDownload | null {
    if (platform === "darwin") return (arch === "arm64" ? app.mac.arm64 : arch === "x64" ? app.mac.x64 : undefined) ?? null;
    if (platform === "win32") return app.win.x64 ?? null;
    return null;
}

/* ------------------------------------------------------------------------ *
 * Memory (helper-state.json `appUpdate`)
 * ------------------------------------------------------------------------ */

export interface AppUpdateMemory {
    /** The app version the last attempt was for. */
    version: string | null;
    /** Consecutive failed attempts for `version`. */
    failures: number;
    lastAttemptAt: number | null;
    lastError: string | null;
    /** macOS: the version this helper swapped in, and when. */
    swappedTo: string | null;
    swappedAt: number | null;
    /** When a helper of the swapped-in version first ran (the new app works). */
    confirmedAt: number | null;
    /** Windows: the installer was started for this version, at this time. */
    handedOffTo: string | null;
    handedOffAt: number | null;
}

export function emptyAppUpdateMemory(): AppUpdateMemory {
    return {
        version: null, failures: 0, lastAttemptAt: null, lastError: null,
        swappedTo: null, swappedAt: null, confirmedAt: null, handedOffTo: null, handedOffAt: null
    };
}

export function parseAppUpdateMemory(raw: unknown): AppUpdateMemory {
    const memory = emptyAppUpdateMemory();
    if (!isRecord(raw)) return memory;
    const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    memory.version = str(raw.version);
    memory.failures = typeof raw.failures === "number" && Number.isSafeInteger(raw.failures) && raw.failures >= 0 ? raw.failures : 0;
    memory.lastAttemptAt = num(raw.lastAttemptAt);
    memory.lastError = str(raw.lastError);
    memory.swappedTo = str(raw.swappedTo);
    memory.swappedAt = num(raw.swappedAt);
    memory.confirmedAt = num(raw.confirmedAt);
    memory.handedOffTo = str(raw.handedOffTo);
    memory.handedOffAt = num(raw.handedOffAt);
    return memory;
}

/** How long to wait after `failures` failed attempts. */
export function appRetryDelayMs(failures: number, healthBroken: boolean): number {
    if (failures <= 0) return 0;
    const delay = Math.min(APP_RETRY_MAX_MS, APP_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 10));
    return healthBroken ? Math.min(delay, APP_RETRY_BROKEN_MS) : delay;
}

/* ------------------------------------------------------------------------ *
 * Ports
 * ------------------------------------------------------------------------ */

export interface MacAppIdentity {
    teamId: string | null;
    bundleId: string | null;
    version: string | null;
    /** `spctl --assess` accepted it as a notarized Developer ID app. */
    notarized: boolean;
}

export interface WindowsSignature {
    /** Get-AuthenticodeSignature's Status: "Valid", "NotSigned", "HashMismatch", … */
    status: string;
    /** The signer certificate's subject, or null. */
    signer: string | null;
}

/** The Windows script's report (see renderWindowsUpdateScript). */
export interface WindowsHandOffResult {
    version: string;
    ok: boolean;
    reason: string;
    at: number;
}

export interface AppUpdatePorts {
    platform: NodeJS.Platform;
    arch: string;
    /** The running app's version. */
    currentVersion: string;
    /**
     * macOS: the installed `.app` bundle (…/Subline.app). Windows: the folder
     * holding Subline.exe. Null on a dev run or anything that is not a
     * packaged Subline: nothing is ever replaced then.
     */
    appPath: string | null;
    /** `<product dir>/app-update`, or null. */
    workDir: string | null;
    /** Why the app's location is temporary (disk image, translocation, Trash), or null. */
    temporaryLocation(): Promise<string | null>;
    /** A Subline window (not a helper) is running: true, false, or null when it cannot be told. */
    sublineWindowRunning(): Promise<boolean | null>;
    canWrite(path: string): boolean;
    freeBytes(dir: string): number | null;
    exists(path: string): boolean;
    rename(from: string, to: string): Result<true>;
    remove(path: string): void;
    ensureDir(path: string): Result<true>;
    /**
     * Stream `url` to `dest`, hashing as it goes. Stops past `maxBytes`.
     * Resolves what arrived (bytes, sha256); the caller compares.
     */
    download(url: string, dest: string, maxBytes: number): Promise<Result<{ bytes: number; sha256: string }>>;

    /** macOS: copy the .app out of the disk image to `dest` (mount read-only, ditto, detach). */
    extractMacApp?(dmgPath: string, dest: string): Promise<Result<true>>;
    /** macOS: codesign + spctl + Info.plist of an .app. */
    inspectMacApp?(appPath: string): Promise<Result<MacAppIdentity>>;
    /** macOS: start the app with --self-check; resolves the version it wrote. */
    selfCheck?(appPath: string): Promise<Result<string>>;

    /** Windows: Get-AuthenticodeSignature. */
    windowsSignature?(path: string): Promise<Result<WindowsSignature>>;
    /** Windows: write the script and start it outside this process tree. */
    handOff?(script: string, scriptPath: string): Promise<Result<true>>;
    /** Windows: the last script result, or null. */
    readHandOffResult?(): WindowsHandOffResult | null;
    clearHandOffResult?(): void;
    /** Windows: this process's id, for the script to wait on. */
    pid?: number;
}

/* ------------------------------------------------------------------------ *
 * The run
 * ------------------------------------------------------------------------ */

export interface AppUpdateContext {
    ports: AppUpdatePorts;
    memory: AppUpdateMemory;
    /** This run read the feed. False: only the housekeeping runs (the update is throttled like the mod's). */
    feedChecked: boolean;
    /** The feed's app section (null: none, or unreadable). */
    app: AppRelease | null;
    /** Why the app section was refused, or null. */
    appProblem: string | null;
    healthBroken: boolean;
    /** This run has a restart window to show: wait. */
    restartPromptPending: boolean;
    now(): number;
    decide(outcome: string, reason: string, fields?: Record<string, string | number | boolean | null>): void;
    /** Raise the app-update-failed alert. `immediate`: a verification failure (never a flaky network). */
    alert(message: string, detail: Record<string, string | number | boolean | null>, immediate: boolean): Promise<void>;
    clearAlert(): void;
}

export type AppUpdateOutcome =
    | "not-due" | "no-app-in-feed" | "app-section-unreadable" | "current" | "no-download" | "not-packaged"
    | "temporary-location" | "waiting" | "window-open" | "restart-pending" | "handed-off-waiting"
    | "failed" | "swapped" | "handed-off" | "rolled-back";

/** Copy for the alert. One sentence, a remedy, no codes. */
export const APP_UPDATE_COPY = {
    failed: "Subline could not update itself. Get the new Subline from subline.page.",
    unverified: "Subline downloaded an update to itself that did not pass its checks, so it was not installed.",
    noPermission: "Subline cannot update itself because it may not write to its own folder. Get the new Subline from subline.page."
} as const;

/** Failures before a network-type failure is worth an alert (verification failures alert at once). */
export const APP_FAILURES_BEFORE_ALERT = 3;

function stagingPathFor(appPath: string, version: string): string {
    return join(dirname(appPath), `.Subline-${version}.staging.app`);
}

export function previousPathFor(appPath: string): string {
    return join(dirname(appPath), ".Subline-previous.app");
}

/**
 * Everything a run does about the app. Never throws: any unexpected failure
 * is caught, the old app is kept, and the run reports it.
 */
export async function runAppUpdate(ctx: AppUpdateContext): Promise<AppUpdateOutcome> {
    try {
        return await runAppUpdateInner(ctx);
    } catch (cause) {
        // Nothing above throws on purpose. Whatever did, the old app is in
        // place unless a rename already happened, which every path undoes itself.
        return fail(ctx, null, "UNEXPECTED", `the app update stopped unexpectedly: ${String(cause).slice(0, 200)}`, false);
    }
}

async function runAppUpdateInner(ctx: AppUpdateContext): Promise<AppUpdateOutcome> {
    const { ports, memory } = ctx;

    // Housekeeping first: it is about the PAST update and runs whatever the feed says.
    if (ports.platform === "win32") await reportHandOff(ctx);
    if (ports.platform === "darwin") confirmAndTidyMac(ctx);
    if (!ctx.feedChecked) return "not-due";

    if (ctx.app === null) {
        if (ctx.appProblem !== null) {
            ctx.decide("app-section-unreadable", ctx.appProblem);
            return "app-section-unreadable";
        }
        ctx.decide("no-app-in-feed", "the release feed names no app version");
        return "no-app-in-feed";
    }
    const app = ctx.app;
    if (compareVersions(app.version, ports.currentVersion) <= 0) {
        if (memory.failures !== 0 || memory.version !== null) {
            memory.failures = 0;
            memory.lastError = null;
            memory.version = null;
            ctx.clearAlert();
        }
        ctx.decide("current", "the app is this version or newer", { app: ports.currentVersion, feed: app.version });
        return "current";
    }
    const download = appDownloadFor(app, ports.platform, ports.arch);
    if (download === null) {
        ctx.decide("no-download", "the feed has no app download for this computer", { platform: ports.platform, arch: ports.arch, feed: app.version });
        return "no-download";
    }
    if (ports.appPath === null || ports.workDir === null) {
        ctx.decide("not-packaged", "this is not an installed Subline app (a dev run), so nothing is replaced");
        return "not-packaged";
    }

    // A new version in the feed starts its own count.
    if (memory.version !== app.version) {
        memory.version = app.version;
        memory.failures = 0;
        memory.lastError = null;
    }
    if (memory.failures > 0 && memory.lastAttemptAt !== null) {
        const wait = appRetryDelayMs(memory.failures, ctx.healthBroken);
        if (ctx.now() - memory.lastAttemptAt < wait) {
            ctx.decide("waiting", "the last attempt failed; waiting before the next", {
                failures: memory.failures, waitMinutes: Math.round(wait / 60_000), lastError: memory.lastError
            });
            return "waiting";
        }
    }
    if (ports.platform === "win32" && memory.handedOffTo === app.version && memory.handedOffAt !== null
        && ctx.now() - memory.handedOffAt < HANDOFF_LOST_MS) {
        ctx.decide("handed-off-waiting", "the new installer was started and has not reported yet", { version: app.version });
        return "handed-off-waiting";
    }
    if (ctx.restartPromptPending) {
        ctx.decide("restart-pending", "this run still shows the restart window; the app is updated on a later run");
        return "restart-pending";
    }
    const temporary = await ports.temporaryLocation();
    if (temporary !== null) {
        ctx.decide("temporary-location", "Subline runs from a temporary place, so it does not replace itself", { reason: temporary });
        return "temporary-location";
    }
    const windowOpen = await ports.sublineWindowRunning();
    if (windowOpen !== false) {
        ctx.decide("window-open", windowOpen === true
            ? "a Subline window is open (it may be patching Discord); the app is updated once it closes"
            : "could not tell whether a Subline window is open, so the app is not replaced now");
        return "window-open";
    }

    memory.lastAttemptAt = ctx.now();
    ctx.decide("available", "the feed offers a newer Subline app", { from: ports.currentVersion, to: app.version, file: download.name });

    // Permission, then space: both are known before a byte is downloaded.
    const installRoot = ports.platform === "darwin" ? dirname(ports.appPath) : ports.appPath;
    if (!ports.canWrite(installRoot) || !ports.canWrite(ports.appPath)) {
        return fail(ctx, app.version, "NOT_WRITABLE", `Subline may not write to ${installRoot}`, true, APP_UPDATE_COPY.noPermission);
    }
    const made = ports.ensureDir(ports.workDir);
    if (!made.ok) return fail(ctx, app.version, made.error.code, made.error.message, false);
    const wanted = download.bytes * FREE_SPACE_FACTOR;
    for (const dir of new Set([ports.workDir, installRoot])) {
        const free = ports.freeBytes(dir);
        if (free !== null && free < wanted) {
            return fail(ctx, app.version, "IO_ERROR", `not enough free disk space in ${dir} (${free} bytes free, ${wanted} wanted)`, false);
        }
    }

    // Download, streamed and hashed; a part file never looks like a finished one.
    const finalPath = join(ports.workDir, download.name);
    const partPath = `${finalPath}.part`;
    ports.remove(partPath);
    ports.remove(finalPath);
    const got = await ports.download(download.url, partPath, download.bytes);
    if (!got.ok) {
        ports.remove(partPath);
        return fail(ctx, app.version, got.error.code, got.error.message, false);
    }
    if (got.value.bytes !== download.bytes) {
        ports.remove(partPath);
        return fail(ctx, app.version, "RELEASE_UNVERIFIED", `${download.name} should be ${download.bytes} bytes but ${got.value.bytes} arrived`, true, APP_UPDATE_COPY.unverified);
    }
    if (got.value.sha256 !== download.sha256) {
        ports.remove(partPath);
        return fail(ctx, app.version, "RELEASE_UNVERIFIED", `${download.name} does not match the checksum published with it`, true, APP_UPDATE_COPY.unverified);
    }
    const moved = ports.rename(partPath, finalPath);
    if (!moved.ok) {
        ports.remove(partPath);
        return fail(ctx, app.version, moved.error.code, moved.error.message, false);
    }

    try {
        return ports.platform === "darwin"
            ? await swapMac(ctx, app, finalPath)
            : ports.platform === "win32"
                ? await handOffWindows(ctx, app, finalPath)
                : fail(ctx, app.version, "UNEXPECTED", `no app update on ${ports.platform}`, false);
    } finally {
        // The Windows script still needs the installer; it deletes it itself.
        if (ports.platform !== "win32") ports.remove(finalPath);
    }
}

async function fail(
    ctx: AppUpdateContext, version: string | null, code: PatcherErrorCode | string, message: string, immediate: boolean,
    copy: string = immediate ? APP_UPDATE_COPY.unverified : APP_UPDATE_COPY.failed
): Promise<"failed"> {
    const memory = ctx.memory;
    if (version !== null) memory.version = version;
    memory.failures += 1;
    memory.lastAttemptAt = ctx.now();
    memory.lastError = `${code}: ${message}`.slice(0, 300);
    ctx.decide("failed", message, { code, failures: memory.failures, version });
    if (immediate || memory.failures >= APP_FAILURES_BEFORE_ALERT) {
        await ctx.alert(copy, { code, failures: memory.failures, version }, immediate);
    }
    return "failed";
}

/* ---------------------------------------------------------------- macOS -- */

async function swapMac(ctx: AppUpdateContext, app: AppRelease, dmgPath: string): Promise<AppUpdateOutcome> {
    const { ports } = ctx;
    const appPath = ports.appPath!;
    if (ports.extractMacApp === undefined || ports.inspectMacApp === undefined) {
        return fail(ctx, app.version, "UNEXPECTED", "this build cannot unpack a Mac app update", false);
    }
    const staging = stagingPathFor(appPath, app.version);
    ports.remove(staging);
    const extracted = await ports.extractMacApp(dmgPath, staging);
    if (!extracted.ok) {
        ports.remove(staging);
        return fail(ctx, app.version, extracted.error.code, extracted.error.message, false);
    }

    const checked = await checkMacApp(ctx, staging, app.version);
    if (checked !== null) {
        ports.remove(staging);
        return fail(ctx, app.version, "RELEASE_UNVERIFIED", checked, true, APP_UPDATE_COPY.unverified);
    }
    if (ports.selfCheck !== undefined) {
        const started = await ports.selfCheck(staging);
        if (!started.ok || started.value !== app.version) {
            ports.remove(staging);
            const why = started.ok ? `it reported version ${started.value}` : started.error.message;
            return fail(ctx, app.version, "RELEASE_UNVERIFIED", `the new app did not start cleanly: ${why}`, true, APP_UPDATE_COPY.unverified);
        }
    }
    ctx.decide("verified", "the new app is signed by Subline's team, notarized, the right version, and starts", {
        version: app.version, teamId: MAC_TEAM_ID
    });

    // A window may have opened during the download: never swap under it.
    if (await ports.sublineWindowRunning() !== false) {
        ports.remove(staging);
        ctx.memory.lastAttemptAt = null;
        ctx.decide("window-open", "a Subline window opened during the download; the app is updated once it closes");
        return "window-open";
    }

    const previous = previousPathFor(appPath);
    // An older rollback copy: the current app is the one to keep now.
    if (ports.exists(previous)) ports.remove(previous);
    if (ports.exists(previous)) {
        ports.remove(staging);
        return fail(ctx, app.version, "IO_ERROR", `the old copy at ${previous} could not be removed`, false);
    }
    const aside = ports.rename(appPath, previous);
    if (!aside.ok) {
        ports.remove(staging);
        return fail(ctx, app.version, aside.error.code, `the installed app could not be moved aside: ${aside.error.message}`, false);
    }
    const inPlace = ports.rename(staging, appPath);
    if (!inPlace.ok) {
        const back = ports.rename(previous, appPath);
        ports.remove(staging);
        if (!back.ok) {
            // The one state that must never last: no Subline.app. Said as loudly as the helper can.
            await ctx.alert(APP_UPDATE_COPY.failed, { code: "ROLLBACK_FAILED", version: app.version }, true);
            ctx.decide("failed", `the new app could not be put in place AND the old one could not be put back: ${back.error.message}`, {
                code: "ROLLBACK_FAILED", previous
            });
        }
        return fail(ctx, app.version, inPlace.error.code, `the new app could not be put in place (the old one is back): ${inPlace.error.message}`, false);
    }

    // Read back what is now at the app's path.
    const after = await checkMacApp(ctx, appPath, app.version);
    if (after !== null) {
        const undoneAside = ports.rename(appPath, staging);
        const restored = undoneAside.ok ? ports.rename(previous, appPath) : undoneAside;
        ports.remove(staging);
        ctx.decide("rolled-back", `the swapped app failed its re-check (${after}); ${restored.ok ? "the old app is back" : "the old app could NOT be put back"}`, {
            version: app.version
        });
        return fail(ctx, app.version, restored.ok ? "RELEASE_UNVERIFIED" : "ROLLBACK_FAILED", after, true, APP_UPDATE_COPY.unverified);
    }

    const memory = ctx.memory;
    memory.swappedTo = app.version;
    memory.swappedAt = ctx.now();
    memory.confirmedAt = null;
    memory.failures = 0;
    memory.lastError = null;
    ctx.clearAlert();
    ctx.decide("swapped", "the new Subline app is in place; the next helper run is the new version", {
        from: ports.currentVersion, to: app.version, previous
    });
    return "swapped";
}

/** Null when `path` is a signed, notarized Subline of `version`; else the reason it is not. */
async function checkMacApp(ctx: AppUpdateContext, path: string, version: string): Promise<string | null> {
    const inspected = await ctx.ports.inspectMacApp!(path);
    if (!inspected.ok) return `the new app's signature did not verify: ${inspected.error.message}`;
    const id = inspected.value;
    if (id.teamId !== MAC_TEAM_ID) return `the new app is signed by team ${id.teamId ?? "none"}, not Subline's ${MAC_TEAM_ID}`;
    if (id.bundleId !== MAC_BUNDLE_ID) return `the new app is ${id.bundleId ?? "unnamed"}, not ${MAC_BUNDLE_ID}`;
    if (!id.notarized) return "Gatekeeper did not accept the new app as notarized";
    if (id.version !== version) return `the new app is version ${id.version ?? "unknown"}, the feed said ${version}`;
    return null;
}

/** The new version's helper is running: remember it, and drop the old copy after a day. */
function confirmAndTidyMac(ctx: AppUpdateContext): void {
    const { ports, memory } = ctx;
    if (ports.appPath === null) return;
    if (memory.swappedTo !== null && memory.swappedTo === ports.currentVersion && memory.confirmedAt === null) {
        memory.confirmedAt = ctx.now();
        ctx.decide("confirmed", "the helper of the swapped-in app version is running", { version: ports.currentVersion });
    }
    const previous = previousPathFor(ports.appPath);
    if (memory.confirmedAt !== null && ctx.now() - memory.confirmedAt >= PREVIOUS_KEEP_MS && ports.exists(previous)) {
        ports.remove(previous);
        ctx.decide("previous-removed", "the new app has run for a day, so the old copy kept for rollback is removed", { previous });
    }
}

/* -------------------------------------------------------------- Windows -- */

async function handOffWindows(ctx: AppUpdateContext, app: AppRelease, setupPath: string): Promise<AppUpdateOutcome> {
    const { ports } = ctx;
    if (ports.windowsSignature === undefined || ports.handOff === undefined || ports.workDir === null) {
        ports.remove(setupPath);
        return fail(ctx, app.version, "UNEXPECTED", "this build cannot run a Windows app update", false);
    }
    const signature = await ports.windowsSignature(setupPath);
    if (!signature.ok) {
        ports.remove(setupPath);
        return fail(ctx, app.version, signature.error.code, `the installer's signature could not be read: ${signature.error.message}`, false);
    }
    const verdict = judgeWindowsSignature(signature.value);
    if (!verdict.ok) {
        ports.remove(setupPath);
        return fail(ctx, app.version, "RELEASE_UNVERIFIED", verdict.reason, true, APP_UPDATE_COPY.unverified);
    }
    ctx.decide("verified", verdict.reason, { version: app.version, by: verdict.by });

    if (await ports.sublineWindowRunning() !== false) {
        ports.remove(setupPath);
        ctx.memory.lastAttemptAt = null;
        ctx.decide("window-open", "a Subline window opened during the download; the app is updated once it closes");
        return "window-open";
    }

    ports.clearHandOffResult?.();
    const scriptPath = join(ports.workDir, WINDOWS_SCRIPT_FILENAME);
    const script = renderWindowsUpdateScript({
        helperPid: ports.pid ?? 0,
        setupPath,
        installDir: ports.appPath!,
        resultPath: join(ports.workDir, WINDOWS_RESULT_FILENAME),
        taskXmlPath: join(ports.workDir, "helper-task.xml"),
        version: app.version
    });
    const started = await ports.handOff(script, scriptPath);
    if (!started.ok) {
        ports.remove(setupPath);
        return fail(ctx, app.version, started.error.code, `the installer could not be started: ${started.error.message}`, false);
    }
    ctx.memory.handedOffTo = app.version;
    ctx.memory.handedOffAt = ctx.now();
    ctx.decide("handed-off", "the new Subline installer runs once this helper exits; the next run reports how it went", {
        version: app.version
    });
    return "handed-off";
}

/** Valid and ours, or unsigned (sha256 only). Anything else is refused. */
export function judgeWindowsSignature(sig: WindowsSignature): { ok: true; by: string; reason: string } | { ok: false; reason: string } {
    if (sig.status === "NotSigned") {
        return { ok: true, by: "sha256", reason: "the installer matches its published SHA-256; it is not signed, so that is the only check (sha256 only)" };
    }
    if (sig.status !== "Valid") return { ok: false, reason: `the installer's signature is ${sig.status}` };
    if (WINDOWS_SIGNER_SUBJECT !== null && !(sig.signer ?? "").includes(WINDOWS_SIGNER_SUBJECT)) {
        return { ok: false, reason: `the installer is signed by ${sig.signer ?? "an unknown signer"}, not Subline` };
    }
    return { ok: true, by: "sha256+authenticode", reason: `the installer matches its published SHA-256 and carries a valid signature (${sig.signer ?? "unknown signer"})` };
}

/** What the last Windows hand-off did, reported once. */
async function reportHandOff(ctx: AppUpdateContext): Promise<void> {
    const { ports, memory } = ctx;
    const result = ports.readHandOffResult?.() ?? null;
    if (result !== null) {
        ports.clearHandOffResult?.();
        memory.handedOffTo = null;
        memory.handedOffAt = null;
        if (result.ok && compareVersions(ports.currentVersion, result.version) >= 0) {
            memory.failures = 0;
            memory.lastError = null;
            ctx.clearAlert();
            ctx.decide("installed", "the new Subline installer finished and this helper is the new version", { version: result.version, reason: result.reason });
        } else {
            // The script already put the old folder back when it said not ok.
            memory.version = result.version;
            memory.failures += 1;
            memory.lastAttemptAt = ctx.now();
            memory.lastError = `install: ${result.reason}`.slice(0, 300);
            ctx.decide("failed", `the new Subline installer did not finish: ${result.reason}`, { version: result.version, failures: memory.failures });
            if (memory.failures >= APP_FAILURES_BEFORE_ALERT) {
                await ctx.alert(APP_UPDATE_COPY.failed, { code: "INSTALL_FAILED", failures: memory.failures, version: result.version }, false);
            }
        }
        return;
    }
    if (memory.handedOffTo !== null && memory.handedOffAt !== null && ctx.now() - memory.handedOffAt >= HANDOFF_LOST_MS) {
        const version = memory.handedOffTo;
        memory.handedOffTo = null;
        memory.handedOffAt = null;
        if (compareVersions(ports.currentVersion, version) >= 0) {
            ctx.decide("installed", "this helper is the new version (the installer left no report)", { version });
            memory.failures = 0;
            return;
        }
        memory.version = version;
        memory.failures += 1;
        memory.lastAttemptAt = ctx.now();
        memory.lastError = "install: no report from the update script within an hour";
        ctx.decide("failed", "the update script never reported back", { version, failures: memory.failures });
    }
}

/** A string for a single-quoted PowerShell literal. */
export function psQuote(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

export interface WindowsScriptOptions {
    helperPid: number;
    setupPath: string;
    installDir: string;
    resultPath: string;
    taskXmlPath: string;
    version: string;
}

/**
 * The PowerShell that installs the new app (see the header). Every step
 * writes its outcome; any failure after the copy puts the copy back. Never
 * starts Subline's window, never touches Discord.
 */
export function renderWindowsUpdateScript(o: WindowsScriptOptions): string {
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

/** Read the script's result file text. Null for anything malformed. */
export function parseHandOffResult(text: string): WindowsHandOffResult | null {
    let raw: unknown;
    try {
        // PowerShell may write a BOM.
        raw = JSON.parse(text.replace(/^﻿/, ""));
    } catch {
        return null;
    }
    if (!isRecord(raw)) return null;
    if (typeof raw.version !== "string" || typeof raw.ok !== "boolean") return null;
    return {
        version: raw.version,
        ok: raw.ok,
        reason: typeof raw.reason === "string" ? raw.reason.slice(0, 300) : "",
        at: typeof raw.at === "number" ? raw.at : 0
    };
}

/** For tests and the ports: a Result-returning wrapper of a thrown error. */
export function errorFrom<T>(code: PatcherErrorCode, what: string, cause: unknown): Result<T> {
    const errno = (cause as { code?: unknown } | null)?.code;
    const tail = typeof errno === "string" ? ` (${errno})` : "";
    return err<T>(code, `${what}${tail}`, { cause });
}

export { ok };
