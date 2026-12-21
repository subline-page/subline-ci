/**
 * Audit 2026-10-06 #1, #30, #48: Vencord's host-update hook (bundled in
 * Subline's patcher.js) copies our stub into a new Windows app-x.y.z folder
 * and nothing else. The build rewrites it to carry a FRESH marker too.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
    BEFORE_QUIT_ANCHOR,
    carryMarkerOnHostUpdate,
    MARKER_CARRY_BLOCK,
    PERSIST_ANCHOR,
    QUIT_HOOK_BLOCK,
    rewriteExactlyOnce
} from "../scripts/vencordRewrites.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const PINNED = readFileSync(join(here, "fixtures", "persistAfterDiscordUpdates.pinned.ts.txt"), "utf8");

describe("carryMarkerOnHostUpdate", () => {
    it("inserts the marker block right after the asar copy, in its own try", () => {
        const out = carryMarkerOnHostUpdate(PINNED);
        const copyAt = out.indexOf("copyFileSync(oldVencordAsar, newAppAsar);");
        // (sublinePatchWinHost, earlier in the file, names the marker too: look after the copy.)
        const markerAt = out.indexOf("subline-patch.json", copyAt);
        expect(copyAt).toBeGreaterThan(0);
        expect(markerAt).toBeGreaterThan(copyAt);
        // Its own try opens between the copy and the marker, and closes before
        // upstream's catch, so a marker failure never aborts the copy.
        const between = out.slice(copyAt, markerAt);
        expect(between).toContain("try {");
        const upstreamCatch = out.indexOf("[Vencord] Failed to repatch latest host update");
        expect(out.indexOf("[Subline] Could not carry the patch marker")).toBeLessThan(upstreamCatch);
        expect(out).toContain("readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from \"original-fs\"");
        // Upstream's guard against overwriting an existing _app.asar is kept.
        expect(out).toContain("existsSync(newAppAsarBackup)) return;");
        expect(out).toContain("Detected Host Update");
    });

    it("fails when the anchor is missing", () => {
        const moved = PINNED.replace(PERSIST_ANCHOR, PERSIST_ANCHOR.replace("copyFileSync", "copySync"));
        expect(() => carryMarkerOnHostUpdate(moved)).toThrow(/expected exactly one host-update rename and copy block, found 0/);
    });

    it("fails when the anchor appears twice", () => {
        const doubled = PINNED.replace(PERSIST_ANCHOR, PERSIST_ANCHOR + PERSIST_ANCHOR);
        expect(() => carryMarkerOnHostUpdate(doubled)).toThrow(/found 2/);
    });

    it("fails when the import line changed", () => {
        expect(() => carryMarkerOnHostUpdate(PINNED.replace("readdirSync, renameSync", "renameSync, readdirSync")))
            .toThrow(/original-fs import line, found 0/);
    });

    it("rewriteExactlyOnce does not interpret $ patterns in the replacement", () => {
        expect(rewriteExactlyOnce("a X b", "X", "$&$&", { file: "f", what: "x" })).toBe("a $&$& b");
    });
});

describe("the carried marker, executed", () => {
    let dir: string | null = null;
    afterEach(() => {
        if (dir !== null) rmSync(dir, { recursive: true, force: true });
        dir = null;
    });

    function runBlock(oldResources: string, resources: string): string[] {
        const errors: string[] = [];
        const fakeConsole = { error: (...args: unknown[]) => errors.push(String(args[0])) };
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const block = new Function(
            "existsSync", "readFileSync", "writeFileSync", "join", "oldResources", "resources", "newAppAsarBackup", "console",
            MARKER_CARRY_BLOCK
        );
        block(existsSync, readFileSync, writeFileSync, join, oldResources, resources, join(resources, "_app.asar"), fakeConsole);
        return errors;
    }

    function folders(): { oldResources: string; resources: string } {
        dir = mkdtempSync(join(tmpdir(), "subline-persist-"));
        const oldResources = join(dir, "app-1.0.9258", "resources");
        const resources = join(dir, "app-1.0.9259", "resources");
        for (const d of [oldResources, resources]) {
            rmSync(d, { recursive: true, force: true });
            mkdirSync(d, { recursive: true });
        }
        return { oldResources, resources };
    }

    const OLD_MARKER = {
        format: 2,
        product: "subline",
        productVersion: "0.2.2",
        loaderPath: "C:\\Users\\Ada\\AppData\\Local\\Subline\\mod\\patcher.js",
        pluginBuildId: "abc123",
        discordVersion: "1.0.9258",
        backupPath: "C:\\old\\_app.asar",
        patchedAt: "2026-09-01T00:00:00.000Z"
    };

    it("writes a fresh marker for the new folder: new version, new backup path, new time", () => {
        const { oldResources, resources } = folders();
        writeFileSync(join(oldResources, "subline-patch.json"), JSON.stringify(OLD_MARKER));
        writeFileSync(join(resources, "build_info.json"), JSON.stringify({ version: "1.0.9259", releaseChannel: "stable" }));
        const before = Date.now();
        expect(runBlock(oldResources, resources)).toEqual([]);
        const carried = JSON.parse(readFileSync(join(resources, "subline-patch.json"), "utf8"));
        expect(carried.discordVersion).toBe("1.0.9259");
        expect(carried.backupPath).toBe(join(resources, "_app.asar"));
        expect(Date.parse(carried.patchedAt)).toBeGreaterThanOrEqual(before - 1000);
        expect(carried.loaderPath).toBe(OLD_MARKER.loaderPath);
        expect(carried.pluginBuildId).toBe("abc123");
        expect(carried.format).toBe(2);
        expect(carried.productVersion).toBe("0.2.2");
    });

    it("keeps the old version when the new build_info.json cannot be read", () => {
        const { oldResources, resources } = folders();
        writeFileSync(join(oldResources, "subline-patch.json"), JSON.stringify(OLD_MARKER));
        expect(runBlock(oldResources, resources)).toEqual([]);
        const carried = JSON.parse(readFileSync(join(resources, "subline-patch.json"), "utf8"));
        expect(carried.discordVersion).toBe("1.0.9258");
        expect(carried.backupPath).toBe(join(resources, "_app.asar"));
    });

    it("writes nothing when there is no marker, an unparseable one, or someone else's", () => {
        const { oldResources, resources } = folders();
        expect(runBlock(oldResources, resources)).toEqual([]);
        expect(existsSync(join(resources, "subline-patch.json"))).toBe(false);

        writeFileSync(join(oldResources, "subline-patch.json"), "{ not json");
        const errors = runBlock(oldResources, resources);
        expect(errors[0]).toContain("[Subline] Could not carry the patch marker");
        expect(existsSync(join(resources, "subline-patch.json"))).toBe(false);

        writeFileSync(join(oldResources, "subline-patch.json"), JSON.stringify({ ...OLD_MARKER, product: "other" }));
        expect(runBlock(oldResources, resources)).toEqual([]);
        expect(existsSync(join(resources, "subline-patch.json"))).toBe(false);
    });

    it("never throws out of the block, so the stub copy before it stands", () => {
        const { oldResources } = folders();
        writeFileSync(join(oldResources, "subline-patch.json"), JSON.stringify(OLD_MARKER));
        // The new folder does not exist: the write fails inside the block's own try.
        const errors = runBlock(oldResources, join(dir!, "gone", "resources"));
        expect(errors[0]).toContain("[Subline] Could not carry the patch marker");
    });
});

describe("the quit hook (audit 2026-10-06 #28)", () => {
    let dir: string | null = null;
    afterEach(() => {
        if (dir !== null) rmSync(dir, { recursive: true, force: true });
        dir = null;
    });

    it("sits inside upstream's Windows/Linux block, right after before-quit", () => {
        const out = carryMarkerOnHostUpdate(PINNED);
        expect(out.indexOf("if (process.platform === \"win32\") app.on(\"will-quit\"")).toBeGreaterThan(out.indexOf(BEFORE_QUIT_ANCHOR));
        expect(out).toContain('import { spawn as sublineSpawn } from "child_process";');
        expect(out).toContain('if (process.platform === "win32") app.on("will-quit"');
    });

    it("fails the build when the before-quit line moved", () => {
        expect(() => carryMarkerOnHostUpdate(PINNED.replace(BEFORE_QUIT_ANCHOR, ""))).toThrow(/before-quit line, found 0/);
    });

    function runHook(env: Record<string, string | undefined>, spawnImpl: (...args: unknown[]) => { unref(): void }): { errors: string[]; handler: (() => void) | null } {
        const errors: string[] = [];
        let handler: (() => void) | null = null;
        const app = { on: (event: string, fn: () => void) => { if (event === "will-quit") handler = fn; } };
        const fakeProcess = { platform: "win32", env, pid: 4242 };
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const block = new Function("app", "existsSync", "writeFileSync", "join", "sublineSpawn", "process", "console", QUIT_HOOK_BLOCK);
        block(app, existsSync, writeFileSync, join, spawnImpl, fakeProcess, { error: (...args: unknown[]) => errors.push(String(args[0])) });
        return { errors, get handler() { return handler; } } as { errors: string[]; handler: (() => void) | null };
    }

    it("on a real quit: notes the time in Subline's folder and starts the helper task, detached and hidden", () => {
        dir = mkdtempSync(join(tmpdir(), "subline-quit-"));
        mkdirSync(join(dir, "Subline"));
        const spawned: unknown[][] = [];
        const hook = runHook({ LOCALAPPDATA: dir }, (...args) => { spawned.push(args); return { unref: () => {} }; });
        hook.handler!();
        expect(hook.errors).toEqual([]);
        expect(spawned).toEqual([["schtasks.exe", ["/Run", "/TN", "\\Subline\\Helper"], { detached: true, stdio: "ignore", windowsHide: true }]]);
        const note = JSON.parse(readFileSync(join(dir, "Subline", "discord-quit.json"), "utf8"));
        expect(note.pid).toBe(4242);
        expect(typeof note.at).toBe("number");
    });

    it("does nothing for an account without Subline, and never throws", () => {
        dir = mkdtempSync(join(tmpdir(), "subline-quit-"));
        let spawned = 0;
        const none = runHook({ LOCALAPPDATA: dir }, () => { spawned += 1; return { unref: () => {} }; });
        none.handler!();
        expect(spawned).toBe(0);
        mkdirSync(join(dir, "Subline"));
        const failing = runHook({ LOCALAPPDATA: dir }, () => { throw new Error("ENOENT schtasks"); });
        expect(() => failing.handler!()).not.toThrow();
        expect(failing.errors[0]).toContain("[Subline] Could not start the background helper on quit");
    });
});

describe("the built loader", () => {
    const patcher = join(here, "..", "build", "mod", "patcher.js");
    it.skipIf(!existsSync(patcher))("carries the marker rewrite next to upstream's host-update repatch", () => {
        const source = readFileSync(patcher, "utf8");
        expect(source).toContain("Detected Host Update");
        expect(source).toContain("subline-patch.json");
        expect(source).toContain("[Subline] Could not carry the patch marker");
        expect(source).toContain("discord-quit.json");
    });
});

/* ------------------------------------------------------------------------ *
 * macOS: Discord's desktop_core (0.2.15), executed. NEVER under an .app.
 * ------------------------------------------------------------------------ */
