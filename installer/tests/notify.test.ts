/**
 * Telling the user something, and saying in the log whether it worked.
 *
 * This path had no test at all, and on Windows it had no implementation: the
 * port was `platform === "darwin" ? notifyMac(...) : Promise.resolve()`, so
 * every alert the helper raised on Windows was discarded by an expression that
 * looked like a deliberate platform check. Nothing distinguished it, in a log or
 * anywhere else, from a notification that was delivered.
 *
 * So the assertions here are as much about the LOGGING as the notifying. A
 * background process nobody is watching is exactly where a silent failure costs
 * the most, because the only evidence anyone will ever have is the log file.
 */

import { describe, expect, it } from "vitest";

import type { Alert } from "../src/helper/alerts.js";
import { askRestartMac, askRestartWindows, notify, notifyWindows } from "../src/helper/ports.js";

const ALERT: Alert = {
    code: "repatch-failed",
    message: "Subline could not repair Discord after an update.",
    detail: { attempts: 3 },
    at: 1_700_000_000_000
};

function recorder() {
    const lines: Array<{ level: string; event: string; fields: Record<string, unknown> }> = [];
    return {
        lines,
        log: {
            info: (event: string, fields: Record<string, unknown> = {}) => { lines.push({ level: "info", event, fields }); },
            warn: (event: string, fields: Record<string, unknown> = {}) => { lines.push({ level: "warn", event, fields }); },
            error: (event: string, fields: Record<string, unknown> = {}) => { lines.push({ level: "error", event, fields }); }
        }
    };
}

describe("notify", () => {
    it("uses osascript on macOS and records that it went out", async () => {
        const seen: string[][] = [];
        const { lines, log } = recorder();
        await notify(ALERT, "darwin", async (file, args) => { seen.push([file, ...args]); return { stdout: "" }; }, log);

        expect(seen[0]?.[0]).toBe("/usr/bin/osascript");
        expect(lines.map(line => line.event)).toContain("notify.sent");
    });

    it("actually notifies on Windows instead of resolving to nothing", async () => {
        const seen: string[][] = [];
        const { lines, log } = recorder();
        await notify(ALERT, "win32", async (file, args) => { seen.push([file, ...args]); return { stdout: "" }; }, log);

        // The regression this replaces: no call at all, and a clean log.
        expect(seen).toHaveLength(1);
        expect(seen[0]?.[0]).toBe("powershell");
        expect(lines.map(line => line.event)).toContain("notify.sent");
    });

    it("logs a failure rather than swallowing it, and does not throw", async () => {
        const { lines, log } = recorder();
        // The helper's job is repairing Discord. An undelivered message must not
        // undo a completed repair — but it must not vanish either.
        await expect(notify(ALERT, "win32", async () => { throw new Error("powershell is missing"); }, log))
            .resolves.toBeUndefined();

        const failure = lines.find(line => line.event === "notify.failed");
        expect(failure).toBeDefined();
        expect(failure?.level).toBe("warn");
        // The cause, not just the fact — the whole lesson of the Windows install.
        expect(String(failure?.fields.cause)).toContain("powershell is missing");
    });

    it("says so when the platform has no notifier, instead of reporting success", async () => {
        const seen: string[][] = [];
        const { lines, log } = recorder();
        await notify(ALERT, "linux", async (file, args) => { seen.push([file, ...args]); return { stdout: "" }; }, log);

        expect(seen).toEqual([]);
        expect(lines.map(line => line.event)).toContain("notify.unsupported");
        expect(lines.map(line => line.event)).not.toContain("notify.sent");
    });
});

describe("the Windows notification itself", () => {
    it("runs PowerShell with no profile and no prompt", async () => {
        const seen: string[][] = [];
        await notifyWindows(ALERT, async (file, args) => { seen.push([file, ...args]); return { stdout: "" }; });
        const args = seen[0] ?? [];
        // A background task inherits no console. A PowerShell that decides to
        // prompt — or runs a profile script that does — hangs until the task's
        // time limit instead of notifying anybody.
        expect(args).toContain("-NoProfile");
        expect(args).toContain("-NonInteractive");
    });

    it("carries the message text", async () => {
        const seen: string[][] = [];
        await notifyWindows(ALERT, async (file, args) => { seen.push([file, ...args]); return { stdout: "" }; });
        expect(seen[0]?.join(" ")).toContain("Subline could not repair Discord after an update.");
    });

    it("cannot be made to run something else by the text of an alert", async () => {
        const seen: string[][] = [];
        const nasty: Alert = { ...ALERT, message: "hi'; Start-Process calc.exe; $x='" };
        await notifyWindows(nasty, async (file, args) => { seen.push([file, ...args]); return { stdout: "" }; });

        const command = seen[0]?.join(" ") ?? "";
        // Quotes are REPLACED, not escaped: our messages are fixed strings with
        // scalars interpolated, so nothing is lost, and there is no escaping
        // scheme to get subtly wrong inside a string nested two levels deep.
        expect(command).not.toContain("';");
        expect(command).not.toContain("$x=");
    });
});

/* ------------------------------------------------------------------------ *
 * The restart window (0.2.9)
 * ------------------------------------------------------------------------ */

const PROMPT = {
    message: "Discord updated, and Subline is back. Restart Discord to turn it on.",
    later: "Later",
    restart: "Restart Discord",
    timeoutMs: 240_000
};

