import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { noteRendererStarted as nativeNoteRendererStarted, reportStatus } from "../native";
import { noteLaunchStarted, noteLaunchWhenPrimary, noteRendererStarted, statusDirFor, statusPathFor, writeStatusBeacon, writeStatusFile } from "../statusFile";
import { BUILD_ID } from "../buildStamp";
import { BEACON_FILENAME, BEACON_FORMAT, type StatusBeacon } from "../statusShape";

const AT = "2026-08-06T10:00:00.000Z";
/** What every launch field this test process writes carries: its own main process and executable. */
const ME = { pid: process.pid, exe: process.execPath };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function beacon(overrides: Partial<StatusBeacon> = {}): StatusBeacon {
    return {
        format: BEACON_FORMAT,
        product: "subline",
        pluginVersion: "0.1.0",
        buildId: BUILD_ID,
        loadedAt: AT,
        updatedAt: AT,
        lastTranslationAt: null,
        lastRenderedAt: null,
        lastEngine: null,
        counts: { approx: 0, upgraded: 0 },
        lastError: null,
        ...overrides
    };
}

/** Vencord injects the IpcMainInvokeEvent; reportStatus never touches it. */
const EV = {} as never;

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "subline-beacon-"));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe("where the beacon lives", () => {
    it("uses ~/Library/Application Support/Subline on macOS", () => {
        expect(statusPathFor("darwin", {}, "/Users/ana"))
            .toBe("/Users/ana/Library/Application Support/Subline/status.json");
    });

    it("uses %LOCALAPPDATA%\\Subline on Windows", () => {
        // Spec §5: Windows is per-user under LOCALAPPDATA and needs no UAC.
        // Written now, not later — the point of a per-platform table is that
        // the second platform is a row rather than a redesign.
        expect(statusDirFor("win32", { LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local" }, "/ignored"))
            .toBe(join("C:\\Users\\ana\\AppData\\Local", "Subline"));
    });

    it("has no path on Windows without LOCALAPPDATA, rather than guessing one", () => {
        // A guessed path writes a beacon nobody reads, which reads as a dead
        // install. No path at all is the same outcome and costs no litter.
        expect(statusDirFor("win32", {}, "/Users/ana")).toBeNull();
    });

    it("has no path on an unsupported platform", () => {
        expect(statusDirFor("linux", {}, "/home/ana")).toBeNull();
        expect(statusPathFor("linux", {}, "/home/ana")).toBeNull();
    });

    it("puts the file inside the product directory, not beside it", () => {
        const dir = statusDirFor("darwin", {}, "/Users/ana")!;
        expect(statusPathFor("darwin", {}, "/Users/ana")).toBe(join(dir, BEACON_FILENAME));
    });
});

describe("writeStatusFile", () => {
    it("creates the product directory if it does not exist yet", () => {
        // First launch after an install: nothing has ever written here.
        const path = join(root, "Application Support", "Subline", BEACON_FILENAME);
        expect(writeStatusFile(path, beacon())).toBe(true);
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(beacon());
    });

    it("leaves no temp file behind on a successful write", () => {
        // The write is atomic (temp + rename) so a reader never sees a partial
        // document. A leftover temp would be a second file the installer might
        // find and a slow leak next to the one file it should read.
        const dir = join(root, "Subline");
        const path = join(dir, BEACON_FILENAME);
        writeStatusFile(path, beacon());
        expect(readdirSync(dir)).toEqual([BEACON_FILENAME]);
    });

    it("replaces a previous beacon rather than appending to it", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusFile(path, beacon({ counts: { approx: 1, upgraded: 0 } }));
        writeStatusFile(path, beacon({ counts: { approx: 9, upgraded: 2 } }));
        expect(JSON.parse(readFileSync(path, "utf8")).counts).toEqual({ approx: 9, upgraded: 2 });
    });

    it("reports false instead of throwing when the directory cannot be created", () => {
        // The whole file is on the translation hot path via IPC. A read-only
        // volume, a revoked permission or a full disk must cost the installer
        // its confirmation and cost the reader nothing.
        const locked = join(root, "locked");
        mkdirSync(locked);
        chmodSync(locked, 0o500);
        try {
            expect(writeStatusFile(join(locked, "Subline", BEACON_FILENAME), beacon())).toBe(false);
        } finally {
            chmodSync(locked, 0o700);
        }
    });

    it("reports false instead of throwing when the path is not writable", () => {
        // A directory where the beacon should be: every fs call fails.
        const path = join(root, BEACON_FILENAME);
        mkdirSync(path);
        expect(writeStatusFile(path, beacon())).toBe(false);
    });

    it("leaves no temp file behind when the write fails", () => {
        const path = join(root, BEACON_FILENAME);
        mkdirSync(path);
        writeStatusFile(path, beacon());
        expect(readdirSync(root)).toEqual([BEACON_FILENAME]);
    });
});

describe("writeStatusBeacon — the untrusted entry point", () => {
    it("writes a sanitised beacon from a JSON payload", () => {
        const path = join(root, BEACON_FILENAME);
        expect(writeStatusBeacon(JSON.stringify(beacon()), { path })).toBe(true);
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...beacon(), startedAt: expect.stringMatching(ISO), ...ME, previous: null });
    });

    it("never lets message text reach the disk, whatever the renderer sends", () => {
        // The guarantee has to hold at the WRITER, not at the caller: this is
        // the last point before private conversation would become a file on
        // disk that any process can read (spec §7).
        const secret = "私の秘密のメッセージ";
        const path = join(root, BEACON_FILENAME);

        writeStatusBeacon(
            JSON.stringify({
                ...beacon(),
                text: secret,
                messages: [{ id: "1", author: "ana", content: secret }],
                lastError: { code: secret, at: AT }
            }),
            { path }
        );

        expect(readFileSync(path, "utf8")).not.toContain(secret);
    });

    it("writes nothing at all for malformed JSON", () => {
        const path = join(root, BEACON_FILENAME);
        expect(writeStatusBeacon("{not json", { path })).toBe(false);
        expect(existsSync(path)).toBe(false);
    });

    it("writes nothing at all for a payload that is not one of ours", () => {
        const path = join(root, BEACON_FILENAME);
        expect(writeStatusBeacon(JSON.stringify({ product: "other", loadedAt: AT }), { path })).toBe(false);
        expect(existsSync(path)).toBe(false);
    });

    it("does not clobber a good beacon with a rejected payload", () => {
        // The failure mode that matters: a bad write must not destroy the
        // confirmation an earlier good write already recorded.
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon({ counts: { approx: 3, upgraded: 1 } })), { path });
        writeStatusBeacon("{not json", { path });
        expect(JSON.parse(readFileSync(path, "utf8")).counts).toEqual({ approx: 3, upgraded: 1 });
    });

    it("reports false when the platform has nowhere to put it", () => {
        expect(writeStatusBeacon(JSON.stringify(beacon()), { platform: "linux", home: root, env: {} }))
            .toBe(false);
    });

    it("resolves the real per-platform path when no explicit path is given", () => {
        // Guards the wiring between writeStatusBeacon and statusPathFor: an
        // explicit `path` is a test affordance, and a test that only ever uses
        // it would never notice the production route being broken.
        expect(writeStatusBeacon(JSON.stringify(beacon()), { platform: "darwin", home: root, env: {} }))
            .toBe(true);
        const written = join(root, "Library", "Application Support", "Subline", BEACON_FILENAME);
        expect(JSON.parse(readFileSync(written, "utf8"))).toEqual({ ...beacon(), startedAt: expect.stringMatching(ISO), ...ME, previous: null });
    });
});