describe("the macOS desktop_core hook inside Discord, executed", () => {
    let dir: string | null = null;
    afterEach(() => {
        if (dir !== null) rmSync(dir, { recursive: true, force: true });
        dir = null;
        delete (globalThis as Record<string, unknown>).__sublineCoreDir;
        delete (globalThis as Record<string, unknown>).__sublineLoaderPath;
    });

    async function load() {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const { MAC_CORE_FUNCTION } = await import("../scripts/vencordRewrites.mjs");
        const errors: string[] = [];
        const fakeConsole = { error: (...args: unknown[]) => errors.push(args.map(String).join(" ")), info: () => {} };
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const make = new Function(
            "existsSync", "readFileSync", "writeFileSync", "readdirSync", "renameSync", "statSync", "unlinkSync",
            "openSync", "closeSync", "join", "dirname", "basename", "console", "process",
            `${MAC_CORE_FUNCTION}\nreturn sublinePatchMacCores;`
        );
        const fn = make(fs.existsSync, fs.readFileSync, fs.writeFileSync, fs.readdirSync, fs.renameSync, fs.statSync, fs.unlinkSync,
            fs.openSync, fs.closeSync, path.join, path.dirname, path.basename, fakeConsole, { pid: 4242 }) as (resources: string, home: string, why?: string) => string[];
        return { fn, errors };
    }

    const ORIGINAL = "module.exports = require('./core.asar');";
    const BIG = Buffer.alloc(200 * 1024, 7);

    /** Every file under a folder with its bytes, for "nothing changed in the .app". */
    function snapshot(root: string): Map<string, string> {
        const out = new Map<string, string>();
        const walk = (d: string) => {
            for (const name of readdirSync(d)) {
                const p = join(d, name);
                if (statSync(p).isDirectory()) walk(p);
                else out.set(p, readFileSync(p).toString("base64"));
            }
        };
        walk(root);
        return out;
    }

    /** A home with Subline's loader and Discord copies in the launcher layout; the running one loaded Subline from its core. */
    function machine(runningVersion = "0.0.425") {
        dir = mkdtempSync(join(tmpdir(), "subline-maccore-"));
        const home = join(dir, "home");
        const sublineDir = join(home, "Library", "Application Support", "Subline");
        const loader = join(sublineDir, "mod", "patcher.js");
        mkdirSync(join(loader, ".."), { recursive: true });
        writeFileSync(loader, "// loader");
        const branch = join(home, "Library", "Application Support", "discord");
        const host = (version: string, opts: { plist?: boolean; core?: string | null; staging?: boolean; coreN?: number } = {}) => {
            const folder = opts.staging ? `.app-${version}.installing` : `app-${version}`;
            const app = join(branch, folder, "Discord.app");
            const resources = join(app, "Contents", "Resources");
            mkdirSync(join(app, "Contents", "_CodeSignature"), { recursive: true });
            writeFileSync(join(app, "Contents", "_CodeSignature", "CodeResources"), "sealed");
            if (opts.plist !== false) writeFileSync(join(app, "Contents", "Info.plist"), "<plist/>");
            mkdirSync(resources, { recursive: true });
            writeFileSync(join(resources, "app.asar"), BIG);
            writeFileSync(join(resources, "build_info.json"), JSON.stringify({ version }));
            const core = join(branch, folder, "modules", `discord_desktop_core-${opts.coreN ?? 1}`, "discord_desktop_core");
            if (opts.core !== null) {
                mkdirSync(core, { recursive: true });
                writeFileSync(join(core, "index.js"), opts.core ?? ORIGINAL);
                writeFileSync(join(core, "core.asar"), BIG);
            }
            return { app, resources, core };
        };
        const running = host(runningVersion);
        return { home, branch, host, loader, sublineDir, running };
    }

    async function loaderFor(path: string): Promise<string> {
        const { coreLoaderSource } = await import("../src/patcher/core.js");
        return coreLoaderSource(path);
    }

    function runningFromCore(m: ReturnType<typeof machine>) {
        writeFileSync(join(m.running.core, "subline-patch.json"), JSON.stringify({ format: 2, product: "subline", loaderPath: m.loader, pluginBuildId: "b1", discordVersion: "0.0.425" }));
        (globalThis as Record<string, unknown>).__sublineCoreDir = m.running.core;
        (globalThis as Record<string, unknown>).__sublineLoaderPath = m.loader;
    }

    it("gives the running and every NEWER copy's desktop_core Subline's loader (byte-identical to the installer's), keeps Discord's own as _index.js, writes a marker, records it, and never changes a byte under an .app", async () => {
        const { fn, errors } = await load();
        const m = machine();
        runningFromCore(m);
        writeFileSync(join(m.running.core, "index.js"), await loaderFor(m.loader));
        const next = m.host("0.0.426");
        const older = m.host("0.0.424");
        const apps = [m.running.app, next.app, older.app].map(snapshot);
        expect(fn(m.running.resources, m.home, "host-updated")).toEqual([next.core]);
        expect(readFileSync(join(next.core, "index.js"), "utf8")).toBe(await loaderFor(m.loader));
        expect(readFileSync(join(next.core, "_index.js"), "utf8")).toBe(ORIGINAL);
        const marker = JSON.parse(readFileSync(join(next.core, "subline-patch.json"), "utf8"));
        expect(marker).toMatchObject({ product: "subline", loaderPath: m.loader, discordVersion: "0.0.426", backupPath: join(next.core, "_index.js") });
        expect(readFileSync(join(older.core, "index.js"), "utf8")).toBe(ORIGINAL);
        expect(existsSync(join(next.core, ".subline-index.js.tmp"))).toBe(false);
        expect(existsSync(join(next.core, ".subline-patching"))).toBe(false);
        expect(errors).toEqual([]);
        expect([m.running.app, next.app, older.app].map(snapshot)).toEqual(apps);
        const record = JSON.parse(readFileSync(join(m.sublineDir, "mac-host-patch.json"), "utf8"));
        expect(record.attempts).toEqual([{ target: next.core, ok: true }]);
        // Twice is once, and an idle look writes no record.
        rmSync(join(m.sublineDir, "mac-host-patch.json"));
        expect(fn(m.running.resources, m.home, "before-quit")).toEqual([]);
        expect(existsSync(join(m.sublineDir, "mac-host-patch.json"))).toBe(false);
    });

    it("an older Subline's app.asar stub (0.2.14) is left exactly as it is; the core gets Subline from the stub's marker", async () => {
        const { fn } = await load();
        const m = machine();
        // The 0.2.14 layout inside the running app: stub, _app.asar, marker.
        writeFileSync(join(m.running.resources, "_app.asar"), BIG);
        writeFileSync(join(m.running.resources, "app.asar"), "stub: require /Subline/mod/patcher.js");
        writeFileSync(join(m.running.resources, "subline-patch.json"), JSON.stringify({ format: 2, product: "subline", loaderPath: m.loader, pluginBuildId: "b1" }));
        const before = snapshot(m.running.app);
        for (const why of ["start", "host-updated", "before-quit"]) fn(m.running.resources, m.home, why);
        expect(snapshot(m.running.app)).toEqual(before);
        expect(readFileSync(join(m.running.core, "index.js"), "utf8")).toBe(await loaderFor(m.loader));
    });

    it("a new module version (discord_desktop_core-2) gets Subline too; staging folders, half-written copies and another mod's index.js never", async () => {
        const { fn } = await load();
        const m = machine();
        runningFromCore(m);
        const v2 = m.host("0.0.425", { coreN: 2 });
        const staging = m.host("0.0.427", { staging: true });
        const half = m.host("0.0.428", { plist: false });
        const bd = m.host("0.0.429", { core: "require(\"/Users/x/Library/Application Support/BetterDiscord/data/betterdiscord.asar\");\nmodule.exports = require(\"./core.asar\");" });
        const done = fn(m.running.resources, m.home, "start");
        expect(done).toContain(v2.core);
        expect(done).toContain(m.running.core);
        expect(readFileSync(join(staging.core, "index.js"), "utf8")).toBe(ORIGINAL);
        expect(readFileSync(join(half.core, "index.js"), "utf8")).toBe(ORIGINAL);
        expect(readFileSync(join(bd.core, "index.js"), "utf8")).toContain("betterdiscord.asar");
    });

    it("does nothing from a Discord that is not Subline's, when Subline's loader is gone, or for an account without Subline", async () => {
        const { fn } = await load();
        const m = machine();
        const next = m.host("0.0.426");
        expect(fn(m.running.resources, m.home, "start")).toEqual([]);
        runningFromCore(m);
        rmSync(m.loader);
        delete (globalThis as Record<string, unknown>).__sublineLoaderPath;
        expect(fn(m.running.resources, m.home, "start")).toEqual([]);
        writeFileSync(m.loader, "// back");
        rmSync(m.sublineDir, { recursive: true, force: true });
        expect(fn(m.running.resources, m.home, "start")).toEqual([]);
        expect(readFileSync(join(next.core, "index.js"), "utf8")).toBe(ORIGINAL);
    });

    it("one writer at a time: a fresh lock (the helper is writing) is left alone and recorded; a stale one is taken", async () => {
        const { fn } = await load();
        const m = machine();
        runningFromCore(m);
        const next = m.host("0.0.426");
        writeFileSync(join(next.core, ".subline-patching"), "");
        fn(m.running.resources, m.home, "start");
        expect(readFileSync(join(next.core, "index.js"), "utf8")).toBe(ORIGINAL);
        const record = JSON.parse(readFileSync(join(m.sublineDir, "mac-host-patch.json"), "utf8"));
        expect(record.attempts.some((a: { code?: string }) => a.code === "LOCKED")).toBe(true);
        const old = new Date(Date.now() - 10 * 60 * 1000);
        utimesSync(join(next.core, ".subline-patching"), old, old);
        expect(fn(m.running.resources, m.home, "start")).toEqual([next.core]);
    });

    it("is wired in front of upstream's platform block, for macOS only, on host-updated, before-quit and 30 s after start", () => {
        const out = carryMarkerOnHostUpdate(PINNED);
        const mac = out.indexOf("if (process.platform === \"darwin\" && !process.env.DISABLE_UPDATER_AUTO_PATCHING)");
        expect(mac).toBeGreaterThan(0);
        expect(mac).toBeLessThan(out.indexOf("if (process.platform === \"win32\" || process.platform === \"linux\")"));
        const block = out.slice(mac, out.indexOf("if (process.platform === \"win32\" || process.platform === \"linux\")"));
        expect(block).toContain("argArray[0] === \"host-updated\"");
        expect(block).toContain("app.on(\"before-quit\"");
        expect(block).toContain("30 * 1000");
        expect(out).toContain("function sublinePatchMacCores(resources, home, why)");
        expect(out).not.toContain("sublinePatchMacHosts");
    });

    it("the mod's loader text is byte-identical to the installer's coreLoaderSource, for awkward paths too", async () => {
        const { MAC_CORE_FUNCTION } = await import("../scripts/vencordRewrites.mjs");
        const body = MAC_CORE_FUNCTION.slice(MAC_CORE_FUNCTION.indexOf("const sublineCoreLoader"), MAC_CORE_FUNCTION.indexOf("const readSmall"));
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const modLoader = new Function(`${body}\nreturn sublineCoreLoader;`)() as (path: string) => string;
        for (const path of ["/Users/a/Library/Application Support/Subline/mod/patcher.js", "/Users/o'b \"q\"/Subline/mod/patcher.js", "/Users/ü/日本/Subline/mod/patcher.js"]) {
            expect(modLoader(path)).toBe(await loaderFor(path));
        }
    });
});

