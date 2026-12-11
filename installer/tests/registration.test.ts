/**
 * The "uninstalled" check (registration.ts): only a certain uninstall stops
 * the guard's writes. Every way the check can misread must mean "keep
 * guarding". docs/guard-cases.md case 36.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createHelperPorts } from "../src/helper/ports.js";
import { launchAgentPlistPath } from "../src/helper/launchAgent.js";
import { plistRegistration, stillRegisteredWith, taskRegistration } from "../src/helper/registration.js";
import type { Registration } from "../src/helper/registration.js";
import type { Exec } from "../src/patcher/exec.js";

const noSleep = async () => undefined;
const seq = (...answers: Registration[]) => { let i = 0; return () => answers[Math.min(i++, answers.length - 1)]!; };
const fsError = (code: string) => () => { throw Object.assign(new Error(code), { code }); };

describe("stillRegisteredWith: only absent twice is uninstalled", () => {
    it.each([
        [["present"], true],
        [["unknown"], true],
        [["absent", "present"], true], // replaced at that instant (written by temp file and rename elsewhere, or re-created)
        [["absent", "unknown"], true],
        [["absent", "absent"], false]
    ] as Array<[Registration[], boolean]>)("%j -> registered %s", async (answers, want) => {
        expect(await stillRegisteredWith(seq(...answers), noSleep)).toBe(want);
    });

    it("a probe that throws, or a wait that throws, is never 'uninstalled'", async () => {
        expect(await stillRegisteredWith(() => { throw new Error("boom"); }, noSleep)).toBe(true);
        expect(await stillRegisteredWith(seq("absent", "present"), async () => { throw new Error("x"); })).toBe(true);
    });

    it("waits between the two looks", async () => {
        const waits: number[] = [];
        await stillRegisteredWith(seq("absent", "absent"), async ms => { waits.push(ms); }, 1_500);
        expect(waits).toEqual([1_500]);
    });
});

describe("macOS: the plist", () => {
    it("ENOENT and ENOTDIR are absent; EACCES, EPERM, EIO are cannot tell", () => {
        expect(plistRegistration("/x", () => ({}))).toBe("present");
        expect(plistRegistration("/x", fsError("ENOENT"))).toBe("absent");
        expect(plistRegistration("/x", fsError("ENOTDIR"))).toBe("absent");
        for (const code of ["EACCES", "EPERM", "EIO", "ELOOP"]) expect(plistRegistration("/x", fsError(code))).toBe("unknown");
    });

    it("the real ports: no plist is uninstalled, a plist (any content, pointing anywhere) is registered", async () => {
        const home = mkdtempSync(join(tmpdir(), "subline-reg-"));
        try {
            const ports = createHelperPorts({ productVersion: "0.2.15", log: { info: () => {}, warn: () => {}, error: () => {} }, platform: "darwin", home, exec: async () => ({ stdout: "" }) });
            expect(await ports.stillRegistered!()).toBe(false);
            mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
            // The guard copy swap (helperUpgrade.ts) points it at another app: still registered.
            writeFileSync(launchAgentPlistPath(home), "<plist><string>/Users/u/Library/Application Support/Subline/guard/Subline.app/Contents/MacOS/Subline</string></plist>");
            expect(await ports.stillRegistered!()).toBe(true);
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});

describe("Windows: the scheduled task", () => {
    const LIST = '"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/A","Ready"\r\n"\\OneDrive Standalone Update Task","12/6/2026 1:00:00 AM","Ready"\r\n';
    const exec = (o: { query: "ok" | "fail"; list: string | "fail" }): Exec => (async (_file: string, args: readonly string[]) => {
        if (args.includes("/TN")) {
            if (o.query === "ok") return { stdout: "" };
            throw Object.assign(new Error("ERROR: Zugriff verweigert"), { code: 1 });
        }
        if (o.list === "fail") throw Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" });
        return { stdout: o.list };
    }) as unknown as Exec;

    it("the task answers: present", async () => {
        expect(await taskRegistration(exec({ query: "ok", list: "fail" }), "\\Subline\\Helper")).toBe("present");
    });
    it("the query fails (timeout, access denied, any language) but the list holds the task: present", async () => {
        expect(await taskRegistration(exec({ query: "fail", list: LIST + '"\\Subline\\Helper","N/A","Running"\r\n' }), "\\Subline\\Helper")).toBe("present");
        expect(await taskRegistration(exec({ query: "fail", list: LIST + '"\\SUBLINE\\HELPER","N/A","Ready"\r\n' }), "\\Subline\\Helper")).toBe("present");
    });
    it("the list cannot be read, or is empty: cannot tell", async () => {
        expect(await taskRegistration(exec({ query: "fail", list: "fail" }), "\\Subline\\Helper")).toBe("unknown");
        expect(await taskRegistration(exec({ query: "fail", list: "" }), "\\Subline\\Helper")).toBe("unknown");
        expect(await taskRegistration(exec({ query: "fail", list: "INFO: There are no scheduled tasks presently available at your access level.\r\n" }), "\\Subline\\Helper")).toBe("unknown");
    });
    it("the list was read, holds tasks, and not ours: absent (Uninstall removed it)", async () => {
        expect(await taskRegistration(exec({ query: "fail", list: LIST }), "\\Subline\\Helper")).toBe("absent");
    });
    it("another task in Subline's folder (ours renamed by hand): cannot tell, keep guarding", async () => {
        expect(await taskRegistration(exec({ query: "fail", list: LIST + '"\\Subline\\Helper (old)","N/A","Ready"\r\n' }), "\\Subline\\Helper")).toBe("unknown");
    });
});