describe("native.reportStatus — the IPC surface the renderer actually calls", () => {
    // reportStatus deliberately takes NO path/platform argument. Vencord's
    // pluginHelpers are reachable from the renderer, i.e. from Discord's own
    // page, so an argument that chose the destination would be an
    // arbitrary-file-write handed to whatever else runs there. The destination
    // is resolved in the main process and nowhere else — which is why this
    // test redirects the ENVIRONMENT (as a real machine would differ) rather
    // than passing an override.
    let savedHome: string | undefined;
    let savedLocalAppData: string | undefined;

    beforeEach(() => {
        savedHome = process.env.HOME;
        savedLocalAppData = process.env.LOCALAPPDATA;
        process.env.HOME = root;            // os.homedir() on POSIX
        process.env.LOCALAPPDATA = root;    // the Windows row of the same table
    });

    afterEach(() => {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = savedLocalAppData;
    });

    // Subline ships for macOS and Windows; statusPathFor has no row for any
    // other system (the release runner is Linux), so there is nothing to write.
    it.skipIf(process.platform !== "darwin" && process.platform !== "win32")("is reachable as a native export and writes through to the resolved path", async () => {
        // The renderer cannot write files; Vencord exposes every export of
        // native.ts on VencordNative.pluginHelpers.VcTranslate, which is the
        // mechanism translateBatch already uses. This is that same surface, not
        // a second one.
        const expected = statusPathFor(process.platform);
        expect(expected).not.toBeNull();

        await expect(reportStatus(EV, JSON.stringify(beacon()))).resolves.toBe(true);

        expect(JSON.parse(readFileSync(expected!, "utf8"))).toEqual({ ...beacon(), startedAt: expect.stringMatching(ISO), ...ME, previous: null });
    });

    it("resolves false rather than rejecting on a payload it cannot use", async () => {
        // It is invoked fire-and-forget from the renderer's hot path. A
        // rejection would surface as an unhandled promise rejection in the
        // user's console for something they can do nothing about.
        await expect(reportStatus(EV, "{not json")).resolves.toBe(false);
        expect(existsSync(statusPathFor(process.platform)!)).toBe(false);
    });
});

