/**
 * FIELD BUG 2026-12-11 (owner's Mac): a new Subline.app shipped a new
 * patcher.js under the same build id. Every "same build, skip" decision
 * compared build ids, so the installed patcher.js stayed the old one, which
 * Discord's desktop_core loader ran: it threw and Discord started without
 * Subline. These tests pin that the bundle's BYTES decide, everywhere a
 * shipped bundle is compared with an installed one: the shared rule
 * (sameBundleContent), the installer's relaunch identity (bundleContentId)
 * and the helper's sync of the app's own mod (syncShippedBundle).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installModBundle } from "../src/app/modInstall.js";
import { bundleContentIdOf, inspectModBundle, sameBundleBytes } from "../src/bundle/bundle.js";
import { bundleContentId, sameBundleContent, sha256File } from "../src/bundle/spec.js";
import { shouldRelaunchForNewerBundle } from "../src/app/relaunch.js";
import { runHelperOnce } from "../src/helper/helper.js";
import type { HelperPorts, HelperRunReport } from "../src/helper/helper.js";
import { helperStatePathFor, readHelperState, writeHelperState } from "../src/helper/state.js";
import type { Alert } from "../src/helper/alerts.js";
import { readMarker } from "../src/patcher/marker.js";
import { adoptPatch, patchInstall, verifyPatch } from "../src/patcher/patch.js";
import { err, ok } from "../src/patcher/result.js";
import { inspectInstall } from "../src/patcher/state.js";
import { readDiscordVersion } from "../src/patcher/version.js";
import { verifyOnce } from "../src/verify/verify.js";
import { makeDiscordFixture, makeModBundleFixture } from "./fixture.js";
import type { Fixture, ModBundleFixture } from "./fixture.js";

/** A new patcher.js, the same build id: what the desktop_core rewrite did. */
function changePatcherKeepBuildId(bundle: ModBundleFixture, text = "\n/* desktop_core entry mode */\n"): void {
    writeFileSync(join(bundle.dir, "patcher.js"), readFileSync(join(bundle.dir, "patcher.js"), "utf8") + text);
    bundle.restamp();
}

const fixtures: ModBundleFixture[] = [];
function bundle(options: Parameters<typeof makeModBundleFixture>[0] = {}): ModBundleFixture {
    const made = makeModBundleFixture(options);
    fixtures.push(made);
    return made;
}

afterEach(() => {
    for (const made of fixtures.splice(0)) made.cleanup();
});

describe("sameBundleContent: the bytes decide, never the build id alone", () => {
    it("two bundles with the same files are the same", () => {
        const a = bundle();
        const b = bundle();
        const ia = inspectModBundle(a.dir);
        const ib = inspectModBundle(b.dir);
        if (!ia.ok || !ib.ok) throw new Error("fixtures did not inspect");
        expect(sameBundleBytes(ia.value, ib.value)).toBe(true);
        expect(bundleContentIdOf(ia.value)).toBe(bundleContentIdOf(ib.value));
    });

    it("another patcher.js under the same build id is a different bundle", () => {
        const a = bundle();
        const b = bundle();
        changePatcherKeepBuildId(b);
        const ia = inspectModBundle(a.dir);
        const ib = inspectModBundle(b.dir);
        if (!ia.ok || !ib.ok) throw new Error("fixtures did not inspect");
        expect(ia.value.buildId).toBe(ib.value.buildId);
        expect(sameBundleBytes(ia.value, ib.value)).toBe(false);
        expect(bundleContentIdOf(ia.value)).not.toBe(bundleContentIdOf(ib.value));
        // The installer's relaunch check now sees the new app.
        expect(shouldRelaunchForNewerBundle(bundleContentIdOf(ia.value), bundleContentIdOf(ib.value))).toBe(true);
    });

    it("every input class: entry added, entry removed, size only, digest only, other build id", () => {
        const base = { buildId: "1f2e3d4c5b6a7980", entries: { "patcher.js": { bytes: 10, sha256: "a".repeat(64) } } };
        expect(sameBundleContent(base, { ...base })).toBe(true);
        expect(sameBundleContent(base, { ...base, entries: { ...base.entries, "preload.js": { bytes: 1, sha256: "b".repeat(64) } } })).toBe(false);
        expect(sameBundleContent({ ...base, entries: { ...base.entries, "x.js": { bytes: 1, sha256: "c".repeat(64) } } }, base)).toBe(false);
        expect(sameBundleContent(base, { ...base, entries: { "patcher.js": { bytes: 11, sha256: "a".repeat(64) } } })).toBe(false);
        expect(sameBundleContent(base, { ...base, entries: { "patcher.js": { bytes: 10, sha256: "d".repeat(64) } } })).toBe(false);
        expect(sameBundleContent(base, { ...base, buildId: "0000000000000000" })).toBe(false);
        expect(sameBundleContent(base, null)).toBe(false);
        expect(bundleContentId(base)).toMatch(/^1f2e3d4c5b6a7980:[0-9a-f]{16}$/);
    });
});

