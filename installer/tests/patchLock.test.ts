/** One Subline writer at a time per Discord Resources folder (0.2.15). */
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PATCH_LOCK_NAME, withPatchLock } from "../src/patcher/patchLock.js";
import { ok } from "../src/patcher/result.js";

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
    const d = mkdtempSync(join(tmpdir(), "subline-lock-"));
    dirs.push(d);
    return d;
};

describe("withPatchLock", () => {
    it("runs the work under the lock and removes it after, also when the work throws", () => {
        const dir = temp();
        const r = withPatchLock(dir, () => {
            expect(existsSync(join(dir, PATCH_LOCK_NAME))).toBe(true);
            return ok(1);
        });
        expect(r).toEqual(ok(1));
        expect(existsSync(join(dir, PATCH_LOCK_NAME))).toBe(false);
        expect(() => withPatchLock(dir, () => {
            throw new Error("boom");
        })).toThrow("boom");
        expect(existsSync(join(dir, PATCH_LOCK_NAME))).toBe(false);
    });

    it("a fresh lock (the mod is writing) refuses with FILE_IN_USE and leaves it; a stale one is taken over", () => {
        const dir = temp();
        writeFileSync(join(dir, PATCH_LOCK_NAME), "");
        let ran = false;
        const busy = withPatchLock(dir, () => {
            ran = true;
            return ok(true);
        });
        expect(ran).toBe(false);
        expect(!busy.ok && busy.error.code).toBe("FILE_IN_USE");
        expect(existsSync(join(dir, PATCH_LOCK_NAME))).toBe(true);
        const old = new Date(Date.now() - 5 * 60_000);
        utimesSync(join(dir, PATCH_LOCK_NAME), old, old);
        expect(withPatchLock(dir, () => ok(true)).ok).toBe(true);
        expect(existsSync(join(dir, PATCH_LOCK_NAME))).toBe(false);
    });

    it("a folder it cannot write names the errno", () => {
        const r = withPatchLock(join(temp(), "missing"), () => ok(true));
        expect(r.ok).toBe(false);
        expect(!r.ok && `${r.error.code} ${r.error.message} ${r.error.cause ?? ""}`).toMatch(/ENOENT/);
    });
});