describe("which main process a launch is (first-start proof, 2026-12-21)", () => {
    // The first-start check ties a launch record to the exact Discord main
    // process it started (pid) and its host folder (exe). Without the tie it
    // fell back to a time window, and a second process with Subline could
    // vouch for a first one without it.
    const S1 = "2026-08-06T09:00:00.000Z";
    const L1 = "2026-08-06T09:00:05.000Z";
    const S2 = "2026-08-06T10:00:00.000Z";
    const R2 = "2026-08-06T10:00:02.000Z";
    const OLD = { pid: 111, exe: "C:\\Users\\a\\AppData\\Local\\Discord\\app-1.0.9274\\Discord.exe" };
    const NEW = { pid: 222, exe: "C:\\Users\\a\\AppData\\Local\\Discord\\app-1.0.9275\\Discord.exe" };
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

    it("start and window stamps carry this process; the previous launch keeps its own", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L1, updatedAt: L1 })), { path, startedAt: S1, ...OLD });
        expect(read(path)).toMatchObject({ startedAt: S1, ...OLD });

        expect(noteLaunchStarted({ path, startedAt: S2, ...NEW })).toBe(true);
        expect(read(path)).toMatchObject({ startedAt: S2, ...NEW, previous: { startedAt: S1, ...OLD } });

        expect(noteRendererStarted({ path, startedAt: S2, now: R2, ...NEW })).toBe(true);
        expect(read(path)).toMatchObject({ startedAt: S2, rendererAt: R2, ...NEW, previous: { startedAt: S1, ...OLD } });
    });

    it("a window stamp from a process whose start was never recorded moves the old launch aside with its pid and exe", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L1, updatedAt: L1 })), { path, startedAt: S1, ...OLD });
        expect(noteRendererStarted({ path, startedAt: S2, now: R2, ...NEW })).toBe(true);
        expect(read(path)).toMatchObject({ startedAt: S2, rendererAt: R2, ...NEW, previous: { startedAt: S1, ...OLD } });
    });

    it("a tampered pid or exe is dropped, never copied", () => {
        const path = join(root, BEACON_FILENAME);
        writeFileSync(path, JSON.stringify({
            ...beacon({ loadedAt: L1, updatedAt: L1 }),
            startedAt: S1, pid: 1.5, exe: "x".repeat(5000),
            previous: { startedAt: S1, loadedAt: L1, updatedAt: L1, lastError: null, pid: -3, exe: 7 }
        }));
        noteLaunchStarted({ path, startedAt: S2, ...NEW });
        const after = read(path);
        expect(after.previous).toEqual({ startedAt: S1, loadedAt: L1, updatedAt: L1, lastError: null });
        expect(after).toMatchObject(NEW);
    });
});

