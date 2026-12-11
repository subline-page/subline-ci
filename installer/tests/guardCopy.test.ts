/**
 * The guard copy (guardCopy.ts) and the run deadline (runDeadline.ts):
 * docs/guard-cases.md cases 11, 20, 26, 28, 30.
 */

import { describe, expect, it } from "vitest";

import {
    bundleVersionFromPlist, guardCopyAppPath, guardCopyFacts, guardCopyRecordPath, parseGuardCopyRecord, registrationAppFor, staleGuardCopy
} from "../src/helper/guardCopy.js";
import { armRunDeadline, HELPER_RUN_DEADLINE_MS } from "../src/helper/runDeadline.js";

const PRODUCT = "/Users/u/Library/Application Support/Subline";
const COPY = guardCopyAppPath(PRODUCT);
const plist = (v: string) => `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key>\n\t<string>${v}</string></dict></plist>`;

function fs(files: Record<string, string>) {
    return {
        exists: (p: string) => Object.keys(files).some(f => f === p || f.startsWith(`${p}/`)),
        readText: (p: string) => files[p] ?? null
    };
}
const app = (path: string, version: string) => ({
    [`${path}/Contents/MacOS/Subline`]: "bin",
    [`${path}/Contents/Info.plist`]: plist(version)
});

describe("the guard copy", () => {
    it("is only the copy in Subline's own folder, on macOS", () => {
        const files = fs({ ...app("/Applications/Subline.app", "0.2.14") });
        expect(guardCopyFacts({ platform: "darwin", home: "/Users/u", productDir: PRODUCT, ownApp: "/Applications/Subline.app", ...files }).runningFromCopy).toBe(false);
        expect(guardCopyFacts({ platform: "win32", home: "C:/u", productDir: PRODUCT, ownApp: COPY, ...files }).runningFromCopy).toBe(false);
        const f = guardCopyFacts({ platform: "darwin", home: "/Users/u", productDir: PRODUCT, ownApp: COPY, ...files });
        expect(f).toEqual({ runningFromCopy: true, installedApp: "/Applications/Subline.app", installedVersion: "0.2.14" });
    });

    it("finds the user's app where the record says first, then the usual places", () => {
        const files = fs({
            [guardCopyRecordPath(PRODUCT)]: JSON.stringify({ format: 1, installedApp: "/Users/u/Applications/Subline.app", version: "0.2.15", at: 1 }),
            ...app("/Users/u/Applications/Subline.app", "0.2.13"),
            ...app("/Applications/Subline.app", "0.2.14")
        });
        expect(guardCopyFacts({ platform: "darwin", home: "/Users/u", productDir: PRODUCT, ownApp: COPY, ...files }).installedApp).toBe("/Users/u/Applications/Subline.app");
    });

    it("case 20: no Subline.app anywhere (the Trash) means no installed app: the guard goes dormant", () => {
        const f = guardCopyFacts({ platform: "darwin", home: "/Users/u", productDir: PRODUCT, ownApp: COPY, ...fs({}) });
        expect(f).toEqual({ runningFromCopy: true, installedApp: null, installedVersion: null });
    });

    it("case 30: the LaunchAgent goes back to the user's app only once it is at least the copy's version", () => {
        const older = { runningFromCopy: true, installedApp: "/Applications/Subline.app", installedVersion: "0.2.14" };
        expect(registrationAppFor(older, COPY, "0.2.15")).toBe(COPY);
        expect(registrationAppFor({ ...older, installedVersion: "0.2.15" }, COPY, "0.2.15")).toBe("/Applications/Subline.app");
        expect(registrationAppFor({ ...older, installedVersion: "0.2.16" }, COPY, "0.2.15")).toBe("/Applications/Subline.app");
        expect(registrationAppFor({ ...older, installedVersion: null }, COPY, "0.2.15")).toBe(COPY);
        expect(registrationAppFor({ runningFromCopy: false, installedApp: null, installedVersion: null }, "/Applications/Subline.app", "0.2.15")).toBe("/Applications/Subline.app");
    });

    it("the copy is removed only by a helper that does not run from it, after the LaunchAgent names another app", () => {
        const files = fs(app(COPY, "0.2.15"));
        const base = { platform: "darwin" as const, productDir: PRODUCT, exists: files.exists };
        expect(staleGuardCopy({ ...base, ownApp: "/Applications/Subline.app", registeredProgram: "/Applications/Subline.app/Contents/MacOS/Subline" })).toBe(COPY);
        // Still registered: never removed (case 28: the mod may point back at it).
        expect(staleGuardCopy({ ...base, ownApp: "/Applications/Subline.app", registeredProgram: `${COPY}/Contents/MacOS/Subline` })).toBeNull();
        // Running from it: never removes itself.
        expect(staleGuardCopy({ ...base, ownApp: COPY, registeredProgram: "/Applications/Subline.app/Contents/MacOS/Subline" })).toBeNull();
        // No registration readable: leave it.
        expect(staleGuardCopy({ ...base, ownApp: "/Applications/Subline.app", registeredProgram: null })).toBeNull();
    });

    it("reads the record and the version strictly", () => {
        expect(parseGuardCopyRecord(null)).toBeNull();
        expect(parseGuardCopyRecord("{")).toBeNull();
        expect(parseGuardCopyRecord(JSON.stringify({ installedApp: "/tmp/evil", version: "0.2.15" }))).toBeNull();
        expect(bundleVersionFromPlist(plist("0.2.15"))).toBe("0.2.15");
        expect(bundleVersionFromPlist(plist("x"))).toBeNull();
    });
});

describe("the run deadline (case 11)", () => {
    function timers() {
        const t = { fn: null as null | (() => void), ms: 0, cleared: false };
        return { t, ports: { setTimer: (fn: () => void, ms: number) => { t.fn = fn; t.ms = ms; return 1; }, clearTimer: () => { t.cleared = true; } } };
    }

    it("ends a run that is still going after an hour, once", () => {
        const { t, ports } = timers();
        let ended = 0;
        armRunDeadline(() => { ended++; }, undefined, ports);
        expect(t.ms).toBe(HELPER_RUN_DEADLINE_MS);
        expect(HELPER_RUN_DEADLINE_MS).toBeGreaterThan(42 * 60_000);
        t.fn!();
        t.fn!();
        expect(ended).toBe(1);
    });

    it("a run that ended in time is never cut, and a throwing end is swallowed", () => {
        const { t, ports } = timers();
        let ended = 0;
        const cancel = armRunDeadline(() => { ended++; throw new Error("x"); }, 10, ports);
        cancel();
        expect(t.cleared).toBe(true);
        t.fn!();
        expect(ended).toBe(0);
        const second = timers();
        armRunDeadline(() => { throw new Error("x"); }, 10, second.ports);
        expect(() => second.t.fn!()).not.toThrow();
    });
});
