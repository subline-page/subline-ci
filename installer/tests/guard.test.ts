/**
 * THE GUARD (docs/guard-cases.md). Each test names its case number.
 *
 * The pure rules (guard.ts) first, then the helper end to end with the REAL
 * patcher on temp-directory Discord fixtures: only the clock, the process
 * table, the network and the notifier are seams.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installModBundle } from "../src/app/modInstall.js";
import { inspectModBundle } from "../src/bundle/bundle.js";
import type { Alert } from "../src/helper/alerts.js";
import {
    adoptionVerdict, advanceGuard, brokenForMs, buildGuardReport, emptyGuardMemory, GUARD_HEARTBEAT_MS, GUARD_MAX_PER_DAY,
    GUARD_MIN_GAP_MS, GUARD_RETRY_BASE_MS, GUARD_RETRY_MAX_MS, GUARD_USER_NOTICE_AFTER_MS, GUARD_USER_NOTICE_ENABLED,
    GUARD_USER_NOTICE_REPEAT_MS, GUARD_USER_NOTICE_TEXT, noteSent, overallState, parseGuardMemory, rememberSeen, reportKey,
    safeCode, sendDecision, userNoticeDue
} from "../src/helper/guard.js";
import type { GuardReport } from "../src/helper/guard.js";
import { hash16, installHashOf } from "../src/helper/guardPorts.js";
import { runHelperOnce } from "../src/helper/helper.js";
import type { GuardPorts, HelperPorts, HelperRunReport } from "../src/helper/helper.js";
import { helperStatePathFor, readHelperState, releaseHelperInstalls, seedHelperMemory, writeHelperState } from "../src/helper/state.js";
import type { DiscordInstall } from "../src/patcher/locate.js";
import { readMarker } from "../src/patcher/marker.js";
import { adoptPatch, patchInstall, unpatchInstall, verifyPatch } from "../src/patcher/patch.js";
import { err, ok } from "../src/patcher/result.js";
import type { Result } from "../src/patcher/result.js";
import { inspectInstall } from "../src/patcher/state.js";
import { buildStubAsar } from "../src/patcher/stub.js";
import { readDiscordVersion } from "../src/patcher/version.js";
import { verifyOnce } from "../src/verify/verify.js";
import { buildOriginalDiscordAsar, makeDiscordFixture, makeModBundleFixture } from "./fixture.js";
import type { Fixture, ModBundleFixture } from "./fixture.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);

/* ------------------------------------------------------------------------ *
 * The pure rules
 * ------------------------------------------------------------------------ */

