/**
 * The app updating itself (helper/appUpdate.ts, 0.2.15), worst cases first:
 * a half download, a wrong byte, a wrong signer, no notarization, an app that
 * does not start, no write permission, a Subline window open, a full disk, a
 * rename that fails half way (rollback), and a rollback that fails too. The
 * swap runs on a real folder tree, so "the old app is still there" is a fact
 * read from disk, not from a fake.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppRelease, AppUpdateContext, AppUpdateMemory, AppUpdatePorts, MacAppIdentity, WindowsHandOffResult, WindowsSignature } from "../src/helper/appUpdate.js";
import {
    APP_RETRY_BASE_MS, APP_RETRY_BROKEN_MS, APP_UPDATE_COPY, appDownloadFor, appRetryDelayMs, emptyAppUpdateMemory, HANDOFF_LOST_MS,
    judgeWindowsSignature, MAC_BUNDLE_ID, MAC_TEAM_ID, parseAppRelease, parseAppUpdateMemory, parseHandOffResult, PREVIOUS_KEEP_MS,
    previousPathFor, psQuote, renderWindowsUpdateScript, runAppUpdate
} from "../src/helper/appUpdate.js";
import {
    downloadToFile, installedAppPathFor, isSublineWindowLine, parseCodesignDisplay, spctlAccepts, writeSelfCheck
} from "../src/helper/appUpdatePorts.js";
import { assertTrustedUrl, parseReleaseManifest, RELEASE_MANIFEST_FORMAT } from "../src/helper/release.js";
import { parseHelperState } from "../src/helper/state.js";
import { isIdleRun } from "../src/helper/quiet.js";
import type { Result } from "../src/patcher/result.js";
import { err, ok } from "../src/patcher/result.js";

const trusted = (url: string) => assertTrustedUrl(url, "test").ok;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const URL_BASE = "https://github.com/subline-page/subline/releases/download/v0.2.16";

const DMG_BYTES = new TextEncoder().encode("a notarized disk image, honestly");

function appRelease(version = "0.2.16", bytes: Uint8Array = DMG_BYTES): AppRelease {
    const d = (name: string) => ({ name, url: `${URL_BASE}/${name}`, bytes: bytes.byteLength, sha256: sha(bytes) });
    return {
        version,
        mac: { arm64: d(`Subline-${version}-arm64.dmg`), x64: d(`Subline-${version}-x64.dmg`) },
        win: { x64: d(`Subline-Setup-${version}.exe`) }
    };
}

/* ------------------------------------------------------------------------ *
 * A Mac on disk, with every port a dial
 * ------------------------------------------------------------------------ */

interface Dials {
    windowOpen: boolean | null;
    /** Open a window when the download finishes (it opened during the download). */
    windowOpensDuringDownload: boolean;
    writable: boolean;
    freeBytes: number | null;
    /** What the download writes. */
    served: Uint8Array;
    downloadError: Result<never> | null;
    teamId: string | null;
    bundleId: string | null;
    notarized: boolean;
    /** The version inside the image (Info.plist), and what --self-check writes. */
    imageVersion: string;
    selfCheck: Result<string> | null;
    temporary: string | null;
    /** Make the n-th rename fail (1-based, counted over the whole run). */
    failRename: number[];
    /** inspectMacApp fails for the path at the app's final place (the post-swap re-check). */
    failRecheck: boolean;
    signature: WindowsSignature;
    handOffResult: WindowsHandOffResult | null;
}

interface Mac {
    root: string;
    appPath: string;
    workDir: string;
    ports: AppUpdatePorts;
    dials: Dials;
    downloads: string[];
    renames: number;
    handOffs: { script: string; path: string }[];
    versionAt(path: string): string | null;
    cleanup(): void;
}