describe("the restart window on macOS", () => {
    const answer = (stdout: string) => async (_file: string, _args: string[]) => ({ stdout });

    it("is a dialog with both buttons, Restart Discord the default, that gives up on its own", async () => {
        const seen: string[][] = [];
        await askRestartMac(PROMPT, async (file, args) => { seen.push([file, ...args]); return { stdout: "button returned:Later, gave up:false" }; });
        expect(seen[0]?.[0]).toBe("/usr/bin/osascript");
        const script = seen[0]?.slice(1).join("\n") ?? "";
        expect(script).toContain(`display dialog "${PROMPT.message}"`);
        expect(script).toContain(`buttons {"Later", "Restart Discord"}`);
        expect(script).toContain(`default button "Restart Discord"`);
        // Never blocks the helper for ever.
        expect(script).toContain("giving up after 240");
        // Not filed under Script Editor: the window carries Subline's name.
        expect(script).toContain(`with title "Subline"`);
    });

    it("reads each answer", async () => {
        expect(await askRestartMac(PROMPT, answer("button returned:Restart Discord, gave up:false\n"))).toBe("restart");
        expect(await askRestartMac(PROMPT, answer("button returned:Later, gave up:false\n"))).toBe("later");
        expect(await askRestartMac(PROMPT, answer("button returned:, gave up:true\n"))).toBe("timeout");
    });

    it("an answer it does not understand restarts nothing", async () => {
        expect(await askRestartMac(PROMPT, answer("something else"))).toBe("later");
    });

    it("a dialog that cannot be shown is 'failed', so the banner can take over", async () => {
        expect(await askRestartMac(PROMPT, async () => { throw new Error("execution error"); })).toBe("failed");
    });

    it("uses Subline's icon when it exists, and shows the dialog without it when that fails", async () => {
        const seen: string[][] = [];
        const choice = await askRestartMac(PROMPT, async (_file, args) => {
            seen.push(args);
            if (seen.length === 1) throw new Error("icon file not found");
            return { stdout: "button returned:Later, gave up:false" };
        }, "/Applications/Subline.app/Contents/Resources/icon.icns");
        expect(seen[0]?.join("\n")).toContain(`with icon (POSIX file "/Applications/Subline.app/Contents/Resources/icon.icns")`);
        expect(seen[1]?.join("\n")).not.toContain("with icon (POSIX file");
        expect(choice).toBe("later");
    });

    it("escapes quotes and backslashes in the text and the icon path", async () => {
        const seen: string[][] = [];
        await askRestartMac({ ...PROMPT, message: 'say "hi" \\ bye' }, async (_file, args) => {
            seen.push(args);
            return { stdout: "button returned:Later, gave up:false" };
        }, '/Users/a"b/icon.icns');
        const script = seen[0]?.join("\n") ?? "";
        expect(script).toContain('display dialog "say \\"hi\\" \\\\ bye"');
        expect(script).toContain('POSIX file "/Users/a\\"b/icon.icns"');
    });
});

describe("the restart window on Windows", () => {
    const answer = (stdout: string) => async (_file: string, _args: string[]) => ({ stdout });

    it("is a centred, topmost form with both buttons and a timer, run with no profile and no prompt", async () => {
        const seen: string[][] = [];
        await askRestartWindows(PROMPT, async (file, args) => { seen.push([file, ...args]); return { stdout: "later\r\n" }; });
        const args = seen[0] ?? [];
        expect(args[0]).toBe("powershell");
        expect(args).toContain("-NoProfile");
        expect(args).toContain("-NonInteractive");
        const command = args.join(" ");
        expect(command).toContain("CenterScreen");
        expect(command).toContain("TopMost = $true");
        expect(command).toContain("'Restart Discord'");
        expect(command).toContain("'Later'");
        expect(command).toContain(PROMPT.message);
        expect(command).toContain("AcceptButton = $r");
        expect(command).toContain("Interval = 240000");
        // The timer starts before the dialog, so a dialog that never shows
        // still closes on time; a throwaway form takes the hidden first show.
        expect(command.indexOf("$t.Start()")).toBeGreaterThan(-1);
        expect(command.indexOf("$t.Start()")).toBeLessThan(command.indexOf("$f.ShowDialog()"));
        expect(command.indexOf("$p.Show()")).toBeLessThan(command.indexOf("$f.ShowDialog()"));
    });

    it("reads each answer", async () => {
        expect(await askRestartWindows(PROMPT, answer("restart\r\n"))).toBe("restart");
        expect(await askRestartWindows(PROMPT, answer("later\r\n"))).toBe("later");
        expect(await askRestartWindows(PROMPT, answer("timeout\r\n"))).toBe("timeout");
        expect(await askRestartWindows(PROMPT, answer(""))).toBe("later");
        expect(await askRestartWindows(PROMPT, async () => { throw new Error("powershell is missing"); })).toBe("failed");
    });

    it("cannot be made to run something else by the text", async () => {
        const seen: string[][] = [];
        await askRestartWindows({ ...PROMPT, message: "hi'; Start-Process calc.exe; $x='" }, async (_file, args) => {
            seen.push(args);
            return { stdout: "later" };
        });
        const command = seen[0]?.join(" ") ?? "";
        // The whole text stays inside its one quoted string.
        expect(command).toContain("$l.Text = 'hi ; Start-Process calc.exe; x=';");
        expect(command).not.toContain("$x=");
    });
});
