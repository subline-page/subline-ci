import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installModBundle } from "../src/app/modInstall.js";
import { inspectModBundle } from "../src/bundle/bundle.js";
import { inspectBundleDir, parseManifest, renderManifest } from "../src/bundle/spec.js";
import { unpackArchive } from "../src/helper/ports.js";
import { buildReleaseManifest, renderReleaseManifest } from "../packaging/manifest.js";
import { restartForOfFeedText, stampRestartFor, withRestartFor } from "../scripts/restartForRelease.mjs";
import { parseStagedUpdate, readStagedUpdateSync } from "../../src/userplugins/vcTranslate/stagedBuild.js";
import { makeModBundleFixture } from "./fixture.js";

/**
 * QUIET UPDATES (owner, 2026-12-22), the release side: the field reaches the
 * mod zip and the feed, is carried from release to release, and the helper
 * ALREADY SHIPPED (installer/src as it is, untouched by this change) reads,
 * unpacks and installs a bundle whose manifest has it, keeping the key for the
 * plugin. The rule itself is tested in the plugin (tests/restartFor.test.ts).
 */

describe("the helper already shipped accepts and installs a mod manifest with restartFor", () => {
    const run = promisify(execFile);
    // The real unpack tools where they exist: ditto on a Mac, bsdtar ("tar") on a Mac and on Windows.
    // The release's test runner is Linux (no ditto; GNU tar reads no zip): there unzip stands in for
    // the tool, and the shipped reader, the install and the key are checked all the same.
    const exec = async (file: string, args: string[]) => {
        if (process.platform === "linux") {
            const [archive, target] = file === "tar" ? [args[1]!, args[3]!] : [args[2]!, args[3]!];
            return { stdout: (await run("unzip", ["-q", archive, "-d", target])).stdout };
        }
        return { stdout: (await run(file, args)).stdout };
    };
    const made: string[] = [];
    afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

    for (const platform of ["darwin", "win32"] as const) {
        it(`zip as modRelease makes it, unpack (${platform === "win32" ? "tar, the Windows path" : "ditto"}), inspect, install: the key survives for the plugin`, async () => {
            const bundle = makeModBundleFixture({ buildId: "77aa77aa77aa77aa", pluginVersion: "0.2.22", restartFor: { canary: "0.2.22" } });
            made.push(bundle.dir);
            // The manifest really carries the extra key, and the shipped reader takes it.
            const text = readFileSync(join(bundle.dir, "subline-mod.json"), "utf8");
            expect(JSON.parse(text).restartFor).toEqual({ canary: "0.2.22" });
            expect(parseManifest(text).problem).toBeNull();
            expect(inspectBundleDir(bundle.dir).problems).toEqual([]);

            const out = mkdtempSync(join(tmpdir(), "subline-zip-"));
            made.push(out);
            const zip = join(out, "subline-mod-77aa77aa77aa77aa.zip");
            await run("zip", ["-X", "-r", "-q", zip, basename(bundle.dir)], { cwd: dirname(bundle.dir) });
            const unpacked = await unpackArchive(new Uint8Array(readFileSync(zip)), basename(zip), exec, platform);
            expect(unpacked.ok).toBe(true);
            if (!unpacked.ok) return;
            made.push(dirname(dirname(unpacked.value)));
            const inspected = inspectModBundle(unpacked.value);
            expect(inspected.ok && inspected.value.buildId).toBe("77aa77aa77aa77aa");

            const dest = join(out, "installed", "mod");
            const installed = installModBundle({ sourceDir: unpacked.value, destDir: dest });
            expect(installed.ok).toBe(true);
            expect(readStagedUpdateSync({ path: join(dest, "subline-mod.json") }))
                .toEqual({ buildId: "77aa77aa77aa77aa", version: "0.2.22", restartFor: { canary: "0.2.22" } });
            // A second install over it (the next release) replaces it as before.
            bundle.rebuild({ buildId: "88bb88bb88bb88bb", restartFor: {} });
            expect(installModBundle({ sourceDir: bundle.dir, destDir: dest }).ok).toBe(true);
            expect(readStagedUpdateSync({ path: join(dest, "subline-mod.json") })?.restartFor).toEqual({});
        });
    }

    it("a malformed restartFor never makes the shipped reader refuse the bundle", () => {
        for (const restartFor of [["canary"], "canary", { canary: "soon" }, { beta: 1 }, null]) {
            const bundle = makeModBundleFixture({ restartFor: restartFor as never });
            made.push(bundle.dir);
            expect(inspectBundleDir(bundle.dir).problems).toEqual([]);
            expect(inspectModBundle(bundle.dir).ok).toBe(true);
        }
    });
});