function makeApp(path: string, version: string): void {
    mkdirSync(join(path, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(path, "Contents", "MacOS", "Subline"), "#!binary");
    writeFileSync(join(path, "Contents", "version"), version);
}

function makeMac(platform: NodeJS.Platform = "darwin"): Mac {
    const root = mkdtempSync(join(tmpdir(), "subline-appupdate-"));
    const appPath = platform === "darwin" ? join(root, "Applications", "Subline.app") : join(root, "Programs", "Subline");
    makeApp(appPath, "0.2.15");
    const workDir = join(root, "Support", "Subline", "app-update");
    const dials: Dials = {
        windowOpen: false, windowOpensDuringDownload: false, writable: true, freeBytes: 10 ** 12, served: DMG_BYTES,
        downloadError: null, teamId: MAC_TEAM_ID, bundleId: MAC_BUNDLE_ID, notarized: true, imageVersion: "0.2.16",
        selfCheck: null, temporary: null, failRename: [], failRecheck: false,
        signature: { status: "NotSigned", signer: null }, handOffResult: null
    };
    const mac: Partial<Mac> = { root, appPath, workDir, dials, downloads: [], renames: 0, handOffs: [] };
    const versionAt = (path: string) => {
        try { return readFileSync(join(path, "Contents", "version"), "utf8"); } catch { return null; }
    };
    let downloaded = false;
    const ports: AppUpdatePorts = {
        platform,
        arch: "arm64",
        currentVersion: "0.2.15",
        appPath,
        workDir,
        pid: 4242,
        temporaryLocation: async () => dials.temporary,
        sublineWindowRunning: async () => (downloaded && dials.windowOpensDuringDownload ? true : dials.windowOpen),
        canWrite: () => dials.writable,
        freeBytes: () => dials.freeBytes,
        exists: path => existsSync(path),
        rename: (from, to) => {
            mac.renames = (mac.renames ?? 0) + 1;
            if (dials.failRename.includes(mac.renames)) return err<true>("IO_ERROR", `rename ${mac.renames} refused (test)`);
            try { renameSync(from, to); return ok(true); } catch (cause) { return err<true>("IO_ERROR", String(cause)); }
        },
        remove: path => rmSync(path, { recursive: true, force: true }),
        ensureDir: path => { mkdirSync(path, { recursive: true }); return ok(true); },
        download: async (url, dest, maxBytes) => {
            mac.downloads!.push(url);
            downloaded = true;
            if (dials.downloadError !== null) {
                writeFileSync(dest, dials.served.slice(0, 3));
                return dials.downloadError;
            }
            const bytes = dials.served.byteLength > maxBytes ? dials.served.slice(0, maxBytes) : dials.served;
            writeFileSync(dest, bytes);
            return ok({ bytes: bytes.byteLength, sha256: sha(bytes) });
        },
        extractMacApp: async (_dmg, dest) => {
            makeApp(dest, dials.imageVersion);
            return ok(true);
        },
        inspectMacApp: async (path): Promise<Result<MacAppIdentity>> => {
            if (dials.failRecheck && path === appPath && versionAt(path) === dials.imageVersion) {
                return err<MacAppIdentity>("RELEASE_UNVERIFIED", "codesign refused it (test)");
            }
            return ok({ teamId: dials.teamId, bundleId: dials.bundleId, version: versionAt(path), notarized: dials.notarized });
        },
        selfCheck: async path => dials.selfCheck ?? ok(versionAt(path) ?? ""),
        windowsSignature: async () => ok(dials.signature),
        handOff: async (script, path) => {
            mac.handOffs!.push({ script, path });
            return ok(true);
        },
        readHandOffResult: () => dials.handOffResult,
        clearHandOffResult: () => { dials.handOffResult = null; }
    };
    mac.ports = ports;
    mac.versionAt = versionAt;
    mac.cleanup = () => rmSync(root, { recursive: true, force: true });
    return mac as Mac;
}

interface Run {
    outcome: string;
    decisions: { outcome: string; reason: string; fields: Record<string, unknown> }[];
    alerts: { message: string; detail: Record<string, unknown>; immediate: boolean }[];
    cleared: number;
}

let clock = Date.UTC(2026, 11, 2, 12);

async function run(mac: Mac, memory: AppUpdateMemory, o: Partial<AppUpdateContext> = {}): Promise<Run> {
    const r: Run = { outcome: "", decisions: [], alerts: [], cleared: 0 };
    const ctx: AppUpdateContext = {
        ports: mac.ports,
        memory,
        feedChecked: true,
        app: appRelease(),
        appProblem: null,
        healthBroken: false,
        restartPromptPending: false,
        now: () => clock,
        decide: (outcome, reason, fields = {}) => { r.decisions.push({ outcome, reason, fields }); },
        alert: async (message, detail, immediate) => { r.alerts.push({ message, detail, immediate }); },
        clearAlert: () => { r.cleared++; },
        ...o
    };
    r.outcome = await runAppUpdate(ctx);
    return r;
}

let mac: Mac;
beforeEach(() => {
    clock = Date.UTC(2026, 11, 2, 12);
    mac = makeMac();
});
afterEach(() => mac.cleanup());

/* ------------------------------------------------------------------------ */

describe("the feed's app section", () => {
    it("is read when well formed, and names this computer's download", () => {
        const read = parseAppRelease(appRelease(), trusted);
        expect(read.problem).toBeNull();
        expect(appDownloadFor(read.app!, "darwin", "arm64")?.name).toBe("Subline-0.2.16-arm64.dmg");
        expect(appDownloadFor(read.app!, "darwin", "x64")?.name).toBe("Subline-0.2.16-x64.dmg");
        expect(appDownloadFor(read.app!, "win32", "x64")?.name).toBe("Subline-Setup-0.2.16.exe");
        expect(appDownloadFor(read.app!, "win32", "arm64")?.name).toBe("Subline-Setup-0.2.16.exe");
        expect(appDownloadFor(read.app!, "linux", "x64")).toBeNull();
    });

    it("refuses the whole section for one bad part: a missing digest, a foreign host, a bad version", () => {
        const noSha = appRelease() as any;
        noSha.mac.x64.sha256 = "nope";
        expect(parseAppRelease(noSha, trusted)).toEqual({ app: null, problem: "app.mac.x64 has no SHA-256" });
        const evil = appRelease() as any;
        evil.win.x64.url = "https://evil.example.com/Subline-Setup.exe";
        expect(parseAppRelease(evil, trusted).problem).toMatch(/not on a Subline release host/);
        const http = appRelease() as any;
        http.mac.arm64.url = http.mac.arm64.url.replace("https:", "http:");
        expect(parseAppRelease(http, trusted).app).toBeNull();
        expect(parseAppRelease({ ...appRelease(), version: "latest" }, trusted).problem).toMatch(/no version/);
        expect(parseAppRelease("0.2.16", trusted).problem).toMatch(/not an object/);
        expect(parseAppRelease(undefined, trusted)).toEqual({ app: null, problem: null });
    });

    it("never stops the MOD update: a malformed app section still parses as the same format-1 mod release", () => {
        const doc = (app: unknown) => JSON.stringify({
            format: RELEASE_MANIFEST_FORMAT, product: "subline", buildId: "0123456789abcdef", pluginVersion: "0.2.16",
            publishedAt: "", artifact: { name: "m.zip", url: `${URL_BASE}/m.zip`, bytes: 10, sha256: sha("x") }, app
        });
        const good = parseReleaseManifest(doc(appRelease()), "feed");
        expect(good.ok && good.value.app?.version).toBe("0.2.16");
        const bad = parseReleaseManifest(doc({ version: 7 }), "feed");
        expect(bad.ok).toBe(true);
        expect(bad.ok && bad.value.app).toBeNull();
        expect(bad.ok && bad.value.appProblem).toMatch(/no version/);
        expect(bad.ok && bad.value.buildId).toBe("0123456789abcdef");
        // Format stays 1: every shipped helper (0.2.14 too) still reads the feed.
        expect(RELEASE_MANIFEST_FORMAT).toBe(1);
    });
});

describe("the Mac swap", () => {
    it("puts the new app in place, keeps the old one beside it, and removes the download", async () => {
        const memory = emptyAppUpdateMemory();
        const r = await run(mac, memory);
        expect(r.outcome).toBe("swapped");
        expect(mac.versionAt(mac.appPath)).toBe("0.2.16");
        expect(mac.versionAt(previousPathFor(mac.appPath))).toBe("0.2.15");
        expect(memory.swappedTo).toBe("0.2.16");
        expect(memory.failures).toBe(0);
        expect(mac.downloads).toEqual([`${URL_BASE}/Subline-0.2.16-arm64.dmg`]);
        expect(existsSync(join(mac.workDir, "Subline-0.2.16-arm64.dmg"))).toBe(false);
        expect(existsSync(join(mac.workDir, "Subline-0.2.16-arm64.dmg.part"))).toBe(false);
        expect(r.decisions.map(d => d.outcome)).toEqual(["available", "verified", "swapped"]);
        expect(r.alerts).toEqual([]);
    });

    it("a half download: refused at once, nothing replaced, no part file left", async () => {
        mac.dials.served = DMG_BYTES.slice(0, 10);
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
        expect(existsSync(previousPathFor(mac.appPath))).toBe(false);
        expect(r.alerts[0]).toMatchObject({ message: APP_UPDATE_COPY.unverified, immediate: true });
        expect(existsSync(join(mac.workDir, "Subline-0.2.16-arm64.dmg.part"))).toBe(false);
    });

    it("a wrong byte (same size): refused at once, nothing replaced", async () => {
        const evil = new Uint8Array(DMG_BYTES);
        evil[0] = evil[0]! ^ 1;
        mac.dials.served = evil;
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(r.decisions.at(-1)?.reason).toMatch(/checksum/);
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
    });

    it.each([
        ["another team", { teamId: "ABCDE12345" }, /team ABCDE12345/],
        ["no team (ad hoc)", { teamId: null }, /team none/],
        ["another bundle id", { bundleId: "com.evil.app" }, /com\.evil\.app/],
        ["not notarized", { notarized: false }, /notarized/],
        ["another version inside", { imageVersion: "0.2.17" }, /version 0\.2\.17/]
    ] as const)("%s: refused, the staged copy removed, the old app kept", async (_name, dial, why) => {
        Object.assign(mac.dials, dial);
        const memory = emptyAppUpdateMemory();
        const r = await run(mac, memory);
        expect(r.outcome).toBe("failed");
        expect(r.decisions.find(d => d.outcome === "failed")?.reason).toMatch(why);
        expect(r.alerts[0]?.immediate).toBe(true);
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
        expect(existsSync(join(mac.root, "Applications", ".Subline-0.2.16.staging.app"))).toBe(false);
        expect(existsSync(previousPathFor(mac.appPath))).toBe(false);
        expect(memory.failures).toBe(1);
    });

    it("an app that does not start (--self-check): refused, old app kept", async () => {
        mac.dials.selfCheck = err("RELEASE_UNVERIFIED", "exit 133");
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(r.decisions.find(d => d.outcome === "failed")?.reason).toMatch(/did not start cleanly: exit 133/);
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
    });

    it("no write permission to the Applications folder: nothing downloaded, the user told to download", async () => {
        mac.dials.writable = false;
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(mac.downloads).toEqual([]);
        expect(r.alerts[0]?.message).toBe(APP_UPDATE_COPY.noPermission);
    });

    it("a Subline window open: nothing downloaded and nothing counted as a failure", async () => {
        mac.dials.windowOpen = true;
        const memory = emptyAppUpdateMemory();
        const r = await run(mac, memory);
        expect(r.outcome).toBe("window-open");
        expect(mac.downloads).toEqual([]);
        expect(memory.failures).toBe(0);
        // Cannot tell: the same (never swap blind).
        mac.dials.windowOpen = null;
        expect((await run(mac, memory)).outcome).toBe("window-open");
    });

    it("a window opened during the download: the staged copy goes, the app stays, no failure", async () => {
        mac.dials.windowOpensDuringDownload = true;
        const memory = emptyAppUpdateMemory();
        const r = await run(mac, memory);
        expect(r.outcome).toBe("window-open");
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
        expect(existsSync(join(mac.root, "Applications", ".Subline-0.2.16.staging.app"))).toBe(false);
        expect(memory.failures).toBe(0);
    });

    it("a full disk: refused before the download when space is known short", async () => {
        mac.dials.freeBytes = DMG_BYTES.byteLength;
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(r.decisions.at(-1)?.reason).toMatch(/not enough free disk space/);
        expect(mac.downloads).toEqual([]);
    });

    it("a full disk found mid-download (ENOSPC): the part file is removed, the app untouched", async () => {
        mac.dials.downloadError = err("IO_ERROR", "The app download could not be written (ENOSPC)") as Result<never>;
        const memory = emptyAppUpdateMemory();
        const r = await run(mac, memory);
        expect(r.outcome).toBe("failed");
        expect(r.alerts).toEqual([]); // one network or disk failure is not news yet
        expect(memory.lastError).toMatch(/ENOSPC/);
        expect(existsSync(join(mac.workDir, "Subline-0.2.16-arm64.dmg.part"))).toBe(false);
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
    });

    it("ROLLBACK: the new app cannot be put in place, so the old one goes straight back", async () => {
        mac.dials.failRename = [3]; // 1: part→dmg, 2: app→previous, 3: staging→app
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
        expect(existsSync(previousPathFor(mac.appPath))).toBe(false);
        expect(existsSync(join(mac.root, "Applications", ".Subline-0.2.16.staging.app"))).toBe(false);
    });

    it("ROLLBACK: the swapped app fails its re-check, so both renames are undone", async () => {
        mac.dials.failRecheck = true;
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(r.decisions.some(d => d.outcome === "rolled-back" && /old app is back/.test(d.reason))).toBe(true);
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
        expect(existsSync(previousPathFor(mac.appPath))).toBe(false);
    });

    it("the moving aside fails: nothing changed at all", async () => {
        mac.dials.failRename = [2];
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
    });

    it("the worst case, both renames refused after the move: said loudly (ROLLBACK_FAILED), never silent", async () => {
        mac.dials.failRename = [3, 4];
        const r = await run(mac, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(r.alerts.some(a => a.detail.code === "ROLLBACK_FAILED" && a.immediate)).toBe(true);
        // The old app is still on disk, beside, for the owner/user to put back.
        expect(mac.versionAt(previousPathFor(mac.appPath))).toBe("0.2.15");
    });

    it("an earlier rollback copy is replaced by the current app, never kept twice", async () => {
        makeApp(previousPathFor(mac.appPath), "0.2.14");
        await run(mac, emptyAppUpdateMemory());
        expect(mac.versionAt(previousPathFor(mac.appPath))).toBe("0.2.15");
        expect(mac.versionAt(mac.appPath)).toBe("0.2.16");
    });
});

describe("when the app is left alone", () => {
    it.each([
        ["the feed's app is this version", { app: appRelease("0.2.15") }, "current"],
        ["the feed's app is older", { app: appRelease("0.2.9") }, "current"],
        ["the feed names no app", { app: null }, "no-app-in-feed"],
        ["the app section was unreadable", { app: null, appProblem: "app.mac.x64 has no SHA-256" }, "app-section-unreadable"],
        ["the feed was not read this run (throttled)", { feedChecked: false }, "not-due"],
        ["a restart window is still to show", { restartPromptPending: true }, "restart-pending"]
    ] as const)("%s", async (_name, o, outcome) => {
        const r = await run(mac, emptyAppUpdateMemory(), o as Partial<AppUpdateContext>);
        expect(r.outcome).toBe(outcome);
        expect(mac.downloads).toEqual([]);
        expect(mac.versionAt(mac.appPath)).toBe("0.2.15");
    });

    it("running from a disk image or a translocated copy", async () => {
        mac.dials.temporary = "translocated";
        expect((await run(mac, emptyAppUpdateMemory())).outcome).toBe("temporary-location");
        expect(mac.downloads).toEqual([]);
    });

    it("a dev run (no installed app)", async () => {
        mac.ports.appPath = null;
        expect((await run(mac, emptyAppUpdateMemory())).outcome).toBe("not-packaged");
    });

    it("no download for this computer", async () => {
        mac.ports.arch = "ia32";
        expect((await run(mac, emptyAppUpdateMemory())).outcome).toBe("no-download");
    });
});

describe("retries", () => {
    it("back off: 30 minutes, doubling, at most 12 hours; at most 30 minutes while translation is broken", () => {
        expect(appRetryDelayMs(0, false)).toBe(0);
        expect(appRetryDelayMs(1, false)).toBe(APP_RETRY_BASE_MS);
        expect(appRetryDelayMs(2, false)).toBe(2 * APP_RETRY_BASE_MS);
        expect(appRetryDelayMs(40, false)).toBe(12 * 60 * 60_000);
        expect(appRetryDelayMs(40, true)).toBe(APP_RETRY_BROKEN_MS);
    });

    it("waits after a failure, then tries again; a third network failure alerts", async () => {
        mac.dials.downloadError = err("NETWORK_ERROR", "offline") as Result<never>;
        const memory = emptyAppUpdateMemory();
        expect((await run(mac, memory)).outcome).toBe("failed");
        clock += 10 * 60_000;
        expect((await run(mac, memory)).outcome).toBe("waiting");
        clock += 21 * 60_000;
        expect((await run(mac, memory)).outcome).toBe("failed");
        clock += 61 * 60_000;
        const third = await run(mac, memory);
        expect(memory.failures).toBe(3);
        expect(third.alerts[0]).toMatchObject({ message: APP_UPDATE_COPY.failed, immediate: false });
        // The download works again: the swap goes through, the alert clears.
        mac.dials.downloadError = null;
        clock += 3 * 60 * 60_000;
        const fixed = await run(mac, memory);
        expect(fixed.outcome).toBe("swapped");
        expect(fixed.cleared).toBe(1);
        expect(memory.failures).toBe(0);
    });

    it("a newer version in the feed starts a fresh count (no waiting on the old one's failures)", async () => {
        const memory = { ...emptyAppUpdateMemory(), version: "0.2.16", failures: 5, lastAttemptAt: clock };
        expect((await run(mac, memory, { app: appRelease("0.2.17", DMG_BYTES) })).outcome).not.toBe("waiting");
    });
});

describe("after the swap", () => {
    it("the new version's helper confirms it, and the old copy goes after a day", async () => {
        const memory = emptyAppUpdateMemory();
        await run(mac, memory);
        // The next run is the NEW app's helper.
        mac.ports.currentVersion = "0.2.16";
        clock += 5 * 60_000;
        const first = await run(mac, memory);
        expect(first.decisions[0]?.outcome).toBe("confirmed");
        expect(first.outcome).toBe("current");
        expect(existsSync(previousPathFor(mac.appPath))).toBe(true);
        clock += PREVIOUS_KEEP_MS;
        const later = await run(mac, memory, { feedChecked: false });
        expect(later.decisions.map(d => d.outcome)).toContain("previous-removed");
        expect(existsSync(previousPathFor(mac.appPath))).toBe(false);
    });

    it("the memory survives helper-state.json, and a file without it reads as empty", () => {
        const memory = { ...emptyAppUpdateMemory(), swappedTo: "0.2.16", swappedAt: 5, failures: 2, version: "0.2.16" };
        const state = parseHelperState(JSON.stringify({ appUpdate: memory }));
        expect(state.appUpdate).toEqual(memory);
        expect(parseHelperState("{}").appUpdate).toEqual(emptyAppUpdateMemory());
        expect(parseAppUpdateMemory({ failures: -3, swappedTo: 4 })).toEqual(emptyAppUpdateMemory());
    });
});

describe("Windows: the hand-off", () => {
    let win: Mac;
    beforeEach(() => { win = makeMac("win32"); });
    afterEach(() => win.cleanup());

    it("an unsigned installer passes on SHA-256 alone, and the log says so", async () => {
        const memory = emptyAppUpdateMemory();
        const r = await run(win, memory);
        expect(r.outcome).toBe("handed-off");
        expect(r.decisions.find(d => d.outcome === "verified")?.reason).toMatch(/sha256 only/);
        expect(memory.handedOffTo).toBe("0.2.16");
        expect(win.handOffs).toHaveLength(1);
        expect(win.handOffs[0]!.path).toBe(join(win.workDir, "app-update.ps1"));
        // The installer stays for the script; it deletes it itself.
        expect(existsSync(join(win.workDir, "Subline-Setup-0.2.16.exe"))).toBe(true);
        expect(win.versionAt(win.appPath)).toBe("0.2.15");
    });

    it.each(["HashMismatch", "NotTrusted", "UnknownError"])("a %s signature is refused, nothing started", async status => {
        win.dials.signature = { status, signer: "CN=Someone" };
        const r = await run(win, emptyAppUpdateMemory());
        expect(r.outcome).toBe("failed");
        expect(win.handOffs).toEqual([]);
        expect(existsSync(join(win.workDir, "Subline-Setup-0.2.16.exe"))).toBe(false);
    });

    it("judges signatures: valid passes (no signer pinned yet), unsigned is sha256 only", () => {
        expect(judgeWindowsSignature({ status: "Valid", signer: "CN=Subline" })).toMatchObject({ ok: true, by: "sha256+authenticode" });
        expect(judgeWindowsSignature({ status: "NotSigned", signer: null })).toMatchObject({ ok: true, by: "sha256" });
        expect(judgeWindowsSignature({ status: "HashMismatch", signer: null }).ok).toBe(false);
    });

    it("waits for the script's report, then reports it once: installed clears the alert", async () => {
        const memory = emptyAppUpdateMemory();
        await run(win, memory);
        clock += 5 * 60_000;
        expect((await run(win, memory)).outcome).toBe("handed-off-waiting");
        win.ports.currentVersion = "0.2.16";
        win.dials.handOffResult = { version: "0.2.16", ok: true, reason: "installed;task-ok", at: clock };
        const r = await run(win, memory);
        expect(r.decisions[0]?.outcome).toBe("installed");
        expect(r.cleared).toBeGreaterThan(0);
        expect(memory.handedOffTo).toBeNull();
        expect(win.dials.handOffResult).toBeNull();
    });

    it("a failed install (the script put the old app back) counts as a failure and is retried later", async () => {
        const memory = emptyAppUpdateMemory();
        await run(win, memory);
        win.dials.handOffResult = { version: "0.2.16", ok: false, reason: "after the installer Subline.exe is '';restored;task-ok", at: clock };
        clock += 5 * 60_000;
        const r = await run(win, memory);
        expect(r.decisions[0]).toMatchObject({ outcome: "failed" });
        expect(memory.failures).toBe(1);
        expect(r.outcome).toBe("waiting");
    });

    it("a script that never reports is counted after an hour", async () => {
        const memory = emptyAppUpdateMemory();
        await run(win, memory);
        clock += HANDOFF_LOST_MS;
        const r = await run(win, memory, { feedChecked: false });
        expect(r.decisions[0]?.reason).toMatch(/never reported/);
        expect(memory.failures).toBe(1);
    });

    it("the script: waits for the helper, backs up, saves the task, installs silently, checks, restores on failure", () => {
        const script = renderWindowsUpdateScript({
            helperPid: 4242, setupPath: "C:\\Users\\O'Brien\\AppData\\Roaming\\Subline\\app-update\\Subline-Setup-0.2.16.exe",
            installDir: "C:\\Users\\O'Brien\\AppData\\Local\\Programs\\Subline", resultPath: "C:\\r.json", taskXmlPath: "C:\\t.xml", version: "0.2.16"
        });
        expect(script).toContain("$helperPid = 4242");
        expect(script).toContain("Wait-Process -Id $helperPid");
        expect(script).toContain("'C:\\Users\\O''Brien\\AppData\\Local\\Programs\\Subline'");
        expect(script).toContain("schtasks /Query /TN $taskName /XML");
        expect(script).toContain("-ArgumentList '/S'");
        expect(script).toContain("VersionInfo.ProductVersion");
        expect(script).toContain("Restore-Backup");
        expect(script).toContain("Ensure-Task");
        expect(script.indexOf("robocopy $installDir $backup")).toBeLessThan(script.indexOf("Start-Process -FilePath $setup"));
        expect(script).not.toMatch(/Discord/);
        expect(psQuote("a'b")).toBe("'a''b'");
    });

    it("reads the script's result, BOM and all; anything malformed is no result", () => {
        expect(parseHandOffResult("\uFEFF{\"version\":\"0.2.16\",\"ok\":true,\"reason\":\"installed\",\"at\":1}")).toEqual({ version: "0.2.16", ok: true, reason: "installed", at: 1 });
        expect(parseHandOffResult("{\"ok\":true}")).toBeNull();
        expect(parseHandOffResult("garbage")).toBeNull();
    });
});

describe("the real ports' pure parts", () => {
    it("finds the installed app from the running executable; a dev run or node is not one", () => {
        expect(installedAppPathFor("/Applications/Subline.app/Contents/MacOS/Subline", "darwin")).toBe("/Applications/Subline.app");
        expect(installedAppPathFor("/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", "darwin")).toBeNull();
        expect(installedAppPathFor("/usr/local/bin/node", "darwin")).toBeNull();
        expect(installedAppPathFor("C:\\Users\\a\\AppData\\Local\\Programs\\Subline\\Subline.exe", "win32")).toMatch(/Programs[\\/]Subline$/);
        expect(installedAppPathFor("C:\\node.exe", "win32")).toBeNull();
    });

    it("tells a Subline window from the helper, Electron's child processes and itself", () => {
        const exe = "/Applications/Subline.app/Contents/MacOS/Subline";
        expect(isSublineWindowLine(`  501 ${exe}`, exe, 1, "darwin")).toBe(true);
        expect(isSublineWindowLine(`  501 ${exe} -psn_0_1234`, exe, 1, "darwin")).toBe(true);
        expect(isSublineWindowLine(`  501 ${exe} --helper`, exe, 1, "darwin")).toBe(false);
        expect(isSublineWindowLine(`  1 ${exe}`, exe, 1, "darwin")).toBe(false);
        expect(isSublineWindowLine("  77 /Applications/Subline.app/Contents/Frameworks/Subline Helper (GPU).app/Contents/MacOS/Subline Helper (GPU) --type=gpu-process", exe, 1, "darwin")).toBe(false);
        expect(isSublineWindowLine(`  78 ${exe} --type=renderer`, exe, 1, "darwin")).toBe(false);
        const wexe = "C:\\P\\Subline\\Subline.exe";
        expect(isSublineWindowLine(`900 "${wexe}"`, wexe, 1, "win32")).toBe(true);
        expect(isSublineWindowLine(`900 "C:\\p\\subline\\subline.exe" --helper`, wexe, 1, "win32")).toBe(false);
        expect(isSublineWindowLine(`901 ${wexe} --type=gpu-process`, wexe, 1, "win32")).toBe(false);
        expect(isSublineWindowLine("902 C:\\Other\\Subline.exe", wexe, 1, "win32")).toBe(false);
    });

    it("reads codesign and spctl the way they print", () => {
        const display = "Executable=/A/Subline.app/Contents/MacOS/Subline\nIdentifier=com.subline.installer\nFormat=app bundle\nTeamIdentifier=L6X42YFVTT\n";
        expect(parseCodesignDisplay(display)).toEqual({ teamId: MAC_TEAM_ID, bundleId: MAC_BUNDLE_ID });
        expect(parseCodesignDisplay("Identifier=x\nTeamIdentifier=not set\n").teamId).toBeNull();
        expect(spctlAccepts("/A/Subline.app: accepted\nsource=Notarized Developer ID\n")).toBe(true);
        expect(spctlAccepts("/A/Subline.app: accepted\nsource=Developer ID\n")).toBe(false);
        expect(spctlAccepts("/A/Subline.app: rejected\nsource=Unnotarized Developer ID\n")).toBe(false);
    });

    it("--self-check writes the version to the named file and nothing else", () => {
        const dir = mkdtempSync(join(tmpdir(), "subline-selfcheck-"));
        const out = join(dir, "s.json");
        expect(writeSelfCheck(["Subline", `--self-check=${out}`], "0.2.16")).toBe(true);
        expect(JSON.parse(readFileSync(out, "utf8")).version).toBe("0.2.16");
        expect(writeSelfCheck(["Subline", "--helper"], "0.2.16")).toBe(false);
        rmSync(dir, { recursive: true, force: true });
    });

    describe("the streaming download", () => {
        let dir: string;
        beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "subline-dl-")); });
        afterEach(() => rmSync(dir, { recursive: true, force: true }));
        const served = (bytes: Uint8Array, url = `${URL_BASE}/x.dmg`, status = 200): typeof fetch =>
            (async () => Object.defineProperty(new Response(bytes, { status }), "url", { value: url }) as Response) as unknown as typeof fetch;
        const body = new TextEncoder().encode("0123456789".repeat(1000));

        it("hashes what it writes", async () => {
            const got = await downloadToFile(served(body), `${URL_BASE}/x.dmg`, join(dir, "x"), body.byteLength);
            expect(got).toEqual(ok({ bytes: body.byteLength, sha256: sha(body) }));
            expect(sha(readFileSync(join(dir, "x")))).toBe(sha(body));
        });

        it("stops past the published size", async () => {
            const got = await downloadToFile(served(body), `${URL_BASE}/x.dmg`, join(dir, "x"), 100);
            expect(got.ok).toBe(false);
            expect(!got.ok && got.error.code).toBe("RELEASE_UNVERIFIED");
        });

        it("refuses a redirect off the release hosts", async () => {
            const got = await downloadToFile(served(body, "https://evil.example.com/x.dmg"), `${URL_BASE}/x.dmg`, join(dir, "x"), body.byteLength);
            expect(!got.ok && got.error.message).toMatch(/evil\.example\.com/);
        });

        it("says the status of an error page", async () => {
            const got = await downloadToFile(served(body, `${URL_BASE}/x.dmg`, 404), `${URL_BASE}/x.dmg`, join(dir, "x"), body.byteLength);
            expect(!got.ok && got.error.message).toMatch(/404/);
        });

        it("a folder it may not write to is a disk failure with its errno", async () => {
            const got = await downloadToFile(served(body), `${URL_BASE}/x.dmg`, join(dir, "missing", "x"), body.byteLength);
            expect(!got.ok && got.error.code).toBe("IO_ERROR");
            expect(!got.ok && got.error.message).toMatch(/ENOENT/);
        });
    });
});

describe("the helper's log stays one line for a run where the app had nothing to do", () => {
    const report = (outcome: string) => ({
        at: 0, found: 1, managed: 1, repatched: [], deferred: [], failed: [], updateChecked: false, updateInstalled: null,
        health: null, alerts: [], summary: "", decisions: [{ at: 0, kind: "app" as const, outcome, reason: "", fields: {} }]
    });
    it.each(["current", "window-open", "waiting", "no-app-in-feed"])("%s is idle", outcome => {
        expect(isIdleRun(report(outcome))).toBe(true);
    });
    it.each(["swapped", "handed-off", "installed", "failed", "available"])("%s is logged in full", outcome => {
        expect(isIdleRun(report(outcome))).toBe(false);
    });
});
