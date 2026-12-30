/**
 * The build can fix Vencord's own code when Discord (or an upstream bug)
 * breaks it before upstream does (vencordRewrites.mjs UPSTREAM_PATCH_FIXES).
 * These tests are of the MECHANISM and of the list as a whole, never of one
 * entry's text: entries come and go with the pin (a machine repair drops one
 * upstream has made itself). What an entry does is proven on real Discord code
 * (checkPatches.mjs) and by running it (noticesFix.test.ts, shippedVencord.test.ts).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { applyUpstreamFix, fixUpstreamPatches, UPSTREAM_PATCH_FIXES, upstreamHasFix } from "../scripts/vencordRewrites.mjs";

const FIX = { file: "src/plugins/_api/chat.ts", what: "chat find", from: "find: '\"sticker\")',\n", to: "find: '\"appLauncher\")',\n" };
const SOURCE = `patches: [\n${FIX.from}match: /x/\n`;

describe("one fix on its file", () => {
    it("replaces its anchor and nothing else", () => {
        expect(applyUpstreamFix(FIX, SOURCE)).toBe(`patches: [\n${FIX.to}match: /x/\n`);
    });

    it("a pin that already has the fix is left as it is, and the skip is named", () => {
        const fixed = applyUpstreamFix(FIX, SOURCE);
        const skipped: string[] = [];
        expect(applyUpstreamFix(FIX, fixed, f => skipped.push(f.what))).toBe(fixed);
        expect(skipped).toEqual(["chat find"]);
    });

    it("the build stops, with the cause, when the anchor is gone and the fix is NOT there, or the anchor is there twice", () => {
        const skipped: string[] = [];
        expect(() => applyUpstreamFix(FIX, "find: '\"emoji\")',\n", f => skipped.push(f.what)))
            .toThrow(/Cannot rewrite src\/plugins\/_api\/chat.ts: expected exactly one chat find, found 0/);
        expect(skipped).toEqual([]);
        expect(() => applyUpstreamFix(FIX, SOURCE + SOURCE)).toThrow(/found 2/);
        expect(() => applyUpstreamFix(FIX, SOURCE + FIX.to)).not.toThrow();
    });

    it("upstreamHasFix: only anchor gone AND fixed text present; an empty `to` never proves it", () => {
        const fix = { file: "f", what: "w", from: "OLD", to: "NEW" };
        expect(upstreamHasFix("x NEW y", fix)).toBe(true);
        expect(upstreamHasFix("x OLD NEW", fix)).toBe(false);
        expect(upstreamHasFix("x OLD y", fix)).toBe(false);
        expect(upstreamHasFix("x y", fix)).toBe(false);
        expect(upstreamHasFix("x y", { ...fix, to: "" })).toBe(false);
    });
});

describe("the list", () => {
    it("every entry names a Vencord file and says what it does, and can be proven present (a non-empty `to`)", () => {
        for (const f of UPSTREAM_PATCH_FIXES) {
            expect(f.file).toMatch(/^src\/.+\.tsx?$/);
            expect(f.what).not.toBe("");
            expect(f.from).not.toBe("");
            expect(f.to, f.what).not.toBe("");
        }
    });

    it("leaves every other file as it is", () => {
        const source = "match: /(?<=!1(?:;|}))\\i=null;/g,\n";
        expect(fixUpstreamPatches("src/plugins/_api/noFixForThisFile.ts", source)).toBe(source);
    });

    /** The pinned Vencord's untouched files, when this machine's checkout is at the pin. */
    const tree = join(import.meta.dirname, "..", "build", "vencord");
    const git = (...args: string[]) => spawnSync("git", ["-C", tree, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
    const pin = JSON.parse(readFileSync(join(import.meta.dirname, "..", "vencord.pin.json"), "utf8"));
    const atPin = existsSync(join(tree, ".git")) && git("rev-parse", "HEAD").stdout.trim() === pin.commit;
    it.runIf(atPin)("every entry applies to the pinned Vencord, or the pinned Vencord has it", () => {
        for (const file of new Set(UPSTREAM_PATCH_FIXES.map(f => f.file))) {
            const r = git("show", `HEAD:${file}`);
            expect(r.status, `${file} is in the pinned Vencord`).toBe(0);
            expect(() => fixUpstreamPatches(file, r.stdout), file).not.toThrow();
        }
    });
});