describe("guard rules (guard.ts)", () => {
    const base = { stableId: "x", kind: "unpatched", released: false, seenBefore: false, seeded: true, sublineInUse: true, dormant: false };

    it("adopts only a NEW plain Discord while Subline is in use; every no is checked first (cases 15, 17, 18, 19, 20)", () => {
        expect(adoptionVerdict(base)).toEqual({ adopt: true });
        expect(adoptionVerdict({ ...base, dormant: true })).toEqual({ adopt: false, reason: "dormant" });
        expect(adoptionVerdict({ ...base, released: true })).toEqual({ adopt: false, reason: "released" });
        expect(adoptionVerdict({ ...base, kind: "patched-by-other" })).toEqual({ adopt: false, reason: "not-plain" });
        expect(adoptionVerdict({ ...base, kind: "broken" })).toEqual({ adopt: false, reason: "not-plain" });
        expect(adoptionVerdict({ ...base, seeded: false })).toEqual({ adopt: false, reason: "first-look" });
        expect(adoptionVerdict({ ...base, seenBefore: true })).toEqual({ adopt: false, reason: "seen-before" });
        expect(adoptionVerdict({ ...base, sublineInUse: false })).toEqual({ adopt: false, reason: "not-in-use" });
    });

    it("the computer is its worst Discord", () => {
        expect(overallState([])).toEqual({ state: "no-discord", why: null });
        expect(overallState([{ ch: "stable", ver: "1", st: "ok", why: null }, { ch: "ptb", ver: "1", st: "repaired", why: null }]).state).toBe("repaired");
        expect(overallState([{ ch: "stable", ver: "1", st: "waiting", why: "discord-running" }, { ch: "ptb", ver: "1", st: "repair-failed", why: "IO_ERROR" }]))
            .toEqual({ state: "repair-failed", why: "IO_ERROR" });
    });

    it("keeps when the computer broke, and clears it when Subline is back (case 2)", () => {
        const m = emptyGuardMemory();
        advanceGuard(m, { state: "repair-failed", why: "IO_ERROR", repairs: 0, appUpdatedTo: null }, T0);
        advanceGuard(m, { state: "repair-failed", why: "IO_ERROR", repairs: 0, appUpdatedTo: null }, T0 + 7 * HOUR);
        expect(m.brokenSince).toBe(T0);
        expect(m.since).toBe(T0);
        expect(brokenForMs(m, T0 + 7 * HOUR)).toBe(7 * HOUR);
        // A different reason is the same broken stretch.
        advanceGuard(m, { state: "waiting", why: "discord-running", repairs: 0, appUpdatedTo: null }, T0 + 8 * HOUR);
        expect(m.brokenSince).toBe(T0);
        advanceGuard(m, { state: "repaired", why: null, repairs: 1, appUpdatedTo: null }, T0 + 9 * HOUR);
        expect(m.brokenSince).toBeNull();
        expect(m.repairsUnsent).toBe(1);
    });

    it("never makes a negative duration when the clock goes back (case 13)", () => {
        const m = emptyGuardMemory();
        advanceGuard(m, { state: "repair-failed", why: "X", repairs: 0, appUpdatedTo: null }, T0 + DAY);
        // The clock jumps back a day.
        advanceGuard(m, { state: "repair-failed", why: "X", repairs: 0, appUpdatedTo: null }, T0);
        expect(m.brokenSince).toBe(T0);
        expect(brokenForMs(m, T0)).toBe(0);
        // A last send "in the future" counts as long ago: the report is not held back for a day.
        const s = emptyGuardMemory();
        s.lastSentAt = T0 + DAY;
        s.lastSentKey = "k";
        expect(sendDecision(s, "k", T0)).toEqual({ send: true, reason: "heartbeat" });
        // A retry time absurdly far ahead (a clock that jumped) does not block for ever.
        s.nextTryAt = T0 + 30 * DAY;
        expect(sendDecision(s, "k", T0).send).toBe(true);
    });

    it("sends on the first run, on a change, after a repair and once a day; never closer than 10 minutes (cases 31, 14)", () => {
        const m = emptyGuardMemory();
        expect(sendDecision(m, "a", T0)).toEqual({ send: true, reason: "first" });
        noteSent(m, "a", true, T0);
        expect(sendDecision(m, "a", T0 + HOUR)).toEqual({ send: false, reason: "nothing-new" });
        expect(sendDecision(m, "b", T0 + 60_000)).toEqual({ send: false, reason: "too-soon" });
        expect(sendDecision(m, "b", T0 + GUARD_MIN_GAP_MS)).toEqual({ send: true, reason: "changed" });
        m.repairsUnsent = 1;
        expect(sendDecision(m, "a", T0 + HOUR)).toEqual({ send: true, reason: "repaired" });
        m.repairsUnsent = 0;
        expect(sendDecision(m, "a", T0 + GUARD_HEARTBEAT_MS)).toEqual({ send: true, reason: "heartbeat" });
    });

    it("a flapping state sends at most one report per 10 minutes and 48 a day (case 31)", () => {
        const m = emptyGuardMemory();
        let sent = 0;
        const midnight = Date.UTC(2026, 11, 6);
        for (let i = 0; i < 24 * 60; i++) {
            const now = midnight + i * 60_000;
            const key = i % 2 === 0 ? "ok" : "repair-failed";
            const d = sendDecision(m, key, now);
            if (d.send) {
                sent++;
                noteSent(m, key, true, now);
            }
        }
        expect(sent).toBeLessThanOrEqual(GUARD_MAX_PER_DAY);
        expect(sent).toBeGreaterThan(0);
    });

    it("backs off after failed sends: 15 minutes, doubling, at most 6 hours; success clears it (case 14)", () => {
        const m = emptyGuardMemory();
        noteSent(m, "a", false, T0);
        expect(m.nextTryAt).toBe(T0 + GUARD_RETRY_BASE_MS);
        expect(sendDecision(m, "a", T0 + 60_000)).toEqual({ send: false, reason: "backoff" });
        expect(sendDecision(m, "a", T0 + GUARD_RETRY_BASE_MS)).toEqual({ send: true, reason: "retry" });
        noteSent(m, "a", false, T0 + GUARD_RETRY_BASE_MS);
        expect(m.nextTryAt).toBe(T0 + GUARD_RETRY_BASE_MS + 2 * GUARD_RETRY_BASE_MS);
        for (let i = 0; i < 20; i++) noteSent(m, "a", false, T0);
        expect(m.nextTryAt).toBe(T0 + GUARD_RETRY_MAX_MS);
        noteSent(m, "a", true, T0 + DAY);
        expect(m.failedSends).toBe(0);
        expect(m.nextTryAt).toBeNull();
        expect(m.lastSentKey).toBe("a");
    });

    it("the report carries short codes only: no path, no error text, no raw id (case 34)", () => {
        const m = emptyGuardMemory();
        m.state = "repair-failed";
        m.why = "IO_ERROR: /Users/alice/Library/x";
        const report = buildGuardReport({
            memory: m,
            inst: "not-a-hash",
            gid: "0123456789abcdef",
            platform: "darwin",
            appVersion: "0.2.15",
            discords: [{ ch: "stable", ver: "0.0.425 /Users/alice", st: "repair-failed", why: "EACCES /Users/alice/Discord.app" }],
            copy: false
        });
        expect(report.inst).toBeNull();
        expect(JSON.stringify(report)).not.toContain("alice");
        expect(report.discords[0]!.ver).toBeNull();
        expect(safeCode("")).toBe("unknown");
        expect(safeCode("IO_ERROR:ENOSPC")).toBe("IO_ERROR:ENOSPC");
        expect(safeCode("IO_ERROR: /Users/alice/x")).toBe("IO_ERROR");
        expect(safeCode("/Users/alice/x")).toBe("unknown");
    });

    it("the install id is scrambled exactly as the relay keys it (sha256 of free_<id>, 16 hex)", () => {
        const id = "0123456789abcdef0123456789abcdef";
        expect(installHashOf(id)).toBe(createHash("sha256").update(`free_${id}`).digest("hex").slice(0, 16));
        expect(installHashOf("short")).toBeNull();
        expect(installHashOf(null)).toBeNull();
        expect(hash16("x")).toMatch(/^[0-9a-f]{16}$/);
    });

    it("the user notice is OFF by default, and when on: only a failed repair, after 6 hours, once a day (cases 2, 32)", () => {
        expect(GUARD_USER_NOTICE_ENABLED).toBe(false);
        const m = emptyGuardMemory();
        advanceGuard(m, { state: "repair-failed", why: "X", repairs: 0, appUpdatedTo: null }, T0);
        expect(userNoticeDue(m, T0 + 7 * HOUR)).toBe(false);
        expect(userNoticeDue(m, T0 + 5 * HOUR, true)).toBe(false);
        expect(userNoticeDue(m, T0 + GUARD_USER_NOTICE_AFTER_MS, true)).toBe(true);
        m.noticeAt = T0 + GUARD_USER_NOTICE_AFTER_MS;
        expect(userNoticeDue(m, T0 + GUARD_USER_NOTICE_AFTER_MS + HOUR, true)).toBe(false);
        expect(userNoticeDue(m, T0 + GUARD_USER_NOTICE_AFTER_MS + GUARD_USER_NOTICE_REPEAT_MS, true)).toBe(true);
        // Waiting on a running Discord is the restart window's job, not this notice.
        const w = emptyGuardMemory();
        advanceGuard(w, { state: "waiting", why: "discord-running", repairs: 0, appUpdatedTo: null }, T0);
        expect(userNoticeDue(w, T0 + DAY, true)).toBe(false);
        // The text has no quote characters (the Windows notifier replaces them).
        for (const text of Object.values(GUARD_USER_NOTICE_TEXT)) expect(text).not.toMatch(/["'’]/);
    });

    it("reads any junk on disk as an empty memory", () => {
        expect(parseGuardMemory(null)).toEqual(emptyGuardMemory());
        expect(parseGuardMemory({ seen: [1, "a", "a"], state: "nonsense", guardId: "xyz", sentToday: -3 })).toEqual({ ...emptyGuardMemory(), seen: ["a"] });
        const m = emptyGuardMemory();
        rememberSeen(m, Array.from({ length: 40 }, (_, i) => `id${i}`));
        expect(m.seen).toHaveLength(32);
        expect(m.seen.at(-1)).toBe("id39");
    });

    it("the report key ignores the order of Discords", () => {
        const a = { ch: "stable" as const, ver: "1", st: "ok" as const, why: null };
        const b = { ch: "ptb" as const, ver: "2", st: "ok" as const, why: null };
        expect(reportKey("ok", null, [a, b])).toBe(reportKey("ok", null, [b, a]));
    });
});

/* ------------------------------------------------------------------------ *
 * The helper, end to end
 * ------------------------------------------------------------------------ */

const PRODUCT_VERSION = "0.2.15";
const START = Date.now() + DAY;
const FAST_SETTLE = { quietMs: 1_000, confirmMs: 100, pollMs: 200, maxWaitMs: 2_000 };
const NO_FEED_GAP = { updateIntervalMs: 6 * HOUR };

interface Harness {
    ports: HelperPorts;
    guard: GuardPorts;
    stable: Fixture;
    extra: Fixture[];
    installs: DiscordInstall[];
    shipped: ModBundleFixture;
    productDir: string;
    runtimeDir: string;
    reports: GuardReport[];
    notifications: Alert[];
    relayUp: boolean;
    appPresent: boolean | null;
    discordOpen: boolean;
    platform: NodeJS.Platform;
    clock: number;
    run(): Promise<HelperRunReport>;
    addDiscord(appName: string, branch: DiscordInstall["branch"], options?: { stubLoaderPath?: string; withBackup?: boolean }): Fixture;
    cleanup(): void;
}

function makeHarness(): Harness {
    const root = mkdtempSync(join(tmpdir(), "subline-guard-"));
    const stable = makeDiscordFixture();
    const shipped = makeModBundleFixture();
    const productDir = join(root, "Subline");
    const runtimeDir = join(productDir, "mod");
    mkdirSync(productDir, { recursive: true });
    const installed = installModBundle({ sourceDir: shipped.dir, destDir: runtimeDir });
    if (!installed.ok) throw new Error(installed.error.message);

    const h = {
        stable, extra: [] as Fixture[], installs: [stable.install], shipped, productDir, runtimeDir,
        reports: [] as GuardReport[], notifications: [] as Alert[], relayUp: true, appPresent: true as boolean | null,
        discordOpen: false, platform: "darwin" as NodeJS.Platform, clock: START
    } as Harness;
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    h.guard = {
        send: async report => {
            if (!h.relayUp) return false;
            h.reports.push(report);
            return true;
        },
        installHash: () => "00112233aabbccdd",
        randomId: () => "f".repeat(32),
        hash16,
        appPresent: () => h.appPresent,
        runningFromCopy: () => false
    };
    h.ports = {
        get platform() { return h.platform; },
        productVersion: PRODUCT_VERSION,
        log,
        now: () => h.clock,
        sleep: async ms => { h.clock += ms; },
        productDir,
        modBundleDir: runtimeDir,
        locate: () => (h.installs.length === 0 ? err("DISCORD_NOT_FOUND", "No Discord installation was found.") : ok([...h.installs])),
        inspect: install => inspectInstall(install),
        readMarker: path => readMarker(path),
        readDiscordVersion: install => readDiscordVersion(install),
        verifyPatch: (install, expected) => verifyPatch(install, expected),
        patch: (install, options) => patchInstall(install, { modBundleDir: options.modBundleDir, productVersion: PRODUCT_VERSION }),
        adopt: (install, options) => adoptPatch(install, { modBundleDir: options.modBundleDir, productVersion: PRODUCT_VERSION }),
        unpatch: install => unpatchInstall(install),
        inspectBundle: dir => inspectModBundle(dir),
        installBundle: sourceDir => installModBundle({ sourceDir, destDir: runtimeDir }),
        discordRunning: async () => h.discordOpen,
        mtimeOf: () => START - 10 * 60_000,
        readState: () => readHelperState(helperStatePathFor(productDir)),
        writeState: state => writeHelperState(helperStatePathFor(productDir), state),
        releaseManifestUrl: "https://github.com/subline/subline/releases/latest/download/subline-release.json",
        fetchText: async () => err("NETWORK_ERROR", "offline"),
        fetchBinary: async () => err("NETWORK_ERROR", "offline"),
        unpack: async () => err("MOD_BUNDLE_INVALID", "none"),
        discardUnpacked: () => undefined,
        verifyBeacon: options => verifyOnce({ ...options, beaconPath: join(productDir, "status.json") }),
        notify: async alert => { h.notifications.push(alert); },
        guard: h.guard
    };
    h.run = () => runHelperOnce(h.ports, { settle: FAST_SETTLE, ...NO_FEED_GAP });
    h.addDiscord = (appName, branch, options = {}) => {
        const fx = makeDiscordFixture({ appName, ...options });
        fx.install = { ...fx.install, branch };
        h.extra.push(fx);
        h.installs.push(fx.install);
        return fx;
    };
    h.cleanup = () => {
        stable.cleanup();
        for (const fx of h.extra) fx.cleanup();
        shipped.cleanup();
        rmSync(root, { recursive: true, force: true });
    };
    return h;
}

/** Subline installed into Stable, as the installer leaves it (patch + seeded memory). */
function installSubline(h: Harness): void {
    const patched = patchInstall(h.stable.install, { modBundleDir: h.runtimeDir, productVersion: PRODUCT_VERSION });
    if (!patched.ok) throw new Error(patched.error.message);
    seedHelperMemory(h.productDir, h.stable.install.stableId, { discordVersion: patched.value.discordVersion, buildId: patched.value.pluginBuildId, patchedAt: h.clock });
}

/** A Discord update: Discord's own app.asar back, no backup, no marker. */
function discordUpdate(install: DiscordInstall, version: string): void {
    writeFileSync(install.asarPath, buildOriginalDiscordAsar(version));
    if (existsSync(install.backupPath)) unlinkSync(install.backupPath);
    const marker = join(install.resourcesPath, "subline-patch.json");
    if (existsSync(marker)) unlinkSync(marker);
    writeFileSync(install.buildInfoPath, JSON.stringify({ releaseChannel: "stable", version }), "utf8");
}

const kindOf = (install: DiscordInstall): string => {
    const s = inspectInstall(install);
    return s.ok ? s.value.kind : s.error.code;
};

describe("the guard in the helper run", () => {
    let h: Harness;
    beforeEach(() => {
        h = makeHarness();
        installSubline(h);
    });
    afterEach(() => h.cleanup());

    it("reports ok on the first run, and nothing again until something changes or a day passes", async () => {
        await h.run();
        expect(h.reports).toHaveLength(1);
        expect(h.reports[0]).toMatchObject({ format: 1, inst: "00112233aabbccdd", os: "mac", app: "0.2.15", state: "ok", discords: [{ ch: "stable", st: "ok" }] });
        expect(h.reports[0]!.gid).toBe(hash16("f".repeat(32)));
        h.clock += HOUR;
        await h.run();
        expect(h.reports).toHaveLength(1);
        h.clock += DAY;
        await h.run();
        expect(h.reports).toHaveLength(2);
    });

    it("case 15: a channel installed AFTER Subline gets Subline, and the report says it was adopted", async () => {
        await h.run();
        const ptb = h.addDiscord("Discord PTB.app", "ptb");
        expect(kindOf(ptb.install)).toBe("unpatched");
        h.clock += HOUR;
        const report = await h.run();
        expect(kindOf(ptb.install)).toBe("patched-by-us");
        expect(report.repatched).toContain(ptb.install.rootPath);
        const last = h.reports.at(-1)!;
        expect(last.discords.find(d => d.ch === "ptb")).toMatchObject({ st: "repaired", adopted: true });
        // From now on it is Subline's: a Discord update there is repaired too.
        discordUpdate(ptb.install, "0.0.200");
        h.clock += HOUR;
        await h.run();
        expect(kindOf(ptb.install)).toBe("patched-by-us");
    });

    it("case 17: a channel that was there at the first look and is not Subline's is never adopted", async () => {
        const canary = h.addDiscord("Discord Canary.app", "canary");
        for (let i = 0; i < 3; i++) {
            await h.run();
            h.clock += HOUR;
        }
        expect(kindOf(canary.install)).toBe("unpatched");
        expect(h.reports.at(-1)!.discords.map(d => d.ch)).toEqual(["stable"]);
    });

    it("case 17 (lost memory): a helper with no memory looks first and adopts nothing that run", async () => {
        const canary = h.addDiscord("Discord Canary.app", "canary");
        // An old helper's memory: no guard section at all.
        const state = readHelperState(helperStatePathFor(h.productDir));
        state.guard = emptyGuardMemory();
        writeHelperState(helperStatePathFor(h.productDir), state);
        await h.run();
        expect(kindOf(canary.install)).toBe("unpatched");
    });

    it("case 18: a new Discord that carries another client mod is never adopted", async () => {
        await h.run();
        const other = h.addDiscord("Discord PTB.app", "ptb", { stubLoaderPath: "/Users/someone/Library/Application Support/Vencord/dist/patcher.js", withBackup: true });
        const before = kindOf(other.install);
        expect(before).toBe("patched-by-other");
        h.clock += HOUR;
        const report = await h.run();
        expect(kindOf(other.install)).toBe("patched-by-other");
        expect(report.repatched).toEqual([]);
        expect(readMarker(other.install.resourcesPath)).toEqual(ok(null));
    });

    it("case 19: a Discord Uninstall released is never repaired or adopted", async () => {
        await h.run();
        const ptb = h.addDiscord("Discord PTB.app", "ptb");
        releaseHelperInstalls(h.productDir, [ptb.install.stableId]);
        h.clock += HOUR;
        await h.run();
        expect(kindOf(ptb.install)).toBe("unpatched");
    });

    it("case 16: Discord reinstalled at the same place is put back (memory), and reported as repaired", async () => {
        await h.run();
        discordUpdate(h.stable.install, "0.0.426");
        h.clock += HOUR;
        await h.run();
        expect(kindOf(h.stable.install)).toBe("patched-by-us");
        expect(h.reports.at(-1)).toMatchObject({ state: "repaired", repairs: 1 });
        h.clock += HOUR;
        await h.run();
        expect(h.reports.at(-1)).toMatchObject({ state: "ok" });
    });

    it("case 20: the user moved Subline.app to the Trash: the guard copy changes nothing and says dormant once", async () => {
        await h.run();
        h.appPresent = false;
        discordUpdate(h.stable.install, "0.0.426");
        const ptb = h.addDiscord("Discord PTB.app", "ptb");
        h.clock += HOUR;
        const report = await h.run();
        expect(report.repatched).toEqual([]);
        expect(kindOf(h.stable.install)).toBe("unpatched");
        expect(kindOf(ptb.install)).toBe("unpatched");
        expect(h.reports.at(-1)).toMatchObject({ state: "dormant", discords: [] });
        const count = h.reports.length;
        h.clock += HOUR;
        await h.run();
        expect(h.reports).toHaveLength(count);
    });

    it("case 21: Discord uninstalled is no-discord, not broken; reinstalled later, it is Subline's again", async () => {
        await h.run();
        const saved = h.installs;
        h.installs = [];
        h.clock += HOUR;
        await h.run();
        expect(h.reports.at(-1)).toMatchObject({ state: "no-discord", brokenSince: null });
        h.installs = saved;
        discordUpdate(h.stable.install, "0.0.430");
        h.clock += HOUR;
        await h.run();
        expect(kindOf(h.stable.install)).toBe("patched-by-us");
    });

    const failWith = (code: "IO_ERROR" | "READ_ONLY_VOLUME" | "PERMISSION_DENIED" | "NOT_WRITABLE", cause?: string) => {
        h.ports.patch = () => err(code, "the write failed", cause === undefined ? {} : { cause });
    };

    it("case 6: disk full: Discord still starts, the report says IO_ERROR:ENOSPC, and keeps the start of the break", async () => {
        await h.run();
        discordUpdate(h.stable.install, "0.0.426");
        failWith("IO_ERROR", "Error: ENOSPC: no space left on device, write");
        h.clock += HOUR;
        await h.run();
        expect(kindOf(h.stable.install)).toBe("unpatched");
        const last = h.reports.at(-1)!;
        expect(last).toMatchObject({ state: "repair-failed", why: "IO_ERROR:ENOSPC", discords: [{ st: "repair-failed", why: "IO_ERROR:ENOSPC" }] });
        const brokeAt = last.brokenSince;
        expect(brokeAt).toBe(h.clock);
        h.clock += 7 * HOUR;
        await h.run();
        expect(readHelperState(helperStatePathFor(h.productDir)).guard.brokenSince).toBe(brokeAt);
    });

    it.each([["READ_ONLY_VOLUME"], ["NOT_WRITABLE"], ["PERMISSION_DENIED"]] as const)("cases 7 and 8: %s is reported with its code", async code => {
        await h.run();
        discordUpdate(h.stable.install, "0.0.426");
        failWith(code);
        h.clock += HOUR;
        await h.run();
        expect(h.reports.at(-1)).toMatchObject({ state: "repair-failed", why: code });
    });

    it("case 2: a repair that keeps failing for 6 hours shows NO user notice while the flag is off", async () => {
        await h.run();
        discordUpdate(h.stable.install, "0.0.426");
        failWith("IO_ERROR");
        for (let i = 0; i < 10; i++) {
            h.clock += HOUR;
            await h.run();
        }
        expect(h.notifications.some(n => n.code === "guard-stuck")).toBe(false);
    });

    it("case 32: with the notice on (owner approval), it shows once after 6 hours, not again that day", async () => {
        h.guard.noticeEnabled = true;
        await h.run();
        discordUpdate(h.stable.install, "0.0.426");
        failWith("IO_ERROR");
        for (let i = 0; i < 12; i++) {
            h.clock += HOUR;
            await h.run();
        }
        const shown = h.notifications.filter(n => n.code === "guard-stuck");
        expect(shown).toHaveLength(1);
        expect(shown[0]!.message).toBe(GUARD_USER_NOTICE_TEXT.mac);
    });

    it("case 10: the mod folder is gone and the feed is down: Discord still starts, the guard reports bundle-missing", async () => {
        await h.run();
        rmSync(h.runtimeDir, { recursive: true, force: true });
        h.clock += HOUR;
        await h.run();
        expect(h.reports.at(-1)).toMatchObject({ state: "repair-failed", why: "bundle-missing" });
        // The stub fails open: Discord's install is not broken.
        expect(kindOf(h.stable.install)).toBe("patched-by-us");
    });

    it("case 14: relay down: the repair happens offline, the report waits and is sent once the relay is back", async () => {
        await h.run();
        h.relayUp = false;
        discordUpdate(h.stable.install, "0.0.426");
        h.clock += HOUR;
        await h.run();
        expect(kindOf(h.stable.install)).toBe("patched-by-us");
        const before = h.reports.length;
        h.relayUp = true;
        h.clock += 60_000;
        await h.run();
        expect(h.reports).toHaveLength(before);
        h.clock += GUARD_RETRY_BASE_MS;
        await h.run();
        expect(h.reports).toHaveLength(before + 1);
        expect(h.reports.at(-1)!.repairs).toBe(1);
    });

    it("case 5: two channels: one failing never hides the other", async () => {
        await h.run();
        const ptb = h.addDiscord("Discord PTB.app", "ptb");
        h.clock += HOUR;
        await h.run();
        discordUpdate(ptb.install, "0.0.201");
        const real = h.ports.patch;
        h.ports.patch = (install, options) => install.stableId === ptb.install.stableId ? err("READ_ONLY_VOLUME", "read-only") : real(install, options);
        h.clock += HOUR;
        await h.run();
        const last = h.reports.at(-1)!;
        expect(last.state).toBe("repair-failed");
        expect(last.discords.find(d => d.ch === "stable")).toMatchObject({ st: "ok" });
        expect(last.discords.find(d => d.ch === "ptb")).toMatchObject({ st: "repair-failed", why: "READ_ONLY_VOLUME" });
    });

    it("case 4: Windows, Discord open: the repair waits and the report says waiting", async () => {
        h.platform = "win32";
        await h.run();
        discordUpdate(h.stable.install, "1.0.9300");
        h.discordOpen = true;
        h.clock += HOUR;
        await h.run();
        expect(h.reports.at(-1)).toMatchObject({ os: "win", state: "waiting", why: "discord-running" });
    });

    it("case 34: no install id: the report carries the guard's own id only", async () => {
        h.guard.installHash = () => null;
        await h.run();
        expect(h.reports[0]!.inst).toBeNull();
        expect(h.reports[0]!.gid).toMatch(/^[0-9a-f]{16}$/);
    });

    it("a helper with no guard ports (an older test, a dev run) adopts nothing", async () => {
        delete (h.ports as { guard?: GuardPorts }).guard;
        await h.run();
        const ptb = h.addDiscord("Discord PTB.app", "ptb");
        h.clock += HOUR;
        await h.run();
        expect(kindOf(ptb.install)).toBe("unpatched");
    });
});

/* Keep `Result` and `buildStubAsar` used for type-only helpers above. */
void (null as unknown as Result<true>);
void buildStubAsar;
