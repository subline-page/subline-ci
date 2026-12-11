/**
 * The real I/O behind appUpdate.ts: streaming download, the disk image, the
 * signature checks, the Windows hand-off. Each port says why it failed (the
 * errno, the tool's own words), never a guess.
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
// Electron's patched node:fs treats every app.asar inside Subline.app as a
// folder: removing or renaming an app bundle through it fails part way. So
// every call here goes through the unpatched module (patcher/realFs.ts).
import {
    accessSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
    renameSync, rmdirSync, rmSync, statfsSync, writeFileSync, writeSync
} from "../patcher/realFs.js";
import { join, win32 } from "node:path";

import type { Exec, ExecBoth } from "../patcher/exec.js";
import { hiddenExecBoth } from "../patcher/exec.js";
import type { Result } from "../patcher/result.js";
import { err, ok } from "../patcher/result.js";
import type { AppUpdatePorts, MacAppIdentity, WindowsHandOffResult, WindowsSignature } from "./appUpdate.js";
import { APP_UPDATE_DIRNAME, errorFrom, parseHandOffResult, psQuote, SELF_CHECK_FLAG, WINDOWS_RESULT_FILENAME } from "./appUpdate.js";
import type { DiskImageMounts } from "./launchAgent.js";
import { temporaryAppLocation } from "./launchAgent.js";
import { ALLOWED_RELEASE_HOSTS } from "./release.js";

/** A whole app download (about 100 MB) may take this long before it is a failure. */
export const APP_DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
export const SELF_CHECK_TIMEOUT_MS = 90_000;

/**
 * The installed app this process belongs to, or null when it is not a
 * packaged Subline (a dev run uses Electron's own binary; a test runs node).
 */
export function installedAppPathFor(execPath: string, platform: NodeJS.Platform): string | null {
    if (platform === "darwin") {
        const match = /^(.*\/Subline\.app)\/Contents\/MacOS\/Subline$/.exec(execPath);
        return match?.[1] ?? null;
    }
    if (platform === "win32") {
        return win32.basename(execPath).toLowerCase() === "subline.exe" ? win32.dirname(execPath) : null;
    }
    return null;
}

/** One `ps -axww -o pid=,args=` / Win32_Process line: a Subline window, not a helper or a child process. */
export function isSublineWindowLine(line: string, exe: string, ownPid: number, platform: NodeJS.Platform): boolean {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) return false;
    if (Number(match[1]) === ownPid) return false;
    let args = match[2]!.trim();
    let program = args;
    if (platform === "win32") {
        // "C:\…\Subline.exe" --flag   or   C:\…\Subline.exe --flag
        const quoted = /^"([^"]+)"(.*)$/.exec(args);
        program = quoted !== null ? quoted[1]! : args.split(" ")[0]!;
        args = quoted !== null ? quoted[2]!.trim() : args.slice(program.length).trim();
        if (program.toLowerCase() !== exe.toLowerCase()) return false;
    } else {
        if (args !== exe && !args.startsWith(`${exe} `)) return false;
        args = args.slice(exe.length).trim();
    }
    return !/(^|\s)(--helper|--uninstall|--type=|--self-check)/.test(args);
}

/** codesign / spctl output (they write to stderr). */
export function parseCodesignDisplay(text: string): { teamId: string | null; bundleId: string | null } {
    const team = /^TeamIdentifier=(\S+)$/m.exec(text)?.[1] ?? null;
    const id = /^Identifier=(\S+)$/m.exec(text)?.[1] ?? null;
    return { teamId: team === "not set" ? null : team, bundleId: id };
}

/** spctl accepted it as notarized (or Gatekeeper is switched off, when only the signature can be checked). */
export function spctlAccepts(text: string): boolean {
    return /source=Notarized Developer ID/.test(text) || /override=security disabled/.test(text);
}

type RunBoth = ExecBoth;