/* ------------------------------------------------------------------------ *
 * The helper: the mod inside the app replaces the installed one.
 * ------------------------------------------------------------------------ */

const START = Date.now() + 24 * 60 * 60 * 1000;

interface Rig {
    ports: HelperPorts;
    fixture: Fixture;
    /** The mod inside the app the helper runs from. */
    app: ModBundleFixture;
    runtimeDir: string;
    logged: Array<{ event: string; fields: Record<string, unknown> }>;
    notifications: Alert[];
    discordOpen: boolean;
    run(): Promise<HelperRunReport>;
    cleanup(): void;
}

function makeRig(options: { patched?: boolean } = {}): Rig {
    const root = mkdtempSync(join(tmpdir(), "subline-shipped-"));
    const fixture = makeDiscordFixture();
    const app = makeModBundleFixture();
    const productDir = join(root, "Subline");
    const runtimeDir = join(productDir, "mod");
    mkdirSync(productDir, { recursive: true });
    const installed = installModBundle({ sourceDir: app.dir, destDir: runtimeDir });
    if (!installed.ok) throw new Error(installed.error.message);
    if (options.patched !== false) {
        const patched = patchInstall(fixture.install, { modBundleDir: runtimeDir, productVersion: "0.1.0" });
        if (!patched.ok) throw new Error(patched.error.message);
    }
    const rig: Partial<Rig> = { fixture, app, runtimeDir, logged: [], notifications: [], discordOpen: false };
    const record = (event: string, fields: Record<string, unknown> = {}) => rig.logged?.push({ event, fields });
    const ports: HelperPorts = {
        platform: "darwin",
        productVersion: "0.1.0",
        log: { info: record, warn: record, error: record },
        now: () => START,
        sleep: async () => undefined,
        productDir,
        modBundleDir: runtimeDir,
        shippedBundleDir: app.dir,
        locate: () => ok([fixture.install]),
        inspect: install => inspectInstall(install),
        readMarker: resourcesPath => readMarker(resourcesPath),
        readDiscordVersion: install => readDiscordVersion(install),
        verifyPatch: (install, expected) => verifyPatch(install, expected),
        patch: (install, o) => patchInstall(install, { modBundleDir: o.modBundleDir, productVersion: "0.1.0" }),
        adopt: (install, o) => adoptPatch(install, { modBundleDir: o.modBundleDir, productVersion: "0.1.0" }),
        inspectBundle: dir => inspectModBundle(dir),
        installBundle: sourceDir => installModBundle({ sourceDir, destDir: runtimeDir }),
        discordRunning: async () => rig.discordOpen ?? false,
        mtimeOf: () => START - 10 * 60_000,
        readState: () => readHelperState(helperStatePathFor(productDir)),
        writeState: state => writeHelperState(helperStatePathFor(productDir), state),
        releaseManifestUrl: null,
        fetchText: async () => err("NETWORK_ERROR", "no feed in this test"),
        fetchBinary: async () => err("NETWORK_ERROR", "no feed in this test"),
        unpack: async () => err("MOD_BUNDLE_INVALID", "no feed in this test"),
        discardUnpacked: () => undefined,
        verifyBeacon: o => verifyOnce({ ...o, beaconPath: join(productDir, "status.json") }),
        notify: async alert => { rig.notifications?.push(alert); }
    };
    rig.ports = ports;
    rig.run = () => runHelperOnce(ports, { settle: { quietMs: 1_000, confirmMs: 100, pollMs: 200, maxWaitMs: 2_000 } });
    rig.cleanup = () => {
        fixture.cleanup();
        app.cleanup();
        rmSync(root, { recursive: true, force: true });
    };
    return rig as Rig;
}