describe("the previous launch's record (field test F3)", () => {
    // A launch that crashed used to leave no trace: the next launch's beacon
    // overwrote it. Now the file keeps ONE earlier launch: when it started,
    // when (if ever) Subline loaded in its window, its last sign of life and
    // its last error. Never a chain, so the file never grows.
    const S1 = "2026-08-06T09:00:00.000Z";
    const L1 = "2026-08-06T09:00:05.000Z";
    const U1 = "2026-08-06T09:40:00.000Z";
    const S2 = "2026-08-06T10:00:00.000Z";
    const L2 = "2026-08-06T10:00:06.000Z";
    const S3 = "2026-08-06T11:00:00.000Z";
    const L3 = "2026-08-06T11:00:06.000Z";
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

    it("a normal relaunch keeps the last launch as previous, with its error", () => {
        const path = join(root, BEACON_FILENAME);
        const error = { code: "rate-limited", at: U1, status: 429 };
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L1, updatedAt: U1, lastError: error as never })), { path, startedAt: S1 });

        expect(noteLaunchStarted({ path, startedAt: S2 })).toBe(true);
        const between = read(path);
        // Started, not loaded yet: startedAt is newer than the load fields.
        expect(between.startedAt).toBe(S2);
        expect(between.loadedAt).toBe(L1);
        expect(between.previous).toEqual({ ...ME, startedAt: S1, loadedAt: L1, updatedAt: U1, lastError: error });

        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L2, updatedAt: L2 })), { path, startedAt: S2 });
        const after = read(path);
        expect(after.startedAt).toBe(S2);
        expect(after.loadedAt).toBe(L2);
        expect(after.previous).toEqual({ ...ME, startedAt: S1, loadedAt: L1, updatedAt: U1, lastError: error });
    });

    it("a launch that never loaded Subline is kept as started, never loaded", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L1, updatedAt: U1 })), { path, startedAt: S1 });
        noteLaunchStarted({ path, startedAt: S2 });
        // Launch 2 crashed before its window loaded Subline. Launch 3 starts.
        noteLaunchStarted({ path, startedAt: S3 });
        expect(read(path).previous).toEqual({ ...ME, startedAt: S2, loadedAt: null, updatedAt: null, lastError: null });

        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L3, updatedAt: L3 })), { path, startedAt: S3 });
        expect(read(path).previous).toEqual({ ...ME, startedAt: S2, loadedAt: null, updatedAt: null, lastError: null });
    });

    it("a window that reloads in the same launch keeps the earlier load as previous", () => {
        // Discord's "this is awkward" screen reloads the window, not the process.
        const path = join(root, BEACON_FILENAME);
        noteLaunchStarted({ path, startedAt: S2 });
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L2, updatedAt: "2026-08-06T10:05:00.000Z" })), { path, startedAt: S2 });
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: "2026-08-06T10:06:00.000Z", updatedAt: "2026-08-06T10:06:00.000Z" })), { path, startedAt: S2 });
        expect(read(path).previous).toEqual({ ...ME, startedAt: S2, loadedAt: L2, updatedAt: "2026-08-06T10:05:00.000Z", lastError: null });
    });

    it("an older build's file (no startedAt) becomes a previous with an unknown start", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusFile(path, beacon({ loadedAt: L1, updatedAt: U1 }));
        noteLaunchStarted({ path, startedAt: S2 });
        expect(read(path).previous).toEqual({ startedAt: null, loadedAt: L1, updatedAt: U1, lastError: null });
    });

    it("stays bounded: one previous record, however many launches", () => {
        const path = join(root, BEACON_FILENAME);
        let size = 0;
        for (let hour = 0; hour < 50; hour += 1) {
            const at = (minute: number) => new Date(Date.UTC(2026, 7, 6, 0, 0, 0) + hour * 3_600_000 + minute * 60_000).toISOString();
            noteLaunchStarted({ path, startedAt: at(0) });
            writeStatusBeacon(JSON.stringify(beacon({ loadedAt: at(1), updatedAt: at(2) })), { path, startedAt: at(0) });
            if (hour === 1) size = statSync(path).size;
        }
        const final = read(path);
        expect(final.previous.previous).toBeUndefined();
        expect(statSync(path).size).toBe(size);
    });

    it("never copies anything but timestamps and a known error code from a tampered file", () => {
        const path = join(root, BEACON_FILENAME);
        writeFileSync(path, JSON.stringify({
            ...beacon({ loadedAt: L1, updatedAt: U1 }),
            startedAt: "message text here",
            previous: { startedAt: S1, loadedAt: "hello", note: "a DM", lastError: { code: "said something", at: U1 } }
        }));
        noteLaunchStarted({ path, startedAt: S2 });
        const after = read(path);
        expect(after.previous).toEqual({ startedAt: null, loadedAt: L1, updatedAt: U1, lastError: null });
        expect(JSON.stringify(after)).not.toMatch(/message text|hello|a DM|said something/);
    });

    it("does nothing, and does not throw, with no file or no place for one", () => {
        expect(noteLaunchStarted({ path: join(root, BEACON_FILENAME), startedAt: S2 })).toBe(false);
        expect(existsSync(join(root, BEACON_FILENAME))).toBe(false);
        expect(noteLaunchStarted({ platform: "linux", startedAt: S2 })).toBe(false);
        writeFileSync(join(root, BEACON_FILENAME), "{half a fi");
        expect(noteLaunchStarted({ path: join(root, BEACON_FILENAME), startedAt: S2 })).toBe(false);
    });
});

