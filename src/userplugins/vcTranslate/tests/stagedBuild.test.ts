import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseStagedBuildId, parseStagedUpdate, parseStagedVersion, readStagedBuildIdSync, readStagedUpdateSync, readStagedVersionSync } from "../stagedBuild";

const VALID = "76241bd61131b98c";

const manifest = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
        format: 1,
        product: "subline",
        buildId: VALID,
        pluginVersion: "0.1.0",
        ...overrides
    });

describe("parseStagedBuildId", () => {
    it("returns the buildId of a well-formed manifest", () => {
        expect(parseStagedBuildId(manifest())).toBe(VALID);
    });

    it("is null for text that is not JSON", () => {
        expect(parseStagedBuildId("not json {")).toBeNull();
    });

    it("is null for JSON that is not an object", () => {
        expect(parseStagedBuildId('"a string"')).toBeNull();
        expect(parseStagedBuildId("42")).toBeNull();
        expect(parseStagedBuildId("null")).toBeNull();
    });

    it("is null when buildId is missing or the wrong type", () => {
        expect(parseStagedBuildId(manifest({ buildId: undefined }))).toBeNull();
        expect(parseStagedBuildId(manifest({ buildId: 123 }))).toBeNull();
    });

    it("is null for a buildId that does not match the id shape", () => {
        // Uppercase, too short, and non-hex are all rejected: a garbage value
        // on disk must never be mistaken for a real build and prompt a restart.
        expect(parseStagedBuildId(manifest({ buildId: "NOTHEX!!" }))).toBeNull();
        expect(parseStagedBuildId(manifest({ buildId: "abc" }))).toBeNull();
        expect(parseStagedBuildId(manifest({ buildId: "ABCDEF0123456789" }))).toBeNull();
    });
});

describe("readStagedBuildIdSync", () => {
    let root: string;
    let path: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "subline-staged-"));
        path = join(root, "subline-mod.json");
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it("reads the staged buildId from the given path", () => {
        writeFileSync(path, manifest());
        expect(readStagedBuildIdSync({ path })).toBe(VALID);
    });

    it("is null when the manifest file does not exist", () => {
        expect(readStagedBuildIdSync({ path })).toBeNull();
    });

    it("is null for a corrupt manifest, never throwing", () => {
        writeFileSync(path, "{ half a fi");
        expect(readStagedBuildIdSync({ path })).toBeNull();
    });

    it("is null on a platform with no data directory", () => {
        // No `path` override, and a platform absent from statusFile's table:
        // resolution yields null and the read is skipped.
        expect(readStagedBuildIdSync({ platform: "freebsd" as NodeJS.Platform })).toBeNull();
    });

    it("resolves the manifest under <productDir>/mod on macOS", () => {
        // Point HOME at our temp root and lay the bundle out where the helper
        // stages it, to prove the default path resolution — not just the test
        // override — finds it.
        const dir = join(root, "Library", "Application Support", "Subline", "mod");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "subline-mod.json"), manifest());
        expect(readStagedBuildIdSync({ platform: "darwin", home: root })).toBe(VALID);
    });
});

describe("parseStagedVersion", () => {
    it("returns the pluginVersion of a well-formed manifest", () => {
        expect(parseStagedVersion(manifest({ pluginVersion: "0.2.9" }))).toBe("0.2.9");
    });

    it("is null for anything that is not a plain x.y.z version", () => {
        expect(parseStagedVersion("not json {")).toBeNull();
        expect(parseStagedVersion("null")).toBeNull();
        expect(parseStagedVersion(manifest({ pluginVersion: undefined }))).toBeNull();
        expect(parseStagedVersion(manifest({ pluginVersion: 29 }))).toBeNull();
        expect(parseStagedVersion(manifest({ pluginVersion: "" }))).toBeNull();
        expect(parseStagedVersion(manifest({ pluginVersion: "0.2" }))).toBeNull();
        expect(parseStagedVersion(manifest({ pluginVersion: "0.2.9/../x" }))).toBeNull();
        expect(parseStagedVersion(manifest({ pluginVersion: "v0.2.9" }))).toBeNull();
    });

    it("is null when the build id is not valid (the same manifest the notice trusts)", () => {
        expect(parseStagedVersion(manifest({ buildId: "abc", pluginVersion: "0.2.9" }))).toBeNull();
    });
});

describe("readStagedVersionSync", () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "subline-staged-v-"));
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it("reads the staged version from the given path", () => {
        const path = join(root, "subline-mod.json");
        writeFileSync(path, manifest({ pluginVersion: "0.2.9" }));
        expect(readStagedVersionSync({ path })).toBe("0.2.9");
    });

    it("is null when the manifest is missing, never throwing", () => {
        expect(readStagedVersionSync({ path: join(root, "none.json") })).toBeNull();
        expect(readStagedVersionSync({ platform: "freebsd" as NodeJS.Platform })).toBeNull();
    });
});

/** Quiet updates: build id, version and restartFor from ONE read (updateNotice.ts). */
describe("parseStagedUpdate", () => {
    it("reads all three from a well-formed manifest", () => {
        expect(parseStagedUpdate(manifest({ pluginVersion: "0.2.23", restartFor: { canary: "0.2.23" } })))
            .toEqual({ buildId: VALID, version: "0.2.23", restartFor: { canary: "0.2.23" } });
    });

    it("an old manifest without the field: restartFor {} (nobody restarts)", () => {
        expect(parseStagedUpdate(manifest())).toEqual({ buildId: VALID, version: "0.1.0", restartFor: {} });
    });

    it("a malformed field reads entry by entry; a bad version is null", () => {
        expect(parseStagedUpdate(manifest({ pluginVersion: "v1", restartFor: { canary: "soon", ptb: "0.2.23", beta: "0.2.23" } })))
            .toEqual({ buildId: VALID, version: null, restartFor: { ptb: "0.2.23" } });
        for (const restartFor of [["canary"], "canary", 7, null]) {
            expect(parseStagedUpdate(manifest({ restartFor }))?.restartFor).toEqual({});
        }
    });

    it("is null for a corrupt manifest or one without a valid build id", () => {
        for (const text of ["", "{ half", "null", "[]", manifest({ buildId: "NOPE" }), manifest({ buildId: undefined })]) {
            expect(parseStagedUpdate(text)).toBeNull();
        }
    });
});

describe("readStagedUpdateSync", () => {
    let root: string;
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), "subline-staged-u-")); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it("reads the manifest on disk; missing or corrupt is null, never a throw", () => {
        const path = join(root, "subline-mod.json");
        expect(readStagedUpdateSync({ path })).toBeNull();
        writeFileSync(path, manifest({ pluginVersion: "0.2.24", restartFor: { canary: "0.2.23" } }));
        expect(readStagedUpdateSync({ path })).toEqual({ buildId: VALID, version: "0.2.24", restartFor: { canary: "0.2.23" } });
        writeFileSync(path, "{ torn wri");
        expect(readStagedUpdateSync({ path })).toBeNull();
        mkdirSync(join(root, "dir.json"));
        expect(readStagedUpdateSync({ path: join(root, "dir.json") })).toBeNull();
    });
});