describe("patcher.ts also runs from Discord's desktop_core (macOS, 0.2.15)", () => {
    const PATCHER = readFileSync(join(here, "fixtures", "vencordPatcher.pinned.ts.txt"), "utf8");

    it("in desktop_core mode it neither looks for nor loads another app.asar; elsewhere it is upstream's code", async () => {
        const { coreEntryMode, loadPersistOnMac } = await import("../scripts/vencordRewrites.mjs");
        const out = coreEntryMode(loadPersistOnMac(PATCHER));
        expect(out).toContain("const sublineCoreEntry = (globalThis as any).__sublineEntry === \"desktop_core\";");
        expect(out).toContain("(globalThis as any).__sublineLoaded = true;");
        const guardStart = out.indexOf("if (!sublineCoreEntry) {");
        expect(out.indexOf("app.setAppPath(asarPath);")).toBeGreaterThan(guardStart);
        expect(out).toContain("if (!sublineCoreEntry) {\n    console.log(\"[Vencord] Loading original Discord app.asar\");\n    require(require.main!.filename);\n}");
        // BrowserWindow is patched in both modes (outside the guards).
        expect(out.indexOf("class BrowserWindow extends electron.BrowserWindow")).toBeGreaterThan(out.indexOf("app.setAppPath(asarPath);\n}"));
        expect(() => coreEntryMode(out)).toThrow();
    });
});