/*
 * FIELD BUG 2026-12-11: an old patcher.js, run by Discord's desktop_core
 * loader, stamped startedAt (main process), threw, and the window never had
 * Subline. The first-start gate read startedAt as "Subline in the first
 * start". rendererAt is stamped only when Subline's code runs in the window,
 * on the login screen too (no login in CI), so the gate can require it.
 */
describe("rendererAt: Subline's code ran in Discord's window (0.2.15)", () => {
    const S1 = "2026-08-06T09:00:00.000Z";
    const S2 = "2026-08-06T10:00:00.000Z";
    const R2 = "2026-08-06T10:00:04.000Z";
    const L2 = "2026-08-06T10:00:30.000Z";
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

    it("stamped into this launch, after startedAt, with no plugin start (no login)", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon()), { path, startedAt: S1 });
        noteLaunchStarted({ path, startedAt: S2 });
        expect(read(path).rendererAt).toBeUndefined();
        expect(noteRendererStarted({ path, startedAt: S2, now: R2 })).toBe(true);
        const after = read(path);
        expect(after.startedAt).toBe(S2);
        expect(after.rendererAt).toBe(R2);
        // The load fields are still the earlier launch's: no login happened.
        expect(after.loadedAt).toBe(AT);
    });

    it("THE FIELD BUG: started and never in the window leaves no rendererAt", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon()), { path, startedAt: S1 });
        noteLaunchStarted({ path, startedAt: S2 });
        const file = read(path);
        expect(file.startedAt).toBe(S2);
        expect(file.rendererAt).toBeUndefined();
    });

    it("the first stamp of a launch is kept; the plugin's own beacon writes keep it", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon()), { path, startedAt: S2 });
        noteRendererStarted({ path, startedAt: S2, now: R2 });
        noteRendererStarted({ path, startedAt: S2, now: "2026-08-06T10:09:00.000Z" });
        expect(read(path).rendererAt).toBe(R2);
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L2, updatedAt: L2 })), { path, startedAt: S2 });
        expect(read(path).rendererAt).toBe(R2);
        // A renderer cannot set it: it is not part of the beacon it sends.
        writeStatusBeacon(JSON.stringify({ ...beacon({ loadedAt: L2, updatedAt: L2 }), rendererAt: "2026-08-06T23:00:00.000Z" }), { path, startedAt: S2 });
        expect(read(path).rendererAt).toBe(R2);
    });

    it("the next launch moves it into previous and starts without one", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon()), { path, startedAt: S1 });
        noteRendererStarted({ path, startedAt: S1, now: R2 });
        noteLaunchStarted({ path, startedAt: S2 });
        const file = read(path);
        expect(file.rendererAt).toBeUndefined();
        expect(file.previous.rendererAt).toBe(R2);
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L2, updatedAt: L2 })), { path, startedAt: S2 });
        expect(read(path).rendererAt).toBeUndefined();
    });

    it("a file still describing another launch is moved aside first", () => {
        const path = join(root, BEACON_FILENAME);
        writeStatusBeacon(JSON.stringify(beacon()), { path, startedAt: S1 });
        noteRendererStarted({ path, startedAt: S2, now: R2 });
        const file = read(path);
        expect(file.startedAt).toBe(S2);
        expect(file.rendererAt).toBe(R2);
        expect(file.previous.startedAt).toBe(S1);
    });

    it("no file, no platform, an unreadable file: false, never a throw", () => {
        expect(noteRendererStarted({ path: join(root, BEACON_FILENAME), startedAt: S2 })).toBe(false);
        expect(noteRendererStarted({ platform: "linux", startedAt: S2 })).toBe(false);
        writeFileSync(join(root, BEACON_FILENAME), "{not json");
        expect(noteRendererStarted({ path: join(root, BEACON_FILENAME), startedAt: S2 })).toBe(false);
    });

    it("the IPC export exists for the renderer (called with no path, so not called here: it would write the real file)", () => {
        expect(typeof nativeNoteRendererStarted).toBe("function");
    });
});

