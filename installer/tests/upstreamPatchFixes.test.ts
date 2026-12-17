/**
 * The build can fix Vencord's own code when Discord (or an upstream bug)
 * breaks it before upstream does (vencordRewrites.mjs UPSTREAM_PATCH_FIXES).
 * Vencord 1.15.16 fixed the 2026-11-03 breaks (NoticesAPI, Settings) itself.
 * On Vencord main a846785: Notices' dismissNotice and popNotice
 * (noticesFix.test.ts proves why and that it works), and ChatInputButtonAPI's
 * find (Discord 689480 broke it; upstream f63ad3e).
 */

import { describe, expect, it } from "vitest";

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import {
    applyUpstreamFix, BADGES_OFF_PATH_ANCHOR, BADGES_OFF_PATH_REMOVED, CHAT_BUTTONS_FIND_ANCHOR, CHAT_BUTTONS_FIND_FIXED,
    fixUpstreamPatches, NOTICES_POP_ANCHOR, NOTICES_POP_FIXED, UPSTREAM_PATCH_FIXES, upstreamHasFix
} from "../scripts/vencordRewrites.mjs";

/**
 * Each test below applies only the entry it is about (applyUpstreamFix), so a
 * new entry (a machine fix for another Vencord patch, in the same file or
 * not) never fails a test written for an older one.
 */
const fixNamed = (what: RegExp) => {
    const hits = UPSTREAM_PATCH_FIXES.filter(f => what.test(f.what));
    expect(hits).toHaveLength(1);
    return hits[0]!;
};