describe("round trip: rendered by the build, read by the plugin from disk", () => {
    const base = {
        format: 1, product: "subline", buildId: "1f2e3d4c5b6a7980", pluginVersion: "0.2.23",
        vencord: { repository: "https://github.com/Vendicated/Vencord", commit: "a".repeat(40), version: "1.0.0" },
        builtAt: "2026-12-22T00:00:00.000Z", entries: {}
    };
    it("with and without the field", () => {
        const text = JSON.stringify({ ...base, restartFor: { ptb: "0.2.23", canary: "0.2.23" } });
        expect(parseStagedUpdate(text)).toEqual({ buildId: base.buildId, version: "0.2.23", restartFor: { ptb: "0.2.23", canary: "0.2.23" } });
        expect(parseStagedUpdate(renderManifest(base as any))).toEqual({ buildId: base.buildId, version: "0.2.23", restartFor: {} });
    });
});

describe("the feed carries the field", () => {
    const opts = {
        repository: { owner: "subline-page", name: "subline" }, tag: "v0.2.23", buildId: "1f2e3d4c5b6a7980", pluginVersion: "0.2.23",
        artifact: { name: "subline-mod-1f2e3d4c5b6a7980.zip", bytes: 10, sha256: "b".repeat(64) }, publishedAt: "2026-12-22T00:00:00.000Z"
    };
    it("written when non-empty, absent otherwise (a stale key is removed); read back for the next release", () => {
        expect("restartFor" in withRestartFor({ a: 1, restartFor: { canary: "0.1.0" } }, {})).toBe(false);
        const withField = renderReleaseManifest(withRestartFor(buildReleaseManifest(opts), { canary: "0.2.23" }) as any);
        expect(JSON.parse(withField).restartFor).toEqual({ canary: "0.2.23" });
        expect(restartForOfFeedText(withField)).toEqual({ canary: "0.2.23" });
        for (const restartFor of [undefined, null, {}]) {
            const text = renderReleaseManifest(withRestartFor(buildReleaseManifest(opts), restartFor) as any);
            expect("restartFor" in JSON.parse(text)).toBe(false);
            expect(restartForOfFeedText(text)).toEqual({});
        }
        for (const junk of ["", "<html>", "null", "[]", '{"restartFor":"canary"}']) expect(restartForOfFeedText(junk)).toEqual({});
    });
});