describe("Vencord's patcher.ts loads the host hook on macOS too (run 47250629060)", () => {
    const PATCHER = readFileSync(join(here, "fixtures", "vencordPatcher.pinned.ts.txt"), "utf8");

    it("the pinned patcher.ts loads persistAfterDiscordUpdates on win32/linux only, so the rewrite is needed", async () => {
        const { loadPersistOnMac } = await import("../scripts/vencordRewrites.mjs");
        expect(PATCHER).toContain("if (process.platform === \"win32\" || process.platform === \"linux\") {\n        require(\"./persistAfterDiscordUpdates\");");
        const out = loadPersistOnMac(PATCHER);
        expect(out).toContain("if (process.platform === \"win32\" || process.platform === \"linux\" || process.platform === \"darwin\") {\n        require(\"./persistAfterDiscordUpdates\");");
        // Exactly one change; a second rewrite refuses (the anchor is gone).
        expect(out.split("\n").length).toBe(PATCHER.split("\n").length);
        expect(() => loadPersistOnMac(out)).toThrow();
    });

    it("inside the persist file, the win32/linux block keeps its own check, so macOS runs only the darwin block", () => {
        const out = carryMarkerOnHostUpdate(PINNED);
        const mac = out.indexOf("if (process.platform === \"darwin\" && !process.env.DISABLE_UPDATER_AUTO_PATCHING) {");
        const winLinux = out.indexOf("if (process.platform === \"win32\" || process.platform === \"linux\") {");
        expect(mac).toBeGreaterThan(-1);
        expect(winLinux).toBeGreaterThan(mac);
    });
});
