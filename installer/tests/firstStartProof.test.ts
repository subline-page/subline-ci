/**
 * The first-start gate's rule (scripts/firstStartProof.mjs). Field bug
 * 2026-12-11: an old patcher.js, run by Discord's desktop_core loader, stamped
 * startedAt, threw, and the window never had Subline; the gate read startedAt
 * as "Subline in the first start". A start now counts only when Subline's code
 * also ran in the window (rendererAt).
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
            main: true, renderer: true, startedAt: at(1_000), rendererAt: at(9_000)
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
});