export interface AppUpdatePortsOptions {
    platform: NodeJS.Platform;
    arch: string;
    currentVersion: string;
    appPath: string | null;
    productDir: string | null;
    exec: Exec;
    fetchImpl: typeof fetch;
    diskImageMounts?: DiskImageMounts;
    pid?: number;
    runBoth?: RunBoth;
}

export function createAppUpdatePorts(o: AppUpdatePortsOptions): AppUpdatePorts {
    const both = o.runBoth ?? hiddenExecBoth();
    const workDir = o.productDir === null ? null : join(o.productDir, APP_UPDATE_DIRNAME);
    const ownPid = o.pid ?? process.pid;
    const powershell = (command: string) => o.exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]);

    const ports: AppUpdatePorts = {
        platform: o.platform,
        arch: o.arch,
        currentVersion: o.currentVersion,
        appPath: o.appPath,
        workDir,
        pid: ownPid,

        temporaryLocation: async () => {
            if (o.appPath === null || o.platform !== "darwin") return null;
            const verdict = await temporaryAppLocation(o.appPath, o.diskImageMounts);
            return verdict.temporary ? verdict.reason : null;
        },

        sublineWindowRunning: async () => {
            if (o.appPath === null) return null;
            try {
                if (o.platform === "darwin") {
                    const exe = join(o.appPath, "Contents", "MacOS", "Subline");
                    const { stdout } = await o.exec("/bin/ps", ["-axww", "-o", "pid=,args="]);
                    return stdout.split("\n").some(line => isSublineWindowLine(line, exe, ownPid, "darwin"));
                }
                if (o.platform === "win32") {
                    const exe = join(o.appPath, "Subline.exe");
                    const { stdout } = await powershell(
                        "Get-CimInstance Win32_Process -Filter \"Name='Subline.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"
                    );
                    return stdout.split(/\r?\n/).some(line => isSublineWindowLine(line, exe, ownPid, "win32"));
                }
            } catch {
                return null;
            }
            return null;
        },

        canWrite: path => {
            try {
                accessSync(path, constants.W_OK);
                return true;
            } catch {
                return false;
            }
        },
        freeBytes: dir => {
            try {
                const s = statfsSync(dir);
                return Number(s.bavail) * Number(s.bsize);
            } catch {
                return null;
            }
        },
        exists: path => existsSync(path),
        rename: (from, to) => {
            try {
                renameSync(from, to);
                return ok(true);
            } catch (cause) {
                return errorFrom<true>("IO_ERROR", `could not rename ${from} to ${to}`, cause);
            }
        },
        remove: path => {
            try {
                rmSync(path, { recursive: true, force: true });
            } catch {
                // Left behind: the next attempt removes it first, and says so if it cannot.
            }
        },
        ensureDir: path => {
            try {
                mkdirSync(path, { recursive: true });
                return ok(true);
            } catch (cause) {
                return errorFrom<true>("IO_ERROR", `could not create ${path}`, cause);
            }
        },

        download: (url, dest, maxBytes) => downloadToFile(o.fetchImpl, url, dest, maxBytes),

        ...(o.platform === "darwin" ? {
            extractMacApp: async (dmgPath: string, dest: string): Promise<Result<true>> => {
                if (workDir === null) return err<true>("IO_ERROR", "no folder to mount the disk image in");
                let mount: string;
                try {
                    mount = mkdtempSync(join(workDir, "mnt-"));
                } catch (cause) {
                    return errorFrom<true>("IO_ERROR", "could not make a mount point", cause);
                }
                let attached = false;
                try {
                    const attach = await both("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount, dmgPath], 300_000);
                    if (attach.code !== 0) return err<true>("IO_ERROR", `hdiutil could not open the disk image: ${attach.stderr.trim().slice(0, 200)}`);
                    attached = true;
                    if (!readdirSync(mount).includes("Subline.app")) return err<true>("RELEASE_UNVERIFIED", "the disk image holds no Subline.app");
                    const copy = await both("/usr/bin/ditto", [join(mount, "Subline.app"), dest], 600_000);
                    if (copy.code !== 0) return err<true>("IO_ERROR", `the new app could not be copied out of the disk image: ${copy.stderr.trim().slice(0, 200)}`);
                    return ok(true);
                } catch (cause) {
                    return errorFrom<true>("IO_ERROR", "the disk image could not be read", cause);
                } finally {
                    if (attached) {
                        const detached = await both("/usr/bin/hdiutil", ["detach", mount], 60_000);
                        if (detached.code !== 0) await both("/usr/bin/hdiutil", ["detach", "-force", mount], 60_000);
                    }
                    try { rmdirSync(mount); } catch { /* still mounted, or gone: left for the next tidy */ }
                }
            },

            inspectMacApp: async (appPath: string): Promise<Result<MacAppIdentity>> => {
                const verify = await both("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], 300_000);
                if (verify.code !== 0) return err<MacAppIdentity>("RELEASE_UNVERIFIED", `codesign refused it: ${verify.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200)}`);
                const display = await both("/usr/bin/codesign", ["--display", "--verbose=2", appPath]);
                const { teamId, bundleId } = parseCodesignDisplay(`${display.stdout}\n${display.stderr}`);
                const assess = await both("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", appPath], 300_000);
                const notarized = assess.code === 0 && spctlAccepts(`${assess.stdout}\n${assess.stderr}`);
                let version: string | null = null;
                try {
                    const plist = await both("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")]);
                    version = plist.code === 0 ? plist.stdout.trim() : null;
                } catch {
                    version = null;
                }
                return ok({ teamId, bundleId, version, notarized });
            },

            selfCheck: async (appPath: string): Promise<Result<string>> => {
                if (workDir === null) return err<string>("IO_ERROR", "no folder for the self-check");
                const out = join(workDir, `self-check-${Date.now()}.json`);
                try {
                    const run = await both(join(appPath, "Contents", "MacOS", "Subline"), [`${SELF_CHECK_FLAG}=${out}`], SELF_CHECK_TIMEOUT_MS);
                    let version: unknown = null;
                    try {
                        version = (JSON.parse(readFileSync(out, "utf8")) as { version?: unknown }).version;
                    } catch {
                        version = null;
                    }
                    if (typeof version !== "string") {
                        return err<string>("RELEASE_UNVERIFIED", `the new app wrote no self-check (exit ${run.code}${run.stderr.trim() === "" ? "" : `: ${run.stderr.trim().slice(0, 160)}`})`);
                    }
                    return ok(version);
                } finally {
                    try { rmSync(out, { force: true }); } catch { /* cosmetic */ }
                }
            }
        } : {}),

        ...(o.platform === "win32" ? {
            windowsSignature: async (path: string): Promise<Result<WindowsSignature>> => {
                try {
                    const { stdout } = await powershell(
                        `$s = Get-AuthenticodeSignature -LiteralPath ${psQuote(path)}; "$($s.Status)|$($s.SignerCertificate.Subject)"`
                    );
                    const line = stdout.trim().split(/\r?\n/).pop() ?? "";
                    const [status, ...rest] = line.split("|");
                    if (!status) return err<WindowsSignature>("UNEXPECTED", "Get-AuthenticodeSignature said nothing");
                    const signer = rest.join("|").trim();
                    return ok({ status: status.trim(), signer: signer === "" ? null : signer });
                } catch (cause) {
                    return errorFrom<WindowsSignature>("UNEXPECTED", "the installer's signature could not be read", cause);
                }
            },
            handOff: async (script: string, scriptPath: string): Promise<Result<true>> => {
                try {
                    // A BOM, so Windows PowerShell reads a non-ASCII user folder right.
                    writeFileSync(scriptPath, `\uFEFF${script}`, "utf8");
                } catch (cause) {
                    return errorFrom<true>("IO_ERROR", "could not write the update script", cause);
                }
                const command = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;
                try {
                    // WMI starts it outside this process tree and its job, so neither
                    // this helper exiting nor the installer's taskkill of every
                    // Subline.exe tree can end it.
                    const { stdout } = await powershell(
                        `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(command)} }; "$($r.ReturnValue)"`
                    );
                    const code = stdout.trim().split(/\r?\n/).pop()?.trim();
                    if (code !== "0") return err<true>("UNEXPECTED", `Windows did not start the update script (Win32_Process.Create returned ${code ?? "nothing"})`);
                    return ok(true);
                } catch (cause) {
                    return errorFrom<true>("UNEXPECTED", "Windows did not start the update script", cause);
                }
            },
            readHandOffResult: (): WindowsHandOffResult | null => {
                if (workDir === null) return null;
                try {
                    return parseHandOffResult(readFileSync(join(workDir, WINDOWS_RESULT_FILENAME), "utf8"));
                } catch {
                    return null;
                }
            },
            clearHandOffResult: () => {
                if (workDir === null) return;
                try { rmSync(join(workDir, WINDOWS_RESULT_FILENAME), { force: true }); } catch { /* read again next run */ }
            }
        } : {})
    };
    return ports;
}