describe("fixUpstreamPatches", () => {
    it("has the fixes for Notices.tsx, chatButtons.ts and badges/index.tsx on Vencord main a846785 (more may be added)", () => {
        expect(UPSTREAM_PATCH_FIXES).toEqual(expect.arrayContaining([
            { file: "src/api/Notices.tsx", what: "Notices dismissNotice and popNotice", from: NOTICES_POP_ANCHOR, to: NOTICES_POP_FIXED },
            { file: "src/plugins/_api/chatButtons.ts", what: "ChatInputButtonAPI find (upstream f63ad3e)", from: CHAT_BUTTONS_FIND_ANCHOR, to: CHAT_BUTTONS_FIND_FIXED },
            { file: "src/plugins/_api/badges/index.tsx", what: "BadgeAPI's badge-discovery OFF replacement (removed upstream; gone from Discord 692354)", from: BADGES_OFF_PATH_ANCHOR, to: BADGES_OFF_PATH_REMOVED }
        ]));
    });
    const CHAT = () => fixNamed(/^ChatInputButtonAPI find \(upstream f63ad3e\)$/);
    const OFF = () => fixNamed(/badge-discovery OFF replacement/);

    const badges = join(__dirname, "..", "build", "vencord", "src", "plugins", "_api", "badges", "index.tsx");
    it.runIf(existsSync(badges))("badges: drops only the discovery-OFF replacement (Discord 692354), keeps the ON path", () => {
        const src = readFileSync(badges, "utf8");
        if (!src.includes("discovery OFF")) return; // a checkout already rewritten by a build
        const out = applyUpstreamFix(OFF(), src);
        expect(out).not.toContain("forceOpen:");
        expect(out).toContain("fallbackIconSrc:");
        expect(out).toContain("href:(\\i)\\.link");
        expect(src.length - out.length).toBe(BADGES_OFF_PATH_ANCHOR.length - BADGES_OFF_PATH_REMOVED.length);
        expect(applyUpstreamFix(OFF(), out)).toBe(out); // already done: a no-op
    });

    /** Upstream's file at a846785, the lines the fix touches (src/plugins/_api/chatButtons.ts). */
    const CHAT_BUTTONS = [
        "    patches: [",
        "        {",
        "            find: '\"sticker\")',",
        "            replacement: {",
        "                match: /0===(\\i)\\.length(?=.{0,25}?\\(0,\\i\\.jsxs?\\)\\(.{0,75}?children:\\1)/,",
        ""
    ].join("\n");

    it("chat bar buttons: finds '\"appLauncher\")' (upstream f63ad3e), the match left as it is", () => {
        const out = applyUpstreamFix(CHAT(), CHAT_BUTTONS);
        expect(out).toContain(CHAT_BUTTONS_FIND_FIXED);
        expect(out).not.toContain('"sticker")');
        expect(out.split("\n")[4]).toBe(CHAT_BUTTONS.split("\n")[4]);
    });

    it("chat bar buttons: a pin that already has the fix (Vencord 1.15.22, upstream f63ad3e) is left as it is, and the skip is named", () => {
        const fixed = applyUpstreamFix(CHAT(), CHAT_BUTTONS);
        const skipped: string[] = [];
        expect(applyUpstreamFix(CHAT(), fixed, f => skipped.push(f.what))).toBe(fixed);
        expect(skipped).toEqual(["ChatInputButtonAPI find (upstream f63ad3e)"]);
    });

    it("chat bar buttons: the build still stops, with the cause, when the anchor is gone and the fix is NOT there", () => {
        const moved = CHAT_BUTTONS.replace(CHAT_BUTTONS_FIND_ANCHOR, "            find: '\"emoji\")',\n");
        const skipped: string[] = [];
        expect(() => applyUpstreamFix(CHAT(), moved, f => skipped.push(f.what)))
            .toThrow(/Cannot rewrite src\/plugins\/_api\/chatButtons.ts: expected exactly one ChatInputButtonAPI find \(upstream f63ad3e\), found 0/);
        expect(skipped).toEqual([]);
        // Two anchors (ambiguous) still stop it too, fix text present or not.
        expect(() => applyUpstreamFix(CHAT(), CHAT_BUTTONS + CHAT_BUTTONS)).toThrow(/found 2/);
        expect(() => applyUpstreamFix(CHAT(), CHAT_BUTTONS + CHAT_BUTTONS_FIND_FIXED)).not.toThrow();
    });

    it("upstreamHasFix: only anchor gone AND fixed text present; an empty `to` never proves it", () => {
        const fix = { file: "f", what: "w", from: "OLD", to: "NEW" };
        expect(upstreamHasFix("x NEW y", fix)).toBe(true);
        expect(upstreamHasFix("x OLD NEW", fix)).toBe(false);
        expect(upstreamHasFix("x OLD y", fix)).toBe(false);
        expect(upstreamHasFix("x y", fix)).toBe(false);
        expect(upstreamHasFix("x y", { ...fix, to: "" })).toBe(false);
        expect(UPSTREAM_PATCH_FIXES.every(f => f.to !== "")).toBe(true);
    });

    /** Upstream's badges/index.tsx at a846785 around the discovery-OFF replacement, and the same place in Vencord 1.15.22 (d2ca11f), which removed it. */
    const BADGES_A846785 = [
        "                {",
        "                    match: /alt:\" \",\"aria-hidden\":!0,src:.{0,50}(\\i).iconSrc/,",
        "                    replace: \"...$1.props,$&\"",
        BADGES_OFF_PATH_ANCHOR + "                    replace: \"children:$1.component?$self.renderBadgeComponent({...$1}):\"",
        "                },",
        ""
    ].join("\n");
    const BADGES_1_15_22 = BADGES_A846785.replace(BADGES_OFF_PATH_ANCHOR, BADGES_OFF_PATH_REMOVED);

    it("badges: removes the OFF replacement on a846785 and keeps the ON path; on 1.15.22 (already removed) a named no-op", () => {
        const out = applyUpstreamFix(OFF(), BADGES_A846785);
        expect(out).toBe(BADGES_1_15_22);
        expect(out).not.toContain("forceOpen:");
        expect(out).toContain("fallbackIconSrc:");
        const skipped: string[] = [];
        expect(applyUpstreamFix(OFF(), BADGES_1_15_22, f => skipped.push(f.what))).toBe(BADGES_1_15_22);
        expect(skipped).toHaveLength(1);
        // The OFF block changed upstream (not removed): neither text there, the build stops.
        const changed = BADGES_A846785.replace("forceOpen:.{0,40}?", "forceOpen:.{0,60}?");
        expect(() => applyUpstreamFix(OFF(), changed)).toThrow(/badge-discovery OFF replacement.*found 0/);
    });

    const pinned = join(__dirname, "..", "build", "vencord", "src", "plugins", "_api", "chatButtons.ts");
    it.runIf(existsSync(pinned))("chat bar buttons: the anchor is in the pinned checkout exactly once", () => {
        const src = readFileSync(pinned, "utf8");
        if (src.includes("appLauncher")) return; // a checkout already rewritten by a build
        expect(() => applyUpstreamFix(CHAT(), src)).not.toThrow();
    });

    it("leaves every other file as it is", () => {
        const source = "match: /(?<=!1(?:;|}))\\i=null;/g,\n";
        expect(fixUpstreamPatches("src/plugins/_api/noFixForThisFile.ts", source)).toBe(source);
        expect(fixUpstreamPatches("src/plugins/_core/noFixForThisFile.tsx", source)).toBe(source);
    });
});
