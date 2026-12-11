/**
 * IS THE HELPER STILL REGISTERED? (helper.ts stillRegistered, asked before
 * every write.)
 *
 * Uninstall removes the helper's registration first (the LaunchAgent plist,
 * the scheduled task), then puts Discord back. A run that is going at that
 * moment must stop writing, or it patches Discord again after the uninstall
 * (audit 2026-10-06 #46). So "not registered" stops the run's writes.
 *
 * The danger is the other way round: a FALSE "not registered" silently turns
 * the guard off for every run in which the check misreads. So only a
 * definite answer counts as absent:
 *   macOS    lstat of the plist says ENOENT (or ENOTDIR). Any other error
 *            (EACCES, EPERM, EIO) is "cannot tell".
 *   Windows  `schtasks /Query /TN <name>` failing is NOT enough (it fails on
 *            a timeout, access denied, a busy Task Scheduler, a missing
 *            schtasks.exe, all in the user's language). Absent only when
 *            the full task list (`schtasks /Query /FO CSV /NH`) was read,
 *            holds tasks, and does not hold ours.
 * And absent must be seen twice, a moment apart, so a registration being
 * replaced at that instant is not read as gone. "Cannot tell" always means
 * "keep guarding".
 *
 * What it does NOT look at: where the registration points (the guard copy
 * swap and the app's own update re-point it, written by temp file and
 * rename, so it is never missing), or whether this process was started by it.
 */

import { lstatSync } from "node:fs";

import type { Exec } from "../patcher/exec.js";

export type Registration = "present" | "absent" | "unknown";

/** The gap between the two "absent" looks. */
export const REGISTRATION_CONFIRM_MS = 1_500;

/** True unless the registration was definitely absent twice. Never throws. */
export async function stillRegisteredWith(
    probe: () => Promise<Registration> | Registration,
    sleep: (ms: number) => Promise<void>,
    confirmMs: number = REGISTRATION_CONFIRM_MS
): Promise<boolean> {
    const look = async (): Promise<Registration> => {
        try {
            return await probe();
        } catch {
            return "unknown";
        }
    };
    if ((await look()) !== "absent") return true;
    try {
        await sleep(confirmMs);
    } catch {
        // A failed wait still looks again.
    }
    return (await look()) !== "absent";
}

/** macOS: the LaunchAgent plist. */
export function plistRegistration(plistPath: string, lstat: (path: string) => unknown = lstatSync): Registration {
    try {
        lstat(plistPath);
        return "present";
    } catch (cause) {
        const code = (cause as { code?: unknown } | null)?.code;
        return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
    }
}

/** Windows: the scheduled task, by its full name (e.g. \Subline\Helper). */
export async function taskRegistration(exec: Exec, name: string): Promise<Registration> {
    try {
        await exec("schtasks", ["/Query", "/TN", name]);
        return "present";
    } catch {
        // Not an answer yet: read the whole list.
    }
    let listing: string;
    try {
        listing = (await exec("schtasks", ["/Query", "/FO", "CSV", "/NH"])).stdout;
    } catch {
        return "unknown";
    }
    const names = listing.split(/\r?\n/).map(line => /^"([^"]*)"/.exec(line.trim())?.[1] ?? null).filter((n): n is string => n !== null && n.startsWith("\\"));
    if (names.length === 0) return "unknown";
    if (names.some(n => n.toLowerCase() === name.toLowerCase())) return "present";
    // Another task in our folder (renamed by hand, or by a tool): not Uninstall's
    // doing, which removes ours by name. Cannot tell: keep guarding.
    const folder = name.slice(0, name.lastIndexOf("\\") + 1).toLowerCase();
    if (folder.length > 1 && names.some(n => n.toLowerCase().startsWith(folder))) return "unknown";
    return "absent";
}
