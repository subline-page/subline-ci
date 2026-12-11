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

import { BADGES_OFF_PATH_ANCHOR, CHAT_BUTTONS_FIND_FIXED, fixUpstreamPatches, UPSTREAM_PATCH_FIXES } from "../scripts/vencordRewrites.mjs";

describe("fixUpstreamPatches", () => {
    it("fixes Notices.tsx, chatButtons.ts and badges/index.tsx on Vencord main a846785", () => {
        expect(UPSTREAM_PATCH_FIXES.map(f => f.file)).toEqual(["src/api/Notices.tsx", "src/plugins/_api/chatButtons.ts", "src/plugins/_api/badges/index.tsx"]);
    });

    const badges = join(__dirname, "..", "build", "vencord", "src", "plugins", "_api", "badges", "index.tsx");
    it.runIf(existsSync(badges))("badges: drops only the discovery-OFF replacement (Discord 692354), keeps the ON path", () => {
        const src = readFileSync(badges, "utf8");
        if (!src.includes("discovery OFF")) return; // a checkout already rewritten by a build
        const out = fixUpstreamPatches("src/plugins/_api/badges/index.tsx", src);
        expect(out).not.toContain("forceOpen:");
        expect(out).toContain("fallbackIconSrc:");
        expect(out).toContain("href:(\\i)\\.link");
        expect(src.length - out.length).toBe(BADGES_OFF_PATH_ANCHOR.length);
        expect(() => fixUpstreamPatches("src/plugins/_api/badges/index.tsx", out)).toThrow();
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
        const out = fixUpstreamPatches("src/plugins/_api/chatButtons.ts", CHAT_BUTTONS);
        expect(out).toContain(CHAT_BUTTONS_FIND_FIXED);
        expect(out).not.toContain('"sticker")');
        expect(out.split("\n")[4]).toBe(CHAT_BUTTONS.split("\n")[4]);
    });

    it("chat bar buttons: the build stops when upstream has moved the line (a pin with the fix already)", () => {
        const fixed = fixUpstreamPatches("src/plugins/_api/chatButtons.ts", CHAT_BUTTONS);
        expect(() => fixUpstreamPatches("src/plugins/_api/chatButtons.ts", fixed)).toThrow(/expected exactly one ChatInputButtonAPI find/);
    });

    const pinned = join(__dirname, "..", "build", "vencord", "src", "plugins", "_api", "chatButtons.ts");
    it.runIf(existsSync(pinned))("chat bar buttons: the anchor is in the pinned checkout exactly once", () => {
        const src = readFileSync(pinned, "utf8");
        if (src.includes("appLauncher")) return; // a checkout already rewritten by a build
        expect(() => fixUpstreamPatches("src/plugins/_api/chatButtons.ts", src)).not.toThrow();
    });

    it("leaves every other file as it is", () => {
        const source = "match: /(?<=!1(?:;|}))\\i=null;/g,\n";
        expect(fixUpstreamPatches("src/plugins/_api/notices.ts", source)).toBe(source);
        expect(fixUpstreamPatches("src/plugins/_core/settings.tsx", source)).toBe(source);
    });
});
