import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
    askHelperForUpdateWith, type AskDeps, clearHelperUpdateWait, decideKick, HELPER_STATE_FILENAME, parseFeedRelease,
    runHelperCommand
} from "../helperKick";

const RUNNING = { buildId: "a94627d0f652132f", pluginVersion: "0.2.6" };
const NEWER = { buildId: "1111222233334444", pluginVersion: "0.2.7" };
const feed = (r: { buildId: string; pluginVersion: string; }, product = "subline") =>
    JSON.stringify({ format: 1, product, buildId: r.buildId, pluginVersion: r.pluginVersion, artifact: {} });

describe("the release feed, read the helper's way", () => {
    it("reads build and version from a real manifest", () => {
        expect(parseFeedRelease(feed(NEWER))).toEqual(NEWER);
    });
    it("anything else is not a release", () => {
        for (const raw of ["", "{", "null", "[]", feed(NEWER, "other"), feed({ buildId: "xyz", pluginVersion: "0.2.7" }), feed({ buildId: NEWER.buildId, pluginVersion: "seven" })]) {
            expect(parseFeedRelease(raw)).toBeNull();
        }
    });
    it("asks only for a newer build that is neither running nor on disk", () => {
        expect(decideKick(RUNNING, RUNNING, null)).toBe("current");
        expect(decideKick(NEWER, RUNNING, NEWER.buildId)).toBe("staged");
        expect(decideKick({ buildId: "9999888877776666", pluginVersion: "0.2.6" }, RUNNING, null)).toBe("not-newer");
        expect(decideKick({ buildId: "9999888877776666", pluginVersion: "0.2.5" }, RUNNING, null)).toBe("not-newer");
        expect(decideKick(NEWER, RUNNING, null)).toBe("kick");
        expect(decideKick(NEWER, RUNNING, RUNNING.buildId)).toBe("kick");
        // Another build already waits on disk for a restart: no asking until then.
        expect(decideKick(NEWER, RUNNING, "5555666677778888")).toBe("staged");
    });
});

describe("clearing the helper's wait", () => {
    const dirs: string[] = [];
    const dir = () => { const d = mkdtempSync(join(tmpdir(), "subline-kick-")); dirs.push(d); return d; };
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

    it("clears lastUpdateCheckAt and keeps every other field as it was", () => {
        const d = dir();
        const state = { format: 1, lastRunAt: 5, lastUpdateCheckAt: 123, installs: { "/A": { buildId: "x" } }, released: ["r"] };
        writeFileSync(join(d, HELPER_STATE_FILENAME), JSON.stringify(state));
        expect(clearHelperUpdateWait(d)).toBe(true);
        expect(JSON.parse(readFileSync(join(d, HELPER_STATE_FILENAME), "utf8"))).toEqual({ ...state, lastUpdateCheckAt: null });
        expect(readdirSync(d)).toEqual([HELPER_STATE_FILENAME]);
    });
    it("a missing or damaged state file is left alone", () => {
        const d = dir();
        expect(clearHelperUpdateWait(d)).toBe(false);
        expect(readdirSync(d)).toEqual([]);
        writeFileSync(join(d, HELPER_STATE_FILENAME), "{ half");
        expect(clearHelperUpdateWait(d)).toBe(false);
        expect(readFileSync(join(d, HELPER_STATE_FILENAME), "utf8")).toBe("{ half");
        expect(readdirSync(d)).toEqual([HELPER_STATE_FILENAME]);
    });
});

describe("starting the helper now", () => {
    it("uses the OS's own run-now for the registered helper", () => {
        expect(runHelperCommand("darwin", 501)).toEqual({ file: "/bin/launchctl", args: ["kickstart", "gui/501/com.subline.helper"] });
        expect(runHelperCommand("win32", null)).toEqual({ file: "schtasks", args: ["/Run", "/TN", "\\Subline\\Helper"] });
        expect(runHelperCommand("linux", 1000)).toBeNull();
        expect(runHelperCommand("darwin", null)).toBeNull();
    });
});

describe("one ask", () => {
    function deps(over: Partial<AskDeps> = {}) {
        const calls = { cleared: 0, runs: [] as string[][] };
        const d: AskDeps = {
            platform: "darwin", uid: 501, productDir: "/p", running: RUNNING,
            fetchFeed: async () => feed(NEWER),
            readStagedBuildId: () => RUNNING.buildId,
            clearWait: () => { calls.cleared++; return true; },
            run: async (file, args) => { calls.runs.push([file, ...args]); return true; },
            ...over
        };
        return { d, calls };
    }
    it("a newer build: clears the wait, then runs the helper", async () => {
        const { d, calls } = deps();
        expect(await askHelperForUpdateWith(d)).toBe("kick");
        expect(calls.cleared).toBe(1);
        expect(calls.runs).toEqual([["/bin/launchctl", "kickstart", "gui/501/com.subline.helper"]]);
    });
    it("nothing newer, already on disk, or no feed: touches nothing", async () => {
        for (const over of [
            { fetchFeed: async () => feed(RUNNING) },
            { readStagedBuildId: () => NEWER.buildId },
            { fetchFeed: async () => null },
            { fetchFeed: async () => { throw new Error("offline"); } }
        ] as Partial<AskDeps>[]) {
            const { d, calls } = deps(over);
            expect(await askHelperForUpdateWith(d)).not.toBe("kick");
            expect(calls.cleared).toBe(0);
            expect(calls.runs).toEqual([]);
        }
    });
    it("a wait that cannot be cleared starts nothing (an old helper would stay throttled)", async () => {
        const { d, calls } = deps({ clearWait: () => false });
        expect(await askHelperForUpdateWith(d)).toBe("unreachable");
        expect(calls.runs).toEqual([]);
    });

    it("a helper that cannot be started says so, and never throws", async () => {
        expect(await askHelperForUpdateWith(deps({ run: async () => false }).d)).toBe("no-helper");
        expect(await askHelperForUpdateWith(deps({ platform: "linux" }).d)).toBe("no-helper");
        expect(await askHelperForUpdateWith(deps({ readStagedBuildId: () => { throw new Error("x"); } }).d)).toBe("kick");
    });
});
