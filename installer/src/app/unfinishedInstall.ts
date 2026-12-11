/**
 * A setup that patched Discord but has not yet seen Subline start in it
 * (first customer, 2026-10-13).
 *
 * She paid, the installer patched Discord, and at "Starting Discord" macOS
 * offered "Quit & Reopen" for the App Management grant. The installer quit
 * there. Reopened, it found Discord patched and said "already set up": it
 * never started Discord and never checked. Discord then updated itself,
 * which removed Subline, and she had paid for nothing she could see.
 *
 * So the setup writes this file once Discord is patched, and deletes it only
 * when Subline has reported from inside Discord. A run that finds it carries
 * on with the setup (restart Discord, check again) instead of "already set
 * up". Kept in Subline's own folder, beside pending-setup.json.
 *
 * Expires after a day: someone who comes back later is not mid-setup, and
 * the background helper looks after a Discord that is already patched.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Result } from "../patcher/result.js";
import { fsError, ok } from "../patcher/result.js";

export const UNFINISHED_INSTALL_FILENAME = "unfinished-install.json";
export const UNFINISHED_INSTALL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface UnfinishedInstall {
    /** The Discord that was patched (DiscordInstall.stableId). */
    stableId: string;
    at: number;
}

function pathFor(productDir: string): string {
    return join(productDir, UNFINISHED_INSTALL_FILENAME);
}

/** The unfinished setup, or null (none, expired, unreadable). Never throws. */
export function readUnfinishedInstall(productDir: string | null, now: number): UnfinishedInstall | null {
    if (productDir === null) return null;
    try {
        const parsed = JSON.parse(readFileSync(pathFor(productDir), "utf8")) as { stableId?: unknown; at?: unknown } | null;
        const stableId = typeof parsed?.stableId === "string" && parsed.stableId !== "" ? parsed.stableId : null;
        const at = typeof parsed?.at === "number" ? parsed.at : NaN;
        if (stableId === null) return null;
        if (!Number.isFinite(at) || at > now || now - at > UNFINISHED_INSTALL_MAX_AGE_MS) return null;
        return { stableId, at };
    } catch {
        return null;
    }
}

/** Remember that this Discord's setup is not finished. Atomic: a crash leaves the old file or the new one. */
export function writeUnfinishedInstall(productDir: string | null, stableId: string, now: number): Result<true> {
    if (productDir === null) return ok(true);
    const path = pathFor(productDir);
    const temp = `${path}.tmp`;
    try {
        mkdirSync(productDir, { recursive: true });
        writeFileSync(temp, `${JSON.stringify({ stableId, at: now })}\n`, "utf8");
        renameSync(temp, path);
        return ok(true);
    } catch (cause) {
        return fsError<true>(cause, path, "remember an unfinished setup");
    }
}

/** The setup is finished. Never throws: a file that cannot be removed expires on its own. */
export function clearUnfinishedInstall(productDir: string | null): void {
    if (productDir === null) return;
    try {
        rmSync(pathFor(productDir), { force: true });
    } catch {
        // Expires after UNFINISHED_INSTALL_MAX_AGE_MS.
    }
}
