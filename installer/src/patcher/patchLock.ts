/**
 * One Subline writer at a time for one Discord Resources folder (0.2.15).
 *
 * Two writers can now reach the same new Discord on macOS: the mod inside the
 * running Discord (vencordRewrites.mjs MAC_HOST_FUNCTION, at Discord's
 * "host-updated", before-quit and 30 s after start) and the helper (a waiting
 * copy, helper.ts patchWaitingCopies). Interleaved, one writer's backup step
 * could copy the other's stub over Discord's original archive. Both take this
 * lock first: `<Resources>/.subline-patching`, created exclusively (O_EXCL),
 * removed when done. A lock older than PATCH_LOCK_STALE_MS is a crash's
 * leftover and is taken over. The mod's copy of this rule is plain JavaScript
 * in vencordRewrites.mjs; the name and the age must stay the same in both.
 */

import { join } from "node:path";

import { closeSync, openSync, statSync, unlinkSync } from "./realFs.js";
import type { Result } from "./result.js";
import { err, errnoOf, fsError } from "./result.js";

export const PATCH_LOCK_NAME = ".subline-patching";
export const PATCH_LOCK_STALE_MS = 120_000;

export function withPatchLock<T>(resourcesPath: string, work: () => Result<T>, now: () => number = Date.now): Result<T> {
    const lock = join(resourcesPath, PATCH_LOCK_NAME);
    let fd: number | null = null;
    try {
        fd = openSync(lock, "wx");
    } catch (cause) {
        if (errnoOf(cause) !== "EEXIST") return fsError<T>(cause, lock, "take the patch lock");
        try {
            if (now() - statSync(lock).mtimeMs <= PATCH_LOCK_STALE_MS) {
                return err<T>("FILE_IN_USE", "Another Subline writer is patching this Discord right now; the next run looks again.", { path: lock });
            }
            unlinkSync(lock);
            fd = openSync(lock, "wx");
        } catch (again) {
            return fsError<T>(again, lock, "take over a stale patch lock");
        }
    }
    try {
        return work();
    } finally {
        try {
            closeSync(fd);
        } catch {
            // Closed already.
        }
        try {
            unlinkSync(lock);
        } catch {
            // Gone already: nothing to release.
        }
    }
}