const installedPatcher = (r: Rig) => sha256File(join(r.runtimeDir, "patcher.js"));
const appPatcher = (r: Rig) => sha256File(join(r.app.dir, "patcher.js"));
const outcome = (r: Rig, name: string) => r.logged.some(line => line.event === "helper.scan" && line.fields.outcome === name);

describe("the helper: the mod inside the app replaces the installed one when the bytes differ", () => {
    let r: Rig;
    beforeEach(() => { r = makeRig(); });
    afterEach(() => r.cleanup());

    it("THE FIELD BUG: the same build id, another patcher.js: the installed patcher.js becomes the app's", async () => {
        const before = installedPatcher(r);
        changePatcherKeepBuildId(r.app);
        expect(appPatcher(r)).not.toBe(before);

        await r.run();

        expect(installedPatcher(r)).toBe(appPatcher(r));
        expect(outcome(r, "shipped-installed")).toBe(true);
        // Still a usable bundle with the same build id, and Discord's patch still verifies.
        const now = inspectModBundle(r.runtimeDir);
        expect(now.ok && now.value.buildId).toBe(r.app.buildId);
        expect(verifyPatch(r.fixture.install, { loaderPath: join(r.runtimeDir, "patcher.js"), buildId: r.app.buildId }).ok).toBe(true);
        // The same version swaps silently: no restart notice.
        expect(r.notifications).toHaveLength(0);
    });

    it("the same bytes: nothing is copied, nothing is logged as a change", async () => {
        const marker = join(r.runtimeDir, "untouched");
        writeFileSync(marker, "x");
        await r.run();
        expect(existsSync(marker)).toBe(true);
        expect(outcome(r, "shipped-installed")).toBe(false);
    });

    it("an app mod of a LOWER version (the feed moved this machine forward) is left alone", async () => {
        r.app.rebuild({ buildId: "0aaaaaaaaaaaaaaa", pluginVersion: "0.0.9" });
        const before = installedPatcher(r);
        await r.run();
        expect(installedPatcher(r)).toBe(before);
        expect(outcome(r, "shipped-older")).toBe(true);
        expect(outcome(r, "shipped-installed")).toBe(false);
    });

    it("an unusable app mod (a file not matching its digest) is never installed", async () => {
        writeFileSync(join(r.app.dir, "patcher.js"), readFileSync(join(r.app.dir, "patcher.js"), "utf8") + "/* tampered */");
        const before = installedPatcher(r);
        await r.run();
        expect(installedPatcher(r)).toBe(before);
        expect(outcome(r, "shipped-unusable")).toBe(true);
    });

    it("a newer app mod under a running Discord: installed, re-patched, and Discord is asked to restart", async () => {
        r.app.rebuild({ buildId: "2bbbbbbbbbbbbbbb", pluginVersion: "0.2.0" });
        r.discordOpen = true;
        await r.run();
        expect(installedPatcher(r)).toBe(appPatcher(r));
        const marker = readMarker(r.fixture.install.resourcesPath);
        expect(marker.ok && marker.value?.pluginBuildId).toBe("2bbbbbbbbbbbbbbb");
        expect(r.notifications.some(alert => alert.code === "restart-required")).toBe(true);
    });

    it("the installed mod is gone: the app's mod puts it back", async () => {
        rmSync(r.runtimeDir, { recursive: true, force: true });
        await r.run();
        expect(installedPatcher(r)).toBe(appPatcher(r));
        expect(outcome(r, "shipped-installed")).toBe(true);
    });

    it("no app mod to read (a dev run): nothing changes", async () => {
        changePatcherKeepBuildId(r.app);
        const before = installedPatcher(r);
        r.ports.shippedBundleDir = null;
        await r.run();
        expect(installedPatcher(r)).toBe(before);
    });
});

describe("the helper never sets Subline up where it was not", () => {
    it("no installed mod and no Discord of ours: the app's mod is not installed", async () => {
        const r = makeRig({ patched: false });
        try {
            rmSync(r.runtimeDir, { recursive: true, force: true });
            await r.run();
            expect(existsSync(r.runtimeDir)).toBe(false);
        } finally {
            r.cleanup();
        }
    });
});
