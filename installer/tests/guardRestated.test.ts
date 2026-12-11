/**
 * The plugin's helperUpgrade.ts restates installer facts (the plugin cannot
 * import installer code). Each restated fact is compared here with the
 * installer's own, so the two can never drift apart unseen.
 */
import { describe, expect, it } from "vitest";

import { MAC_BUNDLE_ID, MAC_TEAM_ID, psQuote, renderWindowsUpdateScript, SELF_CHECK_FLAG } from "../src/helper/appUpdate.js";
import { GUARD_COPY_DIRNAME, GUARD_COPY_RECORD } from "../src/helper/guardCopy.js";
import { DEFAULT_INTERVAL_SECONDS, HELPER_LABEL, helperLaunchAgentSpec, renderLaunchAgentPlist } from "../src/helper/launchAgent.js";
import { ALLOWED_RELEASE_HOSTS } from "../src/helper/release.js";

// Loaded by path, so the installer's type check does not take in plugin code
// (it is checked under the plugin's own settings).
const PLUGIN = new URL("../../src/userplugins/vcTranslate/helperUpgrade.ts", import.meta.url).href;
const plugin = await import(PLUGIN) as {
    GUARD_COPY_DIRNAME: string; GUARD_COPY_RECORD: string; MAC_TEAM_ID: string; MAC_BUNDLE_ID: string; SELF_CHECK_FLAG: string;
    RELEASE_HOSTS: readonly string[]; HELPER_INTERVAL_SECONDS: number;
    plistFor(program: string, old: string | null): string;
    renderWindowsUpgradeScript(o: Parameters<typeof renderWindowsUpdateScript>[0]): string;
    psQuote(v: string): string;
};

describe("the plugin's restated installer facts (helperUpgrade.ts)", () => {
    it("names, team, bundle id, self-check flag, release hosts, interval", () => {
        expect(plugin.GUARD_COPY_DIRNAME).toBe(GUARD_COPY_DIRNAME);
        expect(plugin.GUARD_COPY_RECORD).toBe(GUARD_COPY_RECORD);
        expect(plugin.MAC_TEAM_ID).toBe(MAC_TEAM_ID);
        expect(plugin.MAC_BUNDLE_ID).toBe(MAC_BUNDLE_ID);
        expect(plugin.SELF_CHECK_FLAG).toBe(SELF_CHECK_FLAG);
        expect([...plugin.RELEASE_HOSTS]).toEqual([...ALLOWED_RELEASE_HOSTS]);
        expect(plugin.HELPER_INTERVAL_SECONDS).toBe(DEFAULT_INTERVAL_SECONDS);
    });

    it("a new LaunchAgent is byte for byte the installer's (no WatchPaths; the helper's first run adds them)", () => {
        for (const app of ["/Applications/Subline.app", "/Users/a & b/Library/Application Support/Subline/guard/Subline.app"]) {
            const spec = helperLaunchAgentSpec(app);
            expect(spec.label).toBe(HELPER_LABEL);
            expect(plugin.plistFor(spec.programArguments[0]!, null)).toBe(renderLaunchAgentPlist(spec));
        }
    });

    it("the Windows update script is the installer's, line for line", () => {
        const o = { helperPid: 0, setupPath: "C:\\Users\\o'neil\\x\\Setup.exe", installDir: "C:\\Users\\o'neil\\AppData\\Local\\Programs\\Subline", resultPath: "C:\\r.json", taskXmlPath: "C:\\t.xml", version: "0.2.15" };
        expect(plugin.renderWindowsUpgradeScript(o)).toBe(renderWindowsUpdateScript(o));
        expect(plugin.psQuote("a'b")).toBe(psQuote("a'b"));
    });
});