describe("a launch is recorded only for the Discord that stays (second launch)", () => {
    // Vencord loads native.ts before Discord's single-instance check. Opening
    // Discord while it runs starts a second process that loads Subline and
    // then quits. It must not stamp its start into the file: the next real
    // launch would then report a launch that never loaded ("launch-unloaded").
    const S1 = "2026-08-06T09:00:00.000Z";
    const L1 = "2026-08-06T09:00:05.000Z";
    const U1 = "2026-08-06T09:40:00.000Z";
    const S2 = "2026-08-06T10:00:00.000Z";
    const S3 = "2026-08-06T11:00:00.000Z";
    const L3 = "2026-08-06T11:00:06.000Z";
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
    const flush = () => new Promise(r => setTimeout(r, 0));

    /** A stand-in for Electron's `app`: ready on demand, a lock answer, a window event. */
    function fakeApp(lock: boolean | (() => boolean)) {
        let ready!: () => void;
        const readyP = new Promise<void>(r => { ready = r; });
        const listeners: Array<() => void> = [];
        return {
            app: {
                whenReady: () => readyP,
                hasSingleInstanceLock: () => (typeof lock === "function" ? lock() : lock),
                once: (_e: "browser-window-created", l: () => void) => { listeners.push(l); }
            },
            ready: async () => { ready(); await flush(); },
            openWindow: () => { for (const l of listeners.splice(0)) l(); }
        };
    }

    function runningLaunch(path: string) {
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L1, updatedAt: U1 })), { path, startedAt: S1 });
    }

    it("the primary instance records its start once Electron is ready", async () => {
        const path = join(root, BEACON_FILENAME);
        runningLaunch(path);
        const fake = fakeApp(true);
        noteLaunchWhenPrimary(fake.app, { path, startedAt: S2 });
        // Nothing at load: Discord's single-instance check has not run yet.
        expect(read(path).startedAt).toBe(S1);
        await fake.ready();
        expect(read(path).startedAt).toBe(S2);
        expect(read(path).previous).toEqual({ ...ME, startedAt: S1, loadedAt: L1, updatedAt: U1, lastError: null });
        // A window opening later does not record twice.
        const before = readFileSync(path, "utf8");
        fake.openWindow();
        expect(readFileSync(path, "utf8")).toBe(before);
    });

    it("a second launch that quits writes nothing, and the next real launch has no false unloaded record", async () => {
        const path = join(root, BEACON_FILENAME);
        runningLaunch(path);
        const before = readFileSync(path, "utf8");

        // Second launch: Discord's check fails, it hands over and quits. Ready
        // may or may not fire before it goes; no window opens either way.
        const second = fakeApp(false);
        noteLaunchWhenPrimary(second.app, { path, startedAt: S2 });
        await second.ready();
        expect(readFileSync(path, "utf8")).toBe(before);

        // The next real launch.
        const third = fakeApp(true);
        noteLaunchWhenPrimary(third.app, { path, startedAt: S3 });
        await third.ready();
        writeStatusBeacon(JSON.stringify(beacon({ loadedAt: L3, updatedAt: L3 })), { path, startedAt: S3 });
        const after = read(path);
        expect(after.previous).toEqual({ ...ME, startedAt: S1, loadedAt: L1, updatedAt: U1, lastError: null });
        expect(JSON.stringify(after)).not.toContain(S2);
    });

    it("a second launch that never reaches ready writes nothing", async () => {
        const path = join(root, BEACON_FILENAME);
        runningLaunch(path);
        const before = readFileSync(path, "utf8");
        noteLaunchWhenPrimary(fakeApp(false).app, { path, startedAt: S2 });
        await flush();
        expect(readFileSync(path, "utf8")).toBe(before);
    });

    it("records on the first window when this process holds no lock but stays (multi-instance)", async () => {
        const path = join(root, BEACON_FILENAME);
        runningLaunch(path);
        const fake = fakeApp(false);
        noteLaunchWhenPrimary(fake.app, { path, startedAt: S2 });
        await fake.ready();
        expect(read(path).startedAt).toBe(S1);
        fake.openWindow();
        expect(read(path).startedAt).toBe(S2);
    });

    it("never throws and never waits, whatever the app object does", async () => {
        const path = join(root, BEACON_FILENAME);
        runningLaunch(path);
        const broken = {
            whenReady: () => { throw new Error("no ready"); },
            hasSingleInstanceLock: () => { throw new Error("no lock"); },
            once: () => { throw new Error("no events"); }
        };
        expect(noteLaunchWhenPrimary(broken, { path, startedAt: S2 })).toBeUndefined();
        const rejecting = { ...fakeApp(true).app, whenReady: () => Promise.reject(new Error("quit before ready")) };
        expect(() => noteLaunchWhenPrimary(rejecting, { path, startedAt: S2 })).not.toThrow();
        const lockThrows = fakeApp(() => { throw new Error("lock gone"); });
        expect(() => noteLaunchWhenPrimary(lockThrows.app, { path, startedAt: S2 })).not.toThrow();
        await lockThrows.ready();
        expect(read(path).startedAt).toBe(S1);
        // Unwritable place: still no throw.
        const ok = fakeApp(true);
        noteLaunchWhenPrimary(ok.app, { platform: "linux", startedAt: S2 });
        await ok.ready();
    });
});