describe("stampRestartFor (modRelease.mjs, release.mjs)", () => {
    let dir: string;
    const logs: string[] = [];
    const modManifest = () => JSON.parse(readFileSync(join(dir, "subline-mod.json"), "utf8"));
    const feed = (restartFor: unknown) => JSON.stringify({ format: 1, product: "subline", restartFor });
    const fetchOf = (...answers: Array<{ status: number; body?: string } | Error>) => {
        let i = 0;
        const calls: string[] = [];
        const impl = async (url: string) => {
            calls.push(url);
            const a = answers[Math.min(i++, answers.length - 1)]!;
            if (a instanceof Error) throw a;
            return { ok: a.status >= 200 && a.status < 300, status: a.status, text: async () => a.body ?? "" };
        };
        return { impl, calls };
    };
    const run = (over: Partial<Parameters<typeof stampRestartFor>[0]>) => stampRestartFor({
        modDir: dir, version: "0.2.24", feedUrl: "https://example.invalid/feed", log: m => logs.push(m), sleep: async () => { }, ...over
    });

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "subline-restartfor-"));
        writeFileSync(join(dir, "subline-mod.json"), JSON.stringify({ format: 1, product: "subline", buildId: "1f2e3d4c5b6a7980", restartFor: { stable: "0.0.1" } }));
        logs.length = 0;
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("a Canary fix on top of a live feed with a PTB entry: both, written into the mod manifest", async () => {
        const f = fetchOf({ status: 200, body: feed({ ptb: "0.2.23" }) });
        const out = await run({ channelsText: "canary-512345", fetchImpl: f.impl });
        expect(out).toEqual({ ptb: "0.2.23", canary: "0.2.24" });
        expect(modManifest().restartFor).toEqual({ ptb: "0.2.23", canary: "0.2.24" });
        expect(modManifest().buildId).toBe("1f2e3d4c5b6a7980");
    });

    it("every token the patch fix can pass is taken: a build number, or 'unknown' when Discord's page shows none", async () => {
        // The real token builder (scripts/patchFix.mjs buildTokens) into the real reader: a refused token stops the fix.
        const { buildTokens } = await import("../../scripts/patchFix.mjs");
        const tokens = buildTokens([{ channel: "stable", build: null }, { channel: "canary", build: 512345 }, { channel: "ptb", build: null }]).join(",");
        expect(tokens).toBe("canary-512345,ptb-unknown,stable-unknown");
        const out = await run({ channelsText: tokens, fetchImpl: fetchOf({ status: 404 }).impl });
        expect(out).toEqual({ stable: "0.2.24", ptb: "0.2.24", canary: "0.2.24" });
        expect(modManifest().restartFor).toEqual({ stable: "0.2.24", ptb: "0.2.24", canary: "0.2.24" });
    });
    it("a normal release on a feed without the field: no field at all (the stale one is removed)", async () => {
        const out = await run({ fetchImpl: fetchOf({ status: 200, body: feed(undefined) }).impl });
        expect(out).toEqual({});
        expect("restartFor" in modManifest()).toBe(false);
    });

    it("no release yet (404): nothing to carry, no warning", async () => {
        const out = await run({ channelsText: "stable", fetchImpl: fetchOf({ status: 404 }).impl });
        expect(out).toEqual({ stable: "0.2.24" });
        expect(logs.some(l => l.includes("WARNING"))).toBe(false);
    });

    it("the feed down (three failures): the release still goes out, carrying nothing, and says so", async () => {
        const f = fetchOf(new Error("ECONNRESET"), { status: 502 }, { status: 503 });
        const out = await run({ channelsText: "canary", fetchImpl: f.impl });
        expect(out).toEqual({ canary: "0.2.24" });
        expect(f.calls).toHaveLength(3);
        expect(logs.find(l => l.includes("WARNING"))).toContain("HTTP 503");
    });

    it("a base feed file instead of the network", async () => {
        const path = join(dir, "base.json");
        writeFileSync(path, feed({ canary: "0.2.23" }));
        const f = fetchOf({ status: 500 });
        expect(await run({ baseFeedPath: path, fetchImpl: f.impl })).toEqual({ canary: "0.2.23" });
        expect(f.calls).toEqual([]);
    });

    it("a channel nobody runs stops the release before anything is written", async () => {
        const before = readFileSync(join(dir, "subline-mod.json"), "utf8");
        await expect(run({ channelsText: "beta-1", fetchImpl: fetchOf({ status: 200, body: "{}" }).impl })).rejects.toThrow(/not a Discord channel/);
        expect(readFileSync(join(dir, "subline-mod.json"), "utf8")).toBe(before);
    });

    it("run twice with other channels: the second answer replaces the first", async () => {
        const f = fetchOf({ status: 200, body: feed(undefined) });
        await run({ channelsText: "canary", fetchImpl: f.impl });
        await run({ channelsText: "ptb", fetchImpl: f.impl });
        expect(modManifest().restartFor).toEqual({ ptb: "0.2.24" });
    });

    it("no mod manifest: stops (a release without its mod is not a release)", async () => {
        const empty = join(dir, "empty");
        mkdirSync(empty);
        await expect(stampRestartFor({ modDir: empty, version: "0.2.24", feedUrl: "x", fetchImpl: fetchOf({ status: 404 }).impl, log: () => { }, sleep: async () => { } })).rejects.toThrow();
    });
});

// ci/public/workflows is not in the release runner's checkout (testGate.mjs RELEASE_INSTALLER_EXCLUDE names the same gap).
describe.skipIf(!existsSync(join(__dirname, "..", "..", "ci", "public", "workflows")))("who passes channels", () => {
    const root = join(__dirname, "..", "..");
    const wf = (name: string) => readFileSync(join(root, "ci", "public", "workflows", name), "utf8");
    it("the patch fix names the failing builds; normal and compat releases only carry", () => {
        expect(wf("patch-fix.yml")).toContain('modRelease.mjs --out "$D" --restart-for "$TOKENS"');
        expect(wf("release-publish.yml")).not.toContain("--restart-for");
        expect(wf("compat-candidate.yml")).not.toContain("--restart-for");
    });
});

describe("modRelease.mjs writes the field before the zip and into the feed", () => {
    it("source order: stamp, then zip; the feed key added by withRestartFor", () => {
        const mod = readFileSync(join(__dirname, "..", "scripts", "modRelease.mjs"), "utf8");
        expect(mod.indexOf("await stampRestartFor({")).toBeGreaterThan(-1);
        expect(mod.indexOf("await stampRestartFor({")).toBeLessThan(mod.indexOf('execFileSync("zip"'));
        expect(mod).toContain("const manifest = withRestartFor(buildReleaseManifest({");
    });
});
