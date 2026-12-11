/**
 * The real `HelperPorts` — where the helper meets the operating system.
 *
 * Same split as `main/ports.ts`: nothing here makes a decision, and it imports
 * nothing from `electron`, so the whole helper is runnable and testable from a
 * plain Node process. Every hazard the task names — `launchctl`, the network, the
 * filesystem — is a function on an object here, and the tests substitute all
 * three. No test in this suite registers a LaunchAgent, opens a socket, or reads
 * `/Applications`.
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
// realFs for statSync (audit 2026-10-06 #19): mtimeOf stats Discord's app.asar
// and _app.asar. Under Electron, node:fs treats those as archives to mount: the
// stat opened app.asar and kept the handle for the life of the helper, so every
// Windows repatch then failed to rename it, and the settle check read a fake
// mtime. The bundle lookups below use it too; it is the same call on a folder.
import { existsSync, readFileSync, statSync, writeFileSync } from "../patcher/realFs.js";
import { homedir, tmpdir, uptime } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import type { FlowLogger } from "../app/flow.js";
import { installModBundle, recoverModBundle } from "../app/modInstall.js";
import { readPatchedInstalls } from "../app/patchedInstalls.js";
import { isDiscordRunning, processNameFor, restartDiscord } from "../app/discordProcess.js";
import { discordExecutablePaths, pathsHoldInstall } from "../app/processPaths.js";
export { parseExecutablePaths, pathsHoldInstall } from "../app/processPaths.js";
import { inspectModBundle } from "../bundle/bundle.js";
import { modBundleDirFor, productDirFor } from "../bundle/layout.js";
import { loaderPathFor, manifestPathFor } from "../bundle/spec.js";
import { createDiskImageMounts, forceQuit, launchDiscord, listProcesses, requestQuit } from "../main/ports.js";
import type { AppUpdatePorts } from "./appUpdate.js";
import { createAppUpdatePorts, installedAppPathFor } from "./appUpdatePorts.js";
import { guardCopyFacts } from "./guardCopy.js";
import { plistRegistration, stillRegisteredWith, taskRegistration } from "./registration.js";
import { createGuardPorts } from "./guardPorts.js";
import { defaultMacSupportRoot, locateDiscordInstalls, locateRemembered, macWaitingHosts, siblingAppInstalls } from "../patcher/locate.js";
import type { DiscordInstall } from "../patcher/locate.js";
import { isOtherAccountLoader } from "../patcher/ownership.js";
import { readMarker } from "../patcher/marker.js";
import { adoptPatch, patchInstall, unpatchInstall, verifyPatch } from "../patcher/patch.js";
import type { Exec } from "../patcher/exec.js";
import { hiddenExec } from "../patcher/exec.js";
import { err, fsError, ok } from "../patcher/result.js";
import type { Result } from "../patcher/result.js";
import { inspectInstall } from "../patcher/state.js";
import { readDiscordVersion } from "../patcher/version.js";
import { verifyOnce } from "../verify/verify.js";
import type { Alert } from "./alerts.js";
import type { HelperPorts, RestartChoice, RestartPrompt } from "./helper.js";
import type { LaunchctlPort } from "./launchAgent.js";
import { launchAgentPlistPath } from "./launchAgent.js";
import type { SchtasksPort } from "./scheduledTask.js";
import { HELPER_TASK_NAME, taskCommandFromXml, taskIntervalFromXml } from "./scheduledTask.js";
import { helperStatePathFor, helperStateUnreadable, readHelperState, writeHelperState } from "./state.js";
import type { HelperState } from "./state.js";

/** Every console program goes through hiddenExec: no window flashes on Windows (see patcher/exec.ts). */
const run = hiddenExec();

export type { Exec } from "../patcher/exec.js";

/** How long a single network call may take before it is a failure, not a wait. */
export const FETCH_TIMEOUT_MS = 30_000;

/**
 * Refuse a body larger than this.
 *
 * A background process downloading an unbounded response into memory is a way to
 * be denied service by a mistake at the other end, and the real bundle is under a
 * megabyte compressed.
 */
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

