/**
 * The first-start gate's rule (scripts/firstStartProof.mjs). Field bug
 * 2026-12-11: an old patcher.js, run by Discord's desktop_core loader, stamped
 * startedAt, threw, and the window never had Subline; the gate read startedAt
 * as "Subline in the first start". A start now counts only when Subline's code
 * also ran in the window (rendererAt). When the mod stamps its process id, the
 * record must be THAT process's.
 */
import { describe, expect, it } from "vitest";

import { launchProof, RENDERER_WINDOW_MS } from "../../scripts/firstStartProof.mjs";

const START = Date.parse("2026-12-11T10:00:00.000Z");
const at = (ms: number) => new Date(START + ms).toISOString();

describe("launchProof", () => {
    it("THE FIELD BUG: startedAt in the window and no rendererAt is NOT Subline in the start", () => {
        const proof = launchProof({ startedAt: at(1_000), rendererAt: null }, START);
        expect(proof.main).toBe(true);
        expect(proof.renderer).toBe(false);
    });

    it("startedAt and rendererAt of that launch: Subline in the start", () => {
        expect(launchProof({ startedAt: at(1_000), rendererAt: at(9_000) }, START)).toEqual({
            main: true, renderer: true, startedAt: at(1_000), rendererAt: at(9_000), tie: "time", exe: null
        });
    });

    it("the first launch's stamps moved to previous by a later launch still count", () => {
        const proof = launchProof({ startedAt: at(120_000), rendererAt: null, previous: { startedAt: at(500), rendererAt: at(7_000) } }, START);
        expect(proof).toMatchObject({ main: true, renderer: true, startedAt: at(500) });
    });

    it("every input class: no file, another launch, rendererAt before startedAt, too late, not a time", () => {
        expect(launchProof(null, START)).toMatchObject({ main: false, renderer: false });
        expect(launchProof({ startedAt: at(-60_000), rendererAt: at(-50_000) }, START)).toMatchObject({ main: false, renderer: false });
        expect(launchProof({ startedAt: at(61_000), rendererAt: at(70_000) }, START)).toMatchObject({ main: false });
        expect(launchProof({ startedAt: at(1_000), rendererAt: at(500) }, START)).toMatchObject({ main: true, renderer: false });
        expect(launchProof({ startedAt: at(1_000), rendererAt: at(RENDERER_WINDOW_MS + 1) }, START)).toMatchObject({ main: true, renderer: false });
        expect(launchProof({ startedAt: at(1_000), rendererAt: "soon" }, START)).toMatchObject({ main: true, renderer: false });
        // A stamp from a launch 3 s "before" (ps lstart rounds to the second) counts.
        expect(launchProof({ startedAt: at(-2_500), rendererAt: at(4_000) }, START)).toMatchObject({ main: true, renderer: true });
    });

    it("a record with a pid counts only for that process: another process's record never does, whatever its time", () => {
        const rec = { startedAt: at(1_000), rendererAt: at(9_000), pid: 4242, exe: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.9275\\Discord.exe" };
        expect(launchProof(rec, START, 4242)).toMatchObject({ main: true, renderer: true, tie: "pid", exe: rec.exe });
        // A second process started in the same second (a single-instance handoff) does not borrow it.
        expect(launchProof(rec, START, 4243)).toMatchObject({ main: false, renderer: false });
        // The current record is another process's; the first launch's, moved to previous, is this one's.
        expect(launchProof({ ...rec, pid: 5000, previous: { ...rec } }, START, 4242)).toMatchObject({ main: true, tie: "pid" });
        // A record with a pid never counts for a process whose pid is unknown.
        expect(launchProof(rec, START)).toMatchObject({ main: false, renderer: false });
    });

    it("pid known but the record has none (a mod before the pid stamp): the start-time tie decides", () => {
        expect(launchProof({ startedAt: at(1_000), rendererAt: at(9_000) }, START, 4242)).toMatchObject({ main: true, renderer: true, tie: "time" });
        expect(launchProof({ startedAt: at(70_000), rendererAt: at(80_000) }, START, 4242)).toMatchObject({ main: false });
    });
});
