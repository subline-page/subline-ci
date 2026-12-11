import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
    clearUnfinishedInstall, readUnfinishedInstall, UNFINISHED_INSTALL_FILENAME, UNFINISHED_INSTALL_MAX_AGE_MS,
    writeUnfinishedInstall
} from "../src/app/unfinishedInstall.js";

describe("unfinished-install.json", () => {
    const dirs: string[] = [];
    const dir = () => { const d = mkdtempSync(join(tmpdir(), "subline-unfinished-")); dirs.push(d); return d; };
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

    it("round-trips the Discord's stable id", () => {
        const d = dir();
        expect(writeUnfinishedInstall(d, "/Applications/Discord.app", 1_000).ok).toBe(true);
        expect(readUnfinishedInstall(d, 2_000)).toEqual({ stableId: "/Applications/Discord.app", at: 1_000 });
        expect(readFileSync(join(d, UNFINISHED_INSTALL_FILENAME), "utf8")).not.toContain(".tmp");
    });

    it("is gone after clear, and clear of nothing never throws", () => {
        const d = dir();
        writeUnfinishedInstall(d, "x", 1_000);
        clearUnfinishedInstall(d);
        expect(readUnfinishedInstall(d, 2_000)).toBeNull();
        expect(() => clearUnfinishedInstall(d)).not.toThrow();
        expect(() => clearUnfinishedInstall(null)).not.toThrow();
    });

    it("expires after a day, and a time in the future is not trusted", () => {
        const d = dir();
        writeUnfinishedInstall(d, "x", 10_000);
        expect(readUnfinishedInstall(d, 10_000 + UNFINISHED_INSTALL_MAX_AGE_MS)).not.toBeNull();
        expect(readUnfinishedInstall(d, 10_001 + UNFINISHED_INSTALL_MAX_AGE_MS)).toBeNull();
        expect(readUnfinishedInstall(d, 9_999)).toBeNull();
    });

    it("a damaged or wrong-shaped file reads as none, never a throw", () => {
        const d = dir();
        const path = join(d, UNFINISHED_INSTALL_FILENAME);
        for (const body of ["{", "null", "[]", `{"stableId":""}`, `{"stableId":3,"at":1}`, `{"stableId":"x","at":"1"}`]) {
            writeFileSync(path, body);
            expect(readUnfinishedInstall(d, 2_000)).toBeNull();
        }
        expect(readUnfinishedInstall(null, 2_000)).toBeNull();
        expect(readUnfinishedInstall(join(d, "missing"), 2_000)).toBeNull();
    });

    it("with no product folder, a write is a harmless no-op", () => {
        expect(writeUnfinishedInstall(null, "x", 1).ok).toBe(true);
    });
});
