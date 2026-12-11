/**
 * "Restart Discord" in the helper's window (0.2.9): quit Discord, then open it
 * again.
 *
 * The invariant these guard is DISCORD MUST ALWAYS START. Whatever the quit
 * did (worked, failed, threw, half-worked), a Discord that is not running at
 * the end is opened. The only case left closed by nobody is none: a Discord
 * still running is left running, and a closed one is always opened.
 *
 * Everything is a seam: the process table, the quit request, the forced close
 * and the open. Nothing here starts or stops a real program.
 */

import { describe, expect, it } from "vitest";

import type { RestartDiscordOptions, RunningProcess } from "../src/app/discordProcess.js";
import { restartDiscord } from "../src/app/discordProcess.js";

const DISCORD: RunningProcess = { pid: 42, command: "/Applications/Discord.app/Contents/MacOS/Discord" };
const DISCORD_WIN: RunningProcess = { pid: 42, command: "Discord.exe" };

interface Machine {
    running: boolean;
    calls: string[];
    clock: number;
}

function options(machine: Machine, overrides: Partial<RestartDiscordOptions> = {}): RestartDiscordOptions {
    const platform = overrides.platform ?? "darwin";
    return {
        branch: "stable",
        platform,
        listProcesses: async () => {
            machine.calls.push("list");
            return machine.running ? [platform === "win32" ? DISCORD_WIN : DISCORD] : [];
        },
        requestQuit: async () => {
            machine.calls.push("quit");
            machine.running = false;
        },
        forceQuit: async () => {
            machine.calls.push("force");
            machine.running = false;
        },
        open: async () => {
            machine.calls.push("open");
            machine.running = true;
        },
        gracePeriodMs: 1_000,
        pollIntervalMs: 100,
        sleep: async ms => { machine.clock += ms; },
        clock: () => machine.clock,
        ...overrides
    };
}

const steps = (machine: Machine): string[] => machine.calls.filter(call => call !== "list");

describe("restartDiscord", () => {
    it("quits Discord, then opens it again", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine));
        expect(steps(machine)).toEqual(["quit", "open"]);
        expect(report).toMatchObject({ outcome: "restarted", opened: true });
        expect(machine.running).toBe(true);
    });

    it("macOS: asks politely and never forces", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        // Discord ignores the quit (a prompt of its own is open, say).
        const report = await restartDiscord(options(machine, {
            requestQuit: async () => { machine.calls.push("quit"); }
        }));
        expect(steps(machine)).toEqual(["quit"]);
        // Still running: nothing to open, and it is not closed either.
        expect(report).toMatchObject({ outcome: "still-running", opened: false });
        expect(machine.running).toBe(true);
    });

    it("Windows: a close that only hides Discord in the tray is followed by a full close, then an open", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine, {
            platform: "win32",
            escalate: true,
            // taskkill without /F: Discord goes to the tray and keeps running.
            requestQuit: async () => { machine.calls.push("quit"); }
        }));
        expect(steps(machine)).toEqual(["quit", "force", "open"]);
        expect(report).toMatchObject({ outcome: "restarted", opened: true });
    });

    it("a quit that throws but closed Discord anyway still opens it", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine, {
            requestQuit: async () => {
                machine.calls.push("quit");
                machine.running = false;
                throw new Error("osascript: connection is invalid");
            }
        }));
        expect(steps(machine)).toEqual(["quit", "open"]);
        expect(report.opened).toBe(true);
        expect(machine.running).toBe(true);
    });

    it("a quit that rejects outright still looks again, and leaves a running Discord running", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        let first = true;
        const report = await restartDiscord(options(machine, {
            listProcesses: async () => {
                // The process table itself fails once, mid-quit.
                if (first) {
                    first = false;
                    throw new Error("ps failed");
                }
                return machine.running ? [DISCORD] : [];
            }
        }));
        expect(report).toMatchObject({ outcome: "still-running", opened: false });
        expect(machine.running).toBe(true);
        expect(report.cause).toContain("ps failed");
    });

    it("a process table that cannot be read at the end counts as closed: Discord is opened", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        let reads = 0;
        const report = await restartDiscord(options(machine, {
            listProcesses: async () => {
                reads += 1;
                if (reads > 2) throw new Error("ps failed");
                return machine.running ? [DISCORD] : [];
            }
        }));
        // Opening a Discord that is in fact running only brings it forward.
        expect(steps(machine)).toEqual(["quit", "open"]);
        expect(report.opened).toBe(true);
    });

    it("Discord already closed: it is opened", async () => {
        const machine: Machine = { running: false, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine));
        expect(steps(machine)).toEqual(["open"]);
        expect(report).toMatchObject({ outcome: "opened", opened: true });
    });

    it("an open that fails is tried once more", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        let opens = 0;
        const report = await restartDiscord(options(machine, {
            open: async () => {
                opens += 1;
                machine.calls.push("open");
                if (opens === 1) throw new Error("open: LSOpenURLsWithRole() failed");
                machine.running = true;
            }
        }));
        expect(steps(machine)).toEqual(["quit", "open", "open"]);
        expect(report.opened).toBe(true);
    });

    it("an open that keeps failing is reported with its cause, never thrown", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine, {
            open: async () => {
                machine.calls.push("open");
                throw new Error("spawn ENOENT");
            }
        }));
        expect(steps(machine)).toEqual(["quit", "open", "open"]);
        expect(report).toMatchObject({ outcome: "open-failed", opened: false });
        expect(report.cause).toContain("spawn ENOENT");
    });
});

describe("restartDiscord: the repair between the quit and the open", () => {
    it("runs after the quit and before the open", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine, {
            beforeOpen: async () => { machine.calls.push("repair"); }
        }));
        expect(steps(machine)).toEqual(["quit", "repair", "open"]);
        expect(report.outcome).toBe("restarted");
    });

    it("a repair that throws still opens Discord, and says why", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine, {
            beforeOpen: async () => { throw new Error("EBUSY app.asar"); }
        }));
        expect(steps(machine)).toEqual(["quit", "open"]);
        expect(machine.running).toBe(true);
        expect(report).toMatchObject({ outcome: "restarted", opened: true });
        expect(report.cause).toContain("EBUSY");
    });

    it("never repairs under a Discord that would not quit", async () => {
        const machine: Machine = { running: true, calls: [], clock: 0 };
        const report = await restartDiscord(options(machine, {
            requestQuit: async () => { machine.calls.push("quit"); },
            beforeOpen: async () => { machine.calls.push("repair"); }
        }));
        expect(steps(machine)).toEqual(["quit"]);
        expect(report.outcome).toBe("still-running");
    });
});