/**
 * Stream `url` to `dest`, hashing as it arrives. The final URL (after
 * GitHub's redirect) must still be a release host. More than `maxBytes`
 * stops the download.
 */
export async function downloadToFile(
    fetchImpl: typeof fetch, url: string, dest: string, maxBytes: number, timeoutMs: number = APP_DOWNLOAD_TIMEOUT_MS
): Promise<Result<{ bytes: number; sha256: string }>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let fd: number | null = null;
    /** Set while a disk call runs: its failure is the disk's (ENOSPC, EACCES...), not the network's. */
    let onDisk = false;
    try {
        const response = await fetchImpl(url, { signal: controller.signal, redirect: "follow" });
        if (!response.ok || response.body === null) {
            return err("NETWORK_ERROR", `The app download answered ${response.status}.`, { path: url });
        }
        let finalHost = "";
        try { finalHost = new URL(response.url || url).hostname; } catch { finalHost = ""; }
        if (!ALLOWED_RELEASE_HOSTS.includes(finalHost)) {
            return err("RELEASE_UNVERIFIED", `The app download was redirected to ${finalHost || "an unknown host"}, which is not a Subline release host.`, { path: url });
        }
        onDisk = true;
        fd = openSync(dest, "w");
        onDisk = false;
        const hash = createHash("sha256");
        let total = 0;
        const reader = response.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                controller.abort();
                return err("RELEASE_UNVERIFIED", `The app download is larger than the ${maxBytes} bytes published for it.`, { path: url });
            }
            hash.update(value);
            onDisk = true;
            let offset = 0;
            while (offset < value.byteLength) offset += writeSync(fd, value, offset, value.byteLength - offset);
            onDisk = false;
        }
        onDisk = true;
        fsyncSync(fd);
        onDisk = false;
        return ok({ bytes: total, sha256: hash.digest("hex") });
    } catch (cause) {
        const code = (cause as { code?: unknown } | null)?.code;
        const disk = onDisk || code === "ENOSPC" || code === "EDQUOT";
        return errorFrom(disk ? "IO_ERROR" : "NETWORK_ERROR", disk ? `The app download could not be written to ${dest}` : "The app download did not complete", cause);
    } finally {
        clearTimeout(timer);
        if (fd !== null) {
            try { closeSync(fd); } catch { /* already closed */ }
        }
    }
}

/** Used by main.ts for `--self-check=<file>`: the new app proves it starts. Never throws. */
export function writeSelfCheck(argv: readonly string[], version: string): boolean {
    const arg = argv.find(a => a.startsWith(`${SELF_CHECK_FLAG}=`));
    if (arg === undefined) return false;
    try {
        writeFileSync(arg.slice(SELF_CHECK_FLAG.length + 1), JSON.stringify({ version, pid: process.pid }), "utf8");
    } catch {
        // The helper reads "no self-check" and keeps the old app.
    }
    return true;
}