export interface RealHelperPortsOptions {
    productVersion: string;
    log: FlowLogger;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    home?: string;
    /** Overridable so nothing in a test reads `/Applications`. */
    searchRoots?: readonly string[];
    /** macOS: where Discord's launcher layout lives (tests); see LocateOptions.macSupportRoot. */
    macSupportRoot?: string | null;
    releaseManifestUrl?: string | null;
    exec?: Exec;
    fetchImpl?: typeof fetch;
    /** macOS: whose processes count as "Discord is running". Defaults to this process's user. */
    uid?: number;
    /**
     * The icon the restart window carries: Subline's own, so it is not taken
     * for Script Editor. Defaults to the one beside this executable, when it
     * exists; null for none.
     */
    appIconPath?: string | null;
    /**
     * The helper run only: let the app replace itself with a newer one from
     * the feed (appUpdate.ts). Off by default, so nothing else that builds
     * ports (the window, a test) can ever start an app update.
     */
    appUpdate?: boolean;
    /** The running executable (tests); defaults to process.execPath. */
    execPath?: string;
    /**
     * The helper run only: the mod bundle inside the app this helper runs
     * from (`<resources>/mod`). Its bytes replace the installed bundle's when
     * they differ (helper.ts syncShippedBundle). Absent or null: no sync.
     */
    shippedBundleDir?: string | null;
}

/** Subline's icon beside the running executable, or null (a dev run, a test). */
function defaultAppIconPath(platform: NodeJS.Platform): string | null {
    const candidate = platform === "darwin"
        ? join(dirname(process.execPath), "..", "Resources", "icon.icns")
        : platform === "win32" ? process.execPath : null;
    if (candidate === null || !candidate.toLowerCase().includes("subline")) return null;
    return existsSync(candidate) ? candidate : null;
}

