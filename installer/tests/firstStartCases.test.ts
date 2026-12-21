/**
 * The cases of the Discord-update first-start check and the rule that judges
 * each (scripts/firstStartCases.mjs). The field miss of 2026-12-21: Discord
 * 1.0.9275 was installed in the background while Discord ran, and users ran it
 * for hours without Subline, while the cold-start check of 9270 -> 9275 passed.
 */
import { describe, expect, it } from "vitest";

import { pickMainWindow } from "../../scripts/discordCdp.mjs";
import { CASES, caseResult, guardResult, splitWinArgs } from "../../scripts/firstStartCases.mjs";

const ok = { updated: true, main: true, renderer: true, up: true };

describe("caseResult", () => {
    it("every path a Discord update reaches a user by is a case", () => {
        expect(CASES).toEqual(["cold", "running", "tray", "killed"]);
    });

    it("PASS only when the update happened, Subline ran in the first new main AND its window, and Discord stays up", () => {
        expect(caseResult(ok)).toBe("PASS");
        expect(caseResult({ ...ok, renderer: false })).toBe("FAIL");
        expect(caseResult({ ...ok, main: false, renderer: false })).toBe("FAIL");
        expect(caseResult({ ...ok, up: false })).toBe("FAIL");
    });

    it("no update ran: NO-UPDATE, never a pass and never a fail", () => {
        expect(caseResult({ ...ok, updated: false })).toBe("NO-UPDATE");
    });

    it("a launch record that names another host than the first new main is not Subline in that start", () => {
        expect(caseResult({ ...ok, recordHost: "1.0.9270", firstVersion: "1.0.9275" })).toBe("FAIL");
        expect(caseResult({ ...ok, recordHost: "1.0.9275", firstVersion: "1.0.9275" })).toBe("PASS");
        expect(caseResult({ ...ok, recordHost: null, firstVersion: "1.0.9275" })).toBe("PASS");
    });

    it("macOS: a broken seal fails; Windows has none", () => {
        expect(caseResult({ ...ok, sealsValid: false })).toBe("FAIL");
        expect(caseResult({ ...ok, sealsValid: true })).toBe("PASS");
        expect(caseResult({ ...ok, sealsValid: null })).toBe("PASS");
    });
});

describe("caseResult: the way out of the old Discord (review of 7b78ff0, items 1 and 2)", () => {
    const quit = (how: string, quitProof: boolean | null) => ({ exit: { how, quitProof } });

    it("Discord that did not quit when asked (forced) FAILS: a user sees it hang, and Subline's quit work runs there", () => {
        expect(caseResult({ ...ok, ...quit("forced", null) })).toBe("FAIL");
        // Even with no update and no proof: never a pass, never only "could not tell".
        expect(caseResult({ ...ok, updated: false, ...quit("forced", false) })).toBe("FAIL");
    });

    it("a quit proven by the old Discord's own will-quit record passes; a quit without it is not the path (PATH-NOT-RUN)", () => {
        for (const how of ["restart-to-update", "browser-close", "window-close", "app-quit"]) {
            expect(caseResult({ ...ok, ...quit(how, true) }), how).toBe("PASS");
            expect(caseResult({ ...ok, ...quit(how, false) }), how).toBe("PATH-NOT-RUN");
            // macOS: no will-quit record exists; the quit itself (not forced) is what was seen.
            expect(caseResult({ ...ok, ...quit(how, null) }), how).toBe("PASS");
        }
    });

    it("a kill must not run will-quit: a kill with a quit record is not the killed path", () => {
        expect(caseResult({ ...ok, ...quit("killed", false) })).toBe("PASS");
        expect(caseResult({ ...ok, ...quit("killed", true) })).toBe("PATH-NOT-RUN");
    });

    it("the new Discord is not the host the run was started for: OTHER-HOST, never a pass under the old key", () => {
        expect(caseResult({ ...ok, firstVersion: "1.0.9276", expectNew: "1.0.9275" })).toBe("OTHER-HOST");
        expect(caseResult({ ...ok, firstVersion: "1.0.9275", expectNew: "1.0.9275" })).toBe("PASS");
        expect(caseResult({ ...ok, firstVersion: "1.0.9276", expectNew: null })).toBe("PASS");
    });

    it("the old Discord already gone before its way out: PATH-NOT-RUN on every case and system, whatever came next (review round 4, B1)", () => {
        // Windows killed: a kill then would hit a new host nobody examined; macOS has no quit record to tell.
        for (const proof of [true, false, null]) expect(caseResult({ ...ok, ...quit("gone-before", proof) })).toBe("PATH-NOT-RUN");
        expect(caseResult({ ...ok, updated: false, ...quit("gone-before", null) })).toBe("PATH-NOT-RUN");
    });

    it("the check could not even ask Discord to quit: SETUP-FAILED, never a break alarm", () => {
        expect(caseResult({ ...ok, ...quit("ask-failed", null) })).toBe("SETUP-FAILED");
        expect(caseResult({ ...ok, ...quit("ask-failed", false) })).toBe("SETUP-FAILED");
    });

    it("a real failure under a good quit is still a FAIL", () => {
        expect(caseResult({ ...ok, renderer: false, ...quit("restart-to-update", true) })).toBe("FAIL");
    });
});

