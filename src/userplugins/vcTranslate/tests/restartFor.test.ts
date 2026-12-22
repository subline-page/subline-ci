import { describe, expect, it } from "vitest";

import { channelsFrom, compareVersion, mergeRestartFor, parseRestartFor, restartNeeded, type RestartFor } from "../restartFor";

/** QUIET UPDATES (owner, 2026-12-22): the field and its rule, one definition for the plugin and the release scripts. */

describe("restartNeeded: the behaviour table", () => {
    const rows: Array<[string, RestartFor, "stable" | "ptb" | "canary" | "other", string | null, string | null, boolean]> = [
        ["normal release", {}, "stable", "0.2.22", "0.2.23", false],
        ["Canary fix, Canary, before the fix", { canary: "0.2.23" }, "canary", "0.2.22", "0.2.23", true],
        ["Canary fix, Stable", { canary: "0.2.23" }, "stable", "0.2.22", "0.2.23", false],
        ["Canary fix, PTB", { canary: "0.2.23" }, "ptb", "0.2.22", "0.2.23", false],
        ["Canary fix, Canary, already fixed", { canary: "0.2.23" }, "canary", "0.2.23", "0.2.24", false],
        ["carried Canary fix, Canary, before the fix", { canary: "0.2.23" }, "canary", "0.2.21", "0.2.24", true],
        ["Stable fix, unknown channel", { stable: "0.2.23" }, "other", "0.2.22", "0.2.23", true],
        ["Canary fix, unknown channel", { canary: "0.2.23" }, "other", "0.2.22", "0.2.23", false],
        ["unknown running version", { stable: "0.2.23" }, "stable", null, "0.2.23", true],
        ["unknown staged version", { stable: "0.2.23" }, "stable", "0.2.22", null, false],
        ["staged older than its entry", { stable: "0.2.30" }, "stable", "0.2.22", "0.2.23", false],
        ["numeric, not text, order (0.10.0 > 0.9.9)", { stable: "0.10.0" }, "stable", "0.9.9", "0.10.0", true],
        ["a malformed entry is no entry", { stable: "soon" } as RestartFor, "stable", "0.2.22", "0.2.23", false]
    ];
    for (const [name, field, channel, running, staged, want] of rows) {
        it(`${name}: ${want}`, () => expect(restartNeeded(field, channel, running, staged)).toBe(want));
    }
});

describe("parseRestartFor", () => {
    it("keeps valid entries, drops the rest, never throws", () => {
        expect(parseRestartFor({ canary: "0.2.23", ptb: "x", stable: 3, beta: "0.2.23" })).toEqual({ canary: "0.2.23" });
        for (const raw of [null, undefined, "canary", ["canary"], 7, true]) expect(parseRestartFor(raw)).toEqual({});
        expect(parseRestartFor(Object.create({ canary: "0.2.23" }))).toEqual({});
        expect(parseRestartFor({ get canary() { throw new Error("boom"); }, ptb: "0.2.23" })).toEqual({ ptb: "0.2.23" });
    });
});

describe("compareVersion", () => {
    it("is numeric", () => {
        expect(compareVersion("0.10.0", "0.9.9")).toBe(1);
        expect(compareVersion("0.2.22", "0.2.22")).toBe(0);
        expect(compareVersion("0.2.9", "0.2.10")).toBe(-1);
    });
});

describe("channelsFrom", () => {
    it("reads channels and the patch check's failing-build tokens", () => {
        expect(channelsFrom("")).toEqual([]);
        expect(channelsFrom("   ")).toEqual([]);
        expect(channelsFrom("canary-512345")).toEqual(["canary"]);
        // patchFix.mjs buildTokens writes "-unknown" when Discord's page has no build number: the fix must still go out.
        expect(channelsFrom("stable-unknown")).toEqual(["stable"]);
        expect(channelsFrom("canary-unknown,ptb-41234 stable-unknown")).toEqual(["stable", "ptb", "canary"]);
        expect(() => channelsFrom("unknown")).toThrow();
        expect(() => channelsFrom("beta-unknown")).toThrow();
        expect(channelsFrom("canary-512345 ptb-512300 canary-512346")).toEqual(["ptb", "canary"]);
        expect(channelsFrom("stable,canary")).toEqual(["stable", "canary"]);
    });

    it("stops on anything that is not a channel", () => {
        for (const bad of ["beta", "Canary", "canary-", "canary-12a", "staging-1", "other"]) {
            expect(() => channelsFrom(bad)).toThrow(/not a Discord channel/);
        }
    });
});

describe("mergeRestartFor", () => {
    it("a normal release carries the release before's entries", () => {
        expect(mergeRestartFor({ canary: "0.2.23" }, [], "0.2.24")).toEqual({ canary: "0.2.23" });
        expect(mergeRestartFor({}, [], "0.2.24")).toEqual({});
    });

    it("a fix points its channels at itself, and keeps the others", () => {
        expect(mergeRestartFor({ canary: "0.2.23" }, ["ptb", "canary"], "0.2.25")).toEqual({ ptb: "0.2.25", canary: "0.2.25" });
        expect(mergeRestartFor({ stable: "0.2.20" }, ["canary"], "0.2.25")).toEqual({ stable: "0.2.20", canary: "0.2.25" });
    });

    it("drops a carried entry newer than this release, and refuses a bad version", () => {
        expect(mergeRestartFor({ canary: "0.3.0" }, [], "0.2.24")).toEqual({});
        expect(() => mergeRestartFor({}, [], "latest")).toThrow();
    });
});