async function fetchBody(
    url: string,
    fetchImpl: typeof fetch
): Promise<Result<{ bytes: Uint8Array; text(): string }>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const response = await fetchImpl(url, { signal: controller.signal, redirect: "follow" });
        if (!response.ok) {
            return err("NETWORK_ERROR", `The release feed answered ${response.status}.`, { path: url });
        }
        const buffer = new Uint8Array(await response.arrayBuffer());
        if (buffer.byteLength > MAX_DOWNLOAD_BYTES) {
            return err("NETWORK_ERROR", `The download is larger than Subline will accept (${buffer.byteLength} bytes).`, {
                path: url
            });
        }
        return ok({ bytes: buffer, text: () => new TextDecoder().decode(buffer) });
    } catch (cause) {
        return err("NETWORK_ERROR", "Subline could not reach the release feed.", { path: url, cause });
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Unpack a verified archive.
 *
 * `ditto -x -k` rather than an unzip library: it ships with macOS, it is what
 * Apple's own tooling uses, and one fewer dependency in a process that installs
 * code is worth a `child_process` call. The archive is written to a temp
 * directory and removed by the caller.
 *
 * The bundle is then LOCATED rather than assumed at the root — a GitHub release
 * asset commonly wraps its contents in one directory, and guessing wrong would
 * present as "the downloaded bundle is invalid" for a perfectly good download.
 */
export async function unpackArchive(
    bytes: Uint8Array,
    artifactName: string,
    exec: Exec,
    platform: NodeJS.Platform
): Promise<Result<string>> {
    const scratch = mkdtempSync(join(tmpdir(), "subline-update-"));
    const archivePath = join(scratch, artifactName.replace(/[^\w.-]/g, "_"));
    const target = join(scratch, "unpacked");
    try {
        writeFileSync(archivePath, bytes);
        mkdirSync(target, { recursive: true });
        if (platform === "win32") await exec("tar", ["-xf", archivePath, "-C", target]);
        else await exec("/usr/bin/ditto", ["-x", "-k", archivePath, target]);
    } catch (cause) {
        rmSync(scratch, { recursive: true, force: true });
        return fsError<string>(cause, archivePath, "unpack the downloaded Subline mod");
    }

    const found = findBundleRoot(target);
    if (found === null) {
        rmSync(scratch, { recursive: true, force: true });
        return err<string>("MOD_BUNDLE_INVALID", "The downloaded archive contains no Subline mod bundle.", {
            path: target
        });
    }
    return ok(found);
}

/**
 * The scratch folder unpackArchive made, found from the bundle directory it
 * returned: the nearest ancestor (or the directory itself) named
 * `subline-update-*` whose parent is the temp folder. Null for anything else.
 *
 * Never "..", ".." arithmetic (audit 2026-10-06 #25): a release zip with the
 * bundle at its root returns `<scratch>/unpacked`, and two levels up from
 * that is the user's whole temp folder, which used to be deleted.
 */
export function scratchRootOf(bundleDir: string, tmp: string = tmpdir()): string | null {
    const root = resolve(tmp);
    let current = resolve(bundleDir);
    for (;;) {
        const parent = dirname(current);
        if (parent === current) return null;
        if (parent === root) return basename(current).startsWith("subline-update-") ? current : null;
        current = parent;
    }
}

/** The directory holding `subline-mod.json`, at the root or one level down. */
export function findBundleRoot(dir: string): string | null {
    try {
        if (statSync(manifestPathFor(dir)).isFile()) return dir;
    } catch {
        // Not at the root; look one level down before giving up.
    }
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch {
        return null;
    }
    for (const entry of entries) {
        const candidate = join(dir, entry);
        try {
            if (!statSync(candidate).isDirectory()) continue;
            if (statSync(manifestPathFor(candidate)).isFile()) return candidate;
        } catch {
            continue;
        }
    }
    return null;
}

/**
 * A macOS user notification.
 *
 * AppleScript string escaping is done by hand because there is no parameterised
 * form. Our messages are fixed strings with scalars interpolated (spec §7 — never
 * message text), but a path can still contain a quote, and an unescaped one would
 * turn a notification into an osascript syntax error at the exact moment we are
 * trying to tell somebody something.
 */
export async function notifyMac(alert: Alert, exec: Exec): Promise<void> {
    const escape = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    await exec("/usr/bin/osascript", [
        "-e",
        `display notification "${escape(alert.message)}" with title "Subline"`
    ]);
}

/**
 * The restart window on macOS (0.2.9): a dialog in the middle of the screen,
 * "Later" and "Restart Discord" (the default), that gives up by itself.
 *
 * `display dialog` from osascript's own process needs no permission, unlike
 * asking System Events to show it. `activate` first, or the dialog can open
 * behind the window the user is in. Without a cancel button "Later" is an
 * answer like any other, not an error to tell apart from a real failure.
 *
 * Subline's icon when it exists; if the dialog fails with it (a moved app),
 * it is shown once more without. Only a dialog that could not be shown at all
 * is "failed". An answer that cannot be read restarts nothing.
 */
export async function askRestartMac(prompt: RestartPrompt, exec: Exec, iconPath: string | null = null): Promise<RestartChoice> {
    const escape = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const seconds = Math.max(1, Math.round(prompt.timeoutMs / 1000));
    const args = (icon: string | null): string[] => [
        "-e", "activate",
        "-e", `display dialog "${escape(prompt.message)}" with title "Subline"`
            + ` buttons {"${escape(prompt.later)}", "${escape(prompt.restart)}"} default button "${escape(prompt.restart)}"`
            + ` giving up after ${seconds}`
            + (icon === null ? " with icon note" : ` with icon (POSIX file "${escape(icon)}")`)
    ];
    let stdout: string;
    try {
        stdout = (await exec("/usr/bin/osascript", args(iconPath))).stdout;
    } catch {
        if (iconPath === null) return "failed";
        try {
            stdout = (await exec("/usr/bin/osascript", args(null))).stdout;
        } catch {
            return "failed";
        }
    }
    if (/gave up:\s*true/.test(stdout)) return "timeout";
    const button = /button returned:([^,\n]*)/.exec(stdout)?.[1]?.trim();
    return button === prompt.restart ? "restart" : "later";
}

/**
 * The restart window on Windows: the same window as a Windows Forms dialog,
 * centred and on top, "Restart Discord" the default (Enter) and "Later" the
 * cancel (Esc, or closing it). A timer closes it after `prompt.timeoutMs`:
 * a message box cannot give up by itself, and the run must never wait for
 * ever. It prints one word, read here.
 *
 * Quoting as notifyWindows: quote characters are REPLACED, not escaped. The
 * text is our own fixed copy. Subline's icon is read from its .exe, inside a
 * try, so a path that will not load only loses the icon.
 */
export async function askRestartWindows(prompt: RestartPrompt, exec: Exec, iconPath: string | null = null): Promise<RestartChoice> {
    const safe = (value: string): string => value.replace(/['"`$]/g, " ").replace(/\s+/g, " ").trim();
    const intervalMs = Math.max(1000, Math.round(prompt.timeoutMs));
    let stdout: string;
    try {
        stdout = (await exec("powershell", [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle", "Hidden",
            "-Command",
            "Add-Type -AssemblyName System.Windows.Forms;"
            + "Add-Type -AssemblyName System.Drawing;"
            + "[System.Windows.Forms.Application]::EnableVisualStyles();"
            + "$f = New-Object System.Windows.Forms.Form;"
            + "$f.Text = 'Subline';"
            + "$f.StartPosition = 'CenterScreen';"
            + "$f.TopMost = $true;"
            + "$f.FormBorderStyle = 'FixedDialog';"
            + "$f.MaximizeBox = $false;"
            + "$f.MinimizeBox = $false;"
            + "$f.ClientSize = New-Object System.Drawing.Size(440, 150);"
            + "$f.Font = New-Object System.Drawing.Font('Segoe UI', 10);"
            + (iconPath === null ? "" : `try { $f.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon('${safe(iconPath)}') } catch {};`)
            + "$l = New-Object System.Windows.Forms.Label;"
            + `$l.Text = '${safe(prompt.message)}';`
            + "$l.SetBounds(20, 20, 400, 64);"
            + "$r = New-Object System.Windows.Forms.Button;"
            + `$r.Text = '${safe(prompt.restart)}';`
            + "$r.SetBounds(270, 100, 150, 32);"
            + "$r.DialogResult = 'OK';"
            + "$n = New-Object System.Windows.Forms.Button;"
            + `$n.Text = '${safe(prompt.later)}';`
            + "$n.SetBounds(150, 100, 110, 32);"
            + "$n.DialogResult = 'Cancel';"
            + "$f.Controls.AddRange(@($l, $n, $r));"
            + "$f.AcceptButton = $r;"
            + "$f.CancelButton = $n;"
            + "$t = New-Object System.Windows.Forms.Timer;"
            + `$t.Interval = ${intervalMs};`
            + "$t.Add_Tick({ $t.Stop(); $f.Tag = 'timeout'; $f.Close() });"
            + "$f.Add_Shown({ $f.Activate(); [void]$r.Focus() });"
            // The helper starts PowerShell hidden, and Windows applies that to
            // the FIRST window a process shows. An invisible throwaway form
            // takes it, so the real one is not the window that stays hidden.
            + "$p = New-Object System.Windows.Forms.Form;"
            + "$p.ShowInTaskbar = $false;"
            + "$p.FormBorderStyle = 'None';"
            + "$p.Opacity = 0;"
            + "$p.StartPosition = 'Manual';"
            + "$p.Location = New-Object System.Drawing.Point(-32000, -32000);"
            + "$p.Size = New-Object System.Drawing.Size(1, 1);"
            + "try { $p.Show(); $p.Close() } catch {};"
            // Started before the dialog, not when it is shown: a dialog that
            // never appears still closes on time.
            + "$t.Start();"
            + "$res = $f.ShowDialog();"
            + "$t.Dispose();"
            + "if ($f.Tag -eq 'timeout') { 'timeout' } elseif ($res -eq [System.Windows.Forms.DialogResult]::OK) { 'restart' } else { 'later' }"
        ])).stdout;
    } catch {
        return "failed";
    }
    const word = stdout.trim().split(/\s+/).pop();
    return word === "restart" ? "restart" : word === "timeout" ? "timeout" : "later";
}

/** `launchctl`, wrapped so the tests never spawn it. */
export function createLaunchctl(exec: Exec = run): LaunchctlPort {
    return {
        async bootstrap(plistPath: string, uid: number): Promise<Result<true>> {
            try {
                await exec("/bin/launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
                return ok(true);
            } catch (cause) {
                return err<true>("HELPER_REGISTRATION_FAILED", "launchctl refused to register the Subline helper.", {
                    path: plistPath,
                    cause
                });
            }
        },
        async bootout(label: string, uid: number): Promise<Result<true>> {
            try {
                await exec("/bin/launchctl", ["bootout", `gui/${uid}/${label}`]);
                return ok(true);
            } catch (cause) {
                return err<true>("HELPER_REGISTRATION_FAILED", "launchctl refused to unregister the Subline helper.", {
                    cause
                });
            }
        },
        async isLoaded(label: string, uid: number): Promise<boolean> {
            try {
                await exec("/bin/launchctl", ["print", `gui/${uid}/${label}`]);
                return true;
            } catch {
                return false;
            }
        }
    };
}

/**
 * The Windows scheduler, as a port.
 *
 * `/F` on both Create and Delete: without it schtasks prompts on stdin, and a
 * background process with no console waits for an answer that can never come.
 * `exists` treats any non-zero exit as absent — schtasks distinguishes "not
 * found" from other failures only in localised text, and guessing at translated
 * strings is how a check silently inverts on a non-English Windows.
 */
/** Written by the mod's quit hook (scripts/vencordRewrites.mjs QUIT_HOOK_BLOCK). */
export const DISCORD_QUIT_FILENAME = "discord-quit.json";

export function createSchtasks(exec: Exec = run): SchtasksPort {
    /** One /Query /XML read: both the command and the interval come from it. */
    const queryXml = async (name: string): Promise<string | null> => {
        try {
            return (await exec("schtasks", ["/Query", "/TN", name, "/XML"])).stdout;
        } catch {
            return null;
        }
    };
    return {
        async create(name: string, xmlPath: string): Promise<Result<true>> {
            try {
                await exec("schtasks", ["/Create", "/TN", name, "/XML", xmlPath, "/F"]);
                return ok(true);
            } catch (cause) {
                return err<true>("HELPER_REGISTRATION_FAILED", "Windows refused to register the Subline helper task.", {
                    path: name,
                    cause
                });
            }
        },
        /**
         * Register without an XML document.
         *
         * The fallback for when Task Scheduler refuses the precise definition.
         * It loses StartWhenAvailable and the at-logon run — a machine switched
         * off at the scheduled hour simply waits for the next one — but it uses
         * only flags that every supported Windows accepts, and a helper that
         * repairs Discord an hour late beats no helper at all.
         */
        async createSimple(name: string, command: string): Promise<Result<true>> {
            try {
                // Every 5 minutes, like the XML definition (WINDOWS_INTERVAL_SECONDS).
                await exec("schtasks", ["/Create", "/TN", name, "/TR", command, "/SC", "MINUTE", "/MO", "5", "/F"]);
                return ok(true);
            } catch (cause) {
                return err<true>("HELPER_REGISTRATION_FAILED", "Windows refused the simplified helper task too.", {
                    path: name,
                    cause
                });
            }
        },
        async remove(name: string): Promise<Result<true>> {
            try {
                await exec("schtasks", ["/Delete", "/TN", name, "/F"]);
                return ok(true);
            } catch (cause) {
                return err<true>("HELPER_REGISTRATION_FAILED", "Windows refused to remove the Subline helper task.", {
                    path: name,
                    cause
                });
            }
        },
        async exists(name: string): Promise<boolean> {
            try {
                await exec("schtasks", ["/Query", "/TN", name]);
                return true;
            } catch {
                return false;
            }
        },
        async queryCommand(name: string): Promise<string | null> {
            const xml = await queryXml(name);
            return xml === null ? null : taskCommandFromXml(xml);
        },
        async queryInterval(name: string): Promise<string | null> {
            const xml = await queryXml(name);
            return xml === null ? null : taskIntervalFromXml(xml);
        },
        async queryDefinition(name: string): Promise<{ command: string | null; interval: string | null } | null> {
            const xml = await queryXml(name);
            return xml === null ? null : { command: taskCommandFromXml(xml), interval: taskIntervalFromXml(xml) };
        },
        /**
         * Stop a run of the task that is going right now. Deleting the task
         * does not end a helper already running (waiting for Discord to
         * close), which then carried on. Failure is ignored: there is often
         * nothing running.
         */
        async end(name: string): Promise<void> {
            try {
                await exec("schtasks", ["/End", "/TN", name]);
            } catch {
                // Not running, or already gone.
            }
        },
        async run(name: string): Promise<Result<true>> {
            try {
                await exec("schtasks", ["/Run", "/TN", name]);
                return ok(true);
            } catch (cause) {
                return err<true>("HELPER_REGISTRATION_FAILED", "Windows did not start the Subline helper task.", { path: name, cause });
            }
        },
        async isRunning(name: string): Promise<boolean | null> {
            const split = name.lastIndexOf("\\");
            const taskPath = name.slice(0, split + 1);
            const taskName = name.slice(split + 1);
            // Single quotes, doubled inside: the names are our own constants,
            // but nothing reaches the command line unquoted.
            const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
            try {
                const { stdout } = await exec("powershell.exe", [
                    "-NoProfile", "-NonInteractive", "-Command",
                    `(Get-ScheduledTask -TaskPath ${quote(taskPath)} -TaskName ${quote(taskName)}).State`
                ]);
                const state = stdout.trim();
                return state === "" ? null : state === "Running";
            } catch {
                return null;
            }
        }
    };
}

/**
 * The app update's ports. From the guard copy (guardCopy.ts, an old computer
 * the mod upgraded) the app to bring up to date is the USER'S Subline.app,
 * at its own version, not the copy: Subline replacing Subline is allowed by
 * App Management, which is the point of the copy. No user app found: nothing
 * is replaced (appPath null).
 */
function appUpdatePortsFor(
    options: RealHelperPortsOptions,
    platform: NodeJS.Platform,
    home: string,
    productDir: string | null,
    exec: Exec,
    fetchImpl: typeof fetch
): AppUpdatePorts {
    const ownApp = installedAppPathFor(options.execPath ?? process.execPath, platform);
    const facts = guardCopyFacts({
        platform,
        home,
        productDir,
        ownApp,
        exists: path => existsSync(path),
        readText: path => {
            try {
                return readFileSync(path, "utf8");
            } catch {
                return null;
            }
        }
    });
    return createAppUpdatePorts({
        platform,
        arch: process.arch,
        currentVersion: facts.runningFromCopy ? (facts.installedVersion ?? "0.0.0") : options.productVersion,
        appPath: facts.runningFromCopy ? facts.installedApp : ownApp,
        productDir,
        exec,
        fetchImpl,
        ...(platform === "darwin" ? { diskImageMounts: createDiskImageMounts(exec) } : {})
    });
}

const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function createHelperPorts(options: RealHelperPortsOptions): HelperPorts {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    const exec: Exec = options.exec ?? run;
    const fetchImpl = options.fetchImpl ?? fetch;

    const productDir = productDirFor(platform, env, home);
    // THIS account's Application Support (Discord's launcher layout), from
    // `home` like every other per-user path here; off when a test points the
    // search elsewhere without naming one.
    const macSupportRoot = options.macSupportRoot !== undefined
        ? options.macSupportRoot
        : options.searchRoots === undefined ? defaultMacSupportRoot(home) : null;
    const modDir = modBundleDirFor(platform, env, home);
    const uid = options.uid ?? process.getuid?.();
    const statePath = productDir === null ? null : helperStatePathFor(productDir);
    const appIconPath = options.appIconPath === undefined ? defaultAppIconPath(platform) : options.appIconPath;

    return {
        platform,
        productVersion: options.productVersion,
        log: options.log,
        now: () => Date.now(),
        sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),

        productDir,
        modBundleDir: modDir,

        locate: () => {
            const live = locateDiscordInstalls({
                platform,
                ...(options.searchRoots === undefined ? {} : { searchRoots: options.searchRoots }),
                macSupportRoot,
                // Why a Discord was not found (a launcher with no whole real
                // app, an unreadable folder) goes in the log, never a guess.
                onIgnoredError: detail => options.log.warn("locate.skipped", detail)
            });
            // Plus every Discord this account patched by hand (PTB, Canary,
            // an unusual folder), so it is repaired after a Discord update
            // too. A remembered path that is gone is skipped and logged.
            const remembered = locateRemembered(readPatchedInstalls(productDir), {
                platform,
                macSupportRoot,
                onSkipped: detail => options.log.warn("locate.remembered-skipped", detail)
            });
            if (remembered.length === 0) return live;
            const merged: DiscordInstall[] = [...(live.ok ? live.value : [])];
            for (const install of remembered) {
                if (!merged.some(known => known.rootPath === install.rootPath || known.stableId === install.stableId)) merged.push(install);
            }
            return ok(merged);
        },
        // The installed bundle's loader is ours by definition, wherever it lives.
        inspect: install => inspectInstall(install, { ownLoaderPaths: modDir === null ? [] : [loaderPathFor(modDir)] }),
        readMarker: resourcesPath => readMarker(resourcesPath),
        readDiscordVersion: install => readDiscordVersion(install),
        verifyPatch: (install, expected) => verifyPatch(install, expected),
        patch: (install, patchOptions) =>
            patchInstall(install, {
                modBundleDir: patchOptions.modBundleDir,
                productVersion: options.productVersion
                // `overwriteForeignMod` is deliberately never passed. A helper
                // that could patch over another mod would do it while nobody was
                // there to consent (spec §3 step 4).
            }),

        adopt: (install, adoptOptions) =>
            adoptPatch(install, { modBundleDir: adoptOptions.modBundleDir, productVersion: options.productVersion }),

        inspectBundle: dir => inspectModBundle(dir),
        shippedBundleDir: options.shippedBundleDir ?? null,
        installBundle: sourceDir =>
            modDir === null
                ? err("MOD_BUNDLE_INVALID", "Subline does not know where to install the mod on this platform.")
                : installModBundle({ sourceDir, destDir: modDir }),

        discordRunning: async install =>
            (await isDiscordRunning({
                branch: install.branch,
                platform,
                // THIS user's processes only (macOS): another account's
                // Discord is not a reason to tell this one to restart.
                listProcesses: () => listProcesses(platform, exec, undefined, uid)
            })).length > 0,
        ...(platform === "win32"
            ? {
                discordHoldsInstall: async (install: DiscordInstall) => {
                    const running = await isDiscordRunning({
                        branch: install.branch,
                        platform,
                        listProcesses: () => listProcesses(platform, exec, undefined, uid)
                    });
                    if (running.length === 0) return false;
                    const paths = await discordExecutablePaths(exec, processNameFor(install.branch, "win32"));
                    // The lookup failed or saw nothing: the name match decides, as before.
                    // Fewer paths than processes: one was missed, so it may be here.
                    if (paths === null || paths.length < running.length) return true;
                    return pathsHoldInstall(paths, install.rootPath);
                },
                discordQuitAt: () => {
                    if (productDir === null) return null;
                    try {
                        const at = (JSON.parse(readFileSync(join(productDir, DISCORD_QUIT_FILENAME), "utf8")) as { at?: unknown } | null)?.at;
                        return typeof at === "number" && Number.isFinite(at) ? at : null;
                    } catch {
                        return null;
                    }
                }
            }
            : {}),
        uptimeMs: () => {
            try {
                return uptime() * 1000;
            } catch {
                return null;
            }
        },
        mtimeOf: path => {
            try {
                return statSync(path).mtimeMs;
            } catch {
                return null;
            }
        },

        readState: () => (statePath === null ? emptyState() : readHelperState(statePath)),
        writeState: (state: HelperState) =>
            statePath === null
                ? err<string>("IO_ERROR", "Subline has no per-user directory on this platform.")
                : writeHelperState(statePath, state),

        releaseManifestUrl: options.releaseManifestUrl ?? null,
        fetchText: async url => {
            const body = await fetchBody(url, fetchImpl);
            return body.ok ? ok(body.value.text()) : body;
        },
        fetchBinary: async url => {
            const body = await fetchBody(url, fetchImpl);
            return body.ok ? ok(body.value.bytes) : body;
        },
        unpack: (bytes, artifactName) => unpackArchive(bytes, artifactName, exec, platform),
        discardUnpacked: dir => {
            // The bundle sits inside the scratch root `unpackArchive` made; remove
            // the whole thing rather than leaving the archive behind. Only that
            // root: anything that is not one is left alone.
            const scratch = scratchRootOf(dir);
            if (scratch === null) return;
            try {
                rmSync(scratch, { recursive: true, force: true });
            } catch {
                // A stranded temp directory is cosmetic and must never mask a real
                // failure in the run that produced it.
            }
        },

        ...((options.appUpdate === true && (platform === "darwin" || platform === "win32"))
            ? { appUpdate: appUpdatePortsFor(options, platform, home, productDir, exec, fetchImpl) }
            : {}),
        // THE GUARD (guard.ts): adoption, the report to the relay, the user
        // notice. Only for the helper run (the same switch as the app update):
        // a window or a test never reports.
        ...((options.appUpdate === true && (platform === "darwin" || platform === "win32"))
            ? {
                guard: createGuardPorts({
                    platform,
                    env,
                    home,
                    productDir,
                    productVersion: options.productVersion,
                    ownApp: installedAppPathFor(options.execPath ?? process.execPath, platform),
                    fetchImpl
                })
            }
            : {}),

        verifyBeacon: verifyOptions => verifyOnce({ ...verifyOptions, platform, env, home }),
        notify: alert => notify(alert, platform, exec, options.log),
        // The restart window and its button (0.2.9). macOS asks Discord to
        // quit and waits; Windows closes it fully, since a polite close only
        // hides it near the clock. Discord is opened again whatever the quit
        // did (restartDiscord), and only ever after the click.
        ...(platform === "darwin" || platform === "win32"
            ? {
                askRestart: (prompt: RestartPrompt) => platform === "win32"
                    ? askRestartWindows(prompt, exec, appIconPath)
                    : askRestartMac(prompt, exec, appIconPath),
                restartDiscord: (install: DiscordInstall, beforeOpen?: () => Promise<DiscordInstall | null>) => {
                    // The Discord to open: the one found after the repair, when
                    // a Windows update moved it to a new folder meanwhile.
                    let target = install;
                    return restartDiscord({
                        branch: install.branch,
                        platform,
                        listProcesses: () => listProcesses(platform, exec, undefined, uid),
                        requestQuit: () => requestQuit(install.branch, platform, exec),
                        forceQuit: () => forceQuit(install.branch, platform, exec),
                        escalate: platform === "win32",
                        ...(beforeOpen === undefined ? {} : {
                            beforeOpen: async () => {
                                target = (await beforeOpen()) ?? install;
                            }
                        }),
                        open: async () => {
                            const launched = await launchDiscord(target, platform, exec);
                            if (!launched.ok) {
                                const cause = launched.error.cause;
                                throw new Error(`${launched.error.message}${cause === undefined ? "" : ` (${cause})`}`);
                            }
                        }
                    });
                }
            }
            : {}),

        // Is Subline still installed? Asked before every write. macOS too
        // (audit 2026-10-06 #46): when `launchctl print` failed while the job
        // was loaded, Uninstall deleted the plist under a live job, and the
        // job then downloaded the bundle and patched Discord again. The plist
        // is always written by temp file and rename, so it is never briefly
        // missing.
        // Only a definite "absent", seen twice, stops the run (registration.ts):
        // an error while checking means keep guarding.
        ...(platform === "win32"
            ? { stillRegistered: () => stillRegisteredWith(() => taskRegistration(exec, HELPER_TASK_NAME), sleepMs) }
            : platform === "darwin"
                ? { stillRegistered: () => stillRegisteredWith(() => plistRegistration(launchAgentPlistPath(home)), sleepMs) }
                : {}),
        recoverBundle: dir => recoverModBundle(dir, platform),
        unpatch: install => unpatchInstall(install, {
            ownLoaderPaths: modDir === null ? [] : [loaderPathFor(modDir)],
            ...(platform === "darwin" ? { isOtherAccountLoader: (loaderPath: string) => isOtherAccountLoader(loaderPath, home, platform) } : {})
        }),
        rememberedStableIds: () => new Set(readPatchedInstalls(productDir).map(entry => entry.stableId)),
        stateUnreadable: () => (statePath === null ? null : helperStateUnreadable(statePath)),
        ...(platform === "win32"
            ? {
                // Our stub in another app folder of the same branch: the
                // Discord this user ran before it updated was Subline's.
                siblingCarriesOurMark: (install: DiscordInstall) => siblingAppInstalls(install, platform).some(sibling => {
                    const state = inspectInstall(sibling, { ownLoaderPaths: modDir === null ? [] : [loaderPathFor(modDir)] });
                    return state.ok && state.value.mod === "subline"
                        && (state.value.kind === "patched-by-us" || state.value.reason === "our-patch-without-backup");
                })
            }
            : {}),
        ...(platform === "darwin"
            ? {
                isOtherAccountLoader: (loaderPath: string) => isOtherAccountLoader(loaderPath, home, platform),
                // A newer Discord waiting to start (helper.ts patchWaitingCopies).
                waitingCopies: (install: DiscordInstall) => (macSupportRoot === null ? [] : macWaitingHosts(install, platform, macSupportRoot))
            }
            : {})
    };
}

/**
 * Tell the user something, on whichever platform this is.
 *
 * A failure to notify NEVER fails the run — the helper's job is repairing
 * Discord, and an undelivered message must not undo a completed repair. But it
 * is logged, and that is the whole point: this used to be
 * `platform === "darwin" ? notifyMac(...) : Promise.resolve()`, so on Windows
 * every alert the helper ever raised was discarded by an expression that looked
 * like a platform check and read, in the log, exactly like a successful
 * notification. Nobody would have found that from the outside.
 */
export async function notify(
    alert: Alert,
    platform: NodeJS.Platform,
    exec: Exec,
    log?: FlowLogger
): Promise<void> {
    try {
        if (platform === "darwin") await notifyMac(alert, exec);
        else if (platform === "win32") await notifyWindows(alert, exec);
        else {
            log?.warn("notify.unsupported", { platform, code: alert.code });
            return;
        }
        log?.info("notify.sent", { platform, code: alert.code });
    } catch (cause) {
        log?.warn("notify.failed", {
            platform,
            code: alert.code,
            cause: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
        });
    }
}

/**
 * A Windows notification.
 *
 * A balloon tip through `System.Windows.Forms`, not a WinRT toast: a toast has
 * to be raised under a registered AppUserModelID, and when it is not, Windows
 * drops it silently rather than erroring — which is the exact failure mode this
 * whole change exists to remove. The balloon has no such requirement.
 *
 * `-NonInteractive -NoProfile` because a background task inherits no console: a
 * PowerShell that decides to prompt, or that runs a user profile script which
 * does, would hang until the task's time limit rather than notify anybody.
 *
 * Quoting is done by REPLACING quotes, not escaping them. Our messages are
 * fixed strings with scalars interpolated (spec §7 — never message text), so
 * nothing is lost, and there is no escaping scheme to get subtly wrong inside a
 * string that is already nested two levels deep.
 */
export async function notifyWindows(alert: Alert, exec: Exec): Promise<void> {
    const safe = alert.message.replace(/['"`$]/g, " ").replace(/\s+/g, " ").trim();
    await exec("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle", "Hidden",
        "-Command",
        "Add-Type -AssemblyName System.Windows.Forms;"
        + "$n = New-Object System.Windows.Forms.NotifyIcon;"
        + "$n.Icon = [System.Drawing.SystemIcons]::Information;"
        + "$n.Visible = $true;"
        + `$n.ShowBalloonTip(10000, 'Subline', '${safe}', 'Info');`
        // Long enough for the balloon to be seen, short enough that the task's
        // ExecutionTimeLimit is never the thing that ends it.
        + "Start-Sleep -Seconds 8;"
        + "$n.Dispose()"
    ]);
}

function emptyState(): HelperState {
    // `state.ts` owns the shape; a path that cannot be read yields the empty
    // state, which is exactly what "no per-user directory" should produce.
    return readHelperState("");
}