describe("guardResult: only the real start after the helper decides (review of 7b78ff0, item 3)", () => {
    it("PASS only when both real starts had Subline", () => {
        expect(guardResult({ valid: true, ok: true }, { valid: true, ok: true })).toBe("PASS");
        expect(guardResult({ valid: true, ok: false }, { valid: true, ok: true })).toBe("FAIL");
        expect(guardResult({ valid: true, ok: true }, { valid: true, ok: false })).toBe("FAIL");
    });

    it("a setup that did not happen (the wipe left Subline, no fresh Discord, a crash) is SETUP-FAILED, never a pass", () => {
        expect(guardResult({ valid: false, ok: false }, { valid: true, ok: true })).toBe("SETUP-FAILED");
        expect(guardResult({ ok: false } as { ok: boolean }, { valid: true, ok: true })).toBe("SETUP-FAILED");
        expect(guardResult(null, null)).toBe("SETUP-FAILED");
        // A real failure in the other half outranks it.
        expect(guardResult({ valid: false, ok: false }, { valid: true, ok: false })).toBe("FAIL");
    });
});

describe("splitWinArgs (a shortcut's Arguments)", () => {
    it("every input class: Update.exe's, quoted, empty, extra spaces, an empty quoted argument", () => {
        expect(splitWinArgs("--processStart Discord.exe")).toEqual(["--processStart", "Discord.exe"]);
        expect(splitWinArgs('--processStart "Discord Canary.exe" --a')).toEqual(["--processStart", "Discord Canary.exe", "--a"]);
        expect(splitWinArgs("")).toEqual([]);
        expect(splitWinArgs(null)).toEqual([]);
        expect(splitWinArgs("  a   b  ")).toEqual(["a", "b"]);
        expect(splitWinArgs('a "" b')).toEqual(["a", "", "b"]);
    });
});

describe("pickMainWindow (the window the background cases talk to)", () => {
    const page = (url: string) => ({ type: "page", url, webSocketDebuggerUrl: "ws://127.0.0.1:9339/devtools/page/1" });
    it("Discord's main window on every channel's host; never the splash, a worker or another site", () => {
        expect(pickMainWindow([page("https://discordapp.com/login")])?.url).toBe("https://discordapp.com/login");
        expect(pickMainWindow([page("https://canary.discord.com/channels/@me")])?.url).toBe("https://canary.discord.com/channels/@me");
        expect(pickMainWindow([page("https://ptb.discord.com/app")])).not.toBeNull();
        expect(pickMainWindow([page("file:///C:/x/splash/index.html"), { type: "worker", url: "https://discord.com/w" }])).toBeNull();
        expect(pickMainWindow([page("https://evildiscord.com/")])).toBeNull();
        expect(pickMainWindow([page("not a url")])).toBeNull();
        expect(pickMainWindow(null)).toBeNull();
    });
});
