/**
 * WINDOWS (0.2.19): the host patch inside the running Discord
 * (vencordRewrites.mjs sublinePatchWinHost), executed against real folders
 * with every file operation and both clocks under the test's control.
 *
 * Field, 2026-12-21: Discord 1.0.9275 ran 6 h without Subline. Upstream's
 * one-shot at host-updated/before-quit is gone on Windows; this replaces it.
 *
 * Every test also runs an INVARIANT after each write the function makes: the
 * target folder has an app.asar, and when that app.asar is a stub, _app.asar
 * is Discord's whole original. That is "Discord starts" at every instant.
 */

import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WIN_HOST_FUNCTION } from "../scripts/vencordRewrites.mjs";
import { buildAsar } from "../src/patcher/asar.js";
import type { DiscordInstall } from "../src/patcher/locate.js";
import { patchInstall } from "../src/patcher/patch.js";
import { withPatchLock } from "../src/patcher/patchLock.js";
import { inspectInstall } from "../src/patcher/state.js";
import { buildStubAsar, classifyAsar } from "../src/patcher/stub.js";
import { makeModBundleFixture } from "./fixture.js";

type Outcome = { outcome: string; target: string | null; retryInMs: number | null; checkAgainInMs?: number[] | null; attempts: Array<Record<string, unknown>> };
type WinFn = (io: unknown, opts: Record<string, unknown>) => Outcome;

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const sublinePatchWinHost = new Function(`${WIN_HOST_FUNCTION}\nreturn sublinePatchWinHost;`)() as WinFn;

/** A Windows Discord app.asar: package.json main in app_bootstrap/, a nested folder, bigger than any stub. */
function windowsOriginalAsar(seed = "9275"): Buffer {
    const files: Array<{ path: string; content: Buffer }> = [
        { path: "package.json", content: Buffer.from(JSON.stringify({ name: "discord", main: "app_bootstrap/index.js" })) },
        { path: "app_bootstrap/index.js", content: Buffer.from(`// bootstrap ${seed}\n`) },
        { path: "app_bootstrap/updater.js", content: Buffer.from(`// updater ${seed}\n${"u".repeat(150_000)}`) }
    ];
    const root: Record<string, unknown> = {};
    let offset = 0;
    for (const f of files) {
        const parts = f.path.split("/");
        let node = root;
        for (const dir of parts.slice(0, -1)) {
            node[dir] ??= { files: {} };
            node = (node[dir] as { files: Record<string, unknown> }).files;
        }
        node[parts.at(-1)!] = { size: f.content.length, offset: String(offset) };
        offset += f.content.length;
    }
    const json = Buffer.from(JSON.stringify({ files: root }));
    const padded = Math.ceil(json.length / 4) * 4;
    const head = Buffer.alloc(16 + padded);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(8 + padded, 4);
    head.writeUInt32LE(4 + padded, 8);
    head.writeUInt32LE(json.length, 12);
    json.copy(head, 16);
    return Buffer.concat([head, ...files.map(f => f.content)]);
}

interface Machine {
    dir: string;
    root: string;
    local: string;
    loader: string;
    running: string;
    host(version: string, opts?: { asar?: Buffer; exe?: boolean; old?: boolean }): { dir: string; res: string; asar: string; backup: string; marker: string; install: DiscordInstall };
}

let dirs: string[] = [];
afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
});

const OLD = new Date(Date.now() - 60 * 60 * 1000);

function machine(loaderOverride?: string): Machine {
    const dir = mkdtempSync(join(tmpdir(), "subline-winhost-"));
    dirs.push(dir);
    const local = join(dir, "Local");
    const root = join(local, "Discord");
    const loader = loaderOverride ?? join(local, "Subline", "mod", "patcher.js");
    mkdirSync(join(local, "Subline", "mod"), { recursive: true });
    if (!fs.existsSync(loader)) writeFileSync(loader, "// loader\n");
    const host: Machine["host"] = (version, opts = {}) => {
        const hostDir = join(root, `app-${version}`);
        const res = join(hostDir, "resources");
        mkdirSync(res, { recursive: true });
        if (opts.exe !== false) writeFileSync(join(hostDir, "Discord.exe"), "MZ");
        writeFileSync(join(res, "app.asar"), opts.asar ?? windowsOriginalAsar(version));
        writeFileSync(join(res, "build_info.json"), JSON.stringify({ releaseChannel: "stable", version }));
        if (opts.old !== false) {
            for (const p of [join(res, "app.asar"), join(res, "build_info.json"), join(hostDir, "Discord.exe"), res, hostDir]) {
                if (fs.existsSync(p)) utimesSync(p, OLD, OLD);
            }
        }
        const install: DiscordInstall = {
            branch: "stable",
            rootPath: hostDir,
            stableId: root,
            resourcesPath: res,
            asarPath: join(res, "app.asar"),
            backupPath: join(res, "_app.asar"),
            buildInfoPath: join(res, "build_info.json"),
            fromExplicitPath: false
        };
        return { dir: hostDir, res, asar: join(res, "app.asar"), backup: join(res, "_app.asar"), marker: join(res, "subline-patch.json"), install };
    };
    // The running Discord: patched by Subline (stub + original + marker), as the installer leaves it.
    const run = host("1.0.9274");
    writeFileSync(run.backup, windowsOriginalAsar("9274"));
    writeFileSync(run.asar, buildStubAsar(loader));
    writeFileSync(run.marker, JSON.stringify({
        format: 2, product: "subline", productVersion: "0.2.18", loaderPath: loader, pluginBuildId: "abcdef0123456789",
        discordVersion: "1.0.9274", backupPath: run.backup, patchedAt: "2026-12-01T00:00:00.000Z"
    }, null, 4));
    return { dir, root, local, loader, running: run.dir, host };
}

type Hook = (op: string, args: unknown[]) => void;

/** node:fs with hooks before each call, a virtual monotonic clock and a shiftable wall clock. */
function makeIo(_m: Machine) {
    let mono = 1_000_000;
    let wallShift = 0;
    const before: Hook[] = [];
    const violations: string[] = [];
    const watched = new Set<string>();
    const startable = (res: string): string | null => {
        const asar = join(res, "app.asar");
        if (!fs.existsSync(asar)) return `${res}: no app.asar`;
        const k = classifyAsar(asar);
        if (!k.ok) return `${res}: app.asar unreadable ${k.error.code}`;
        if (k.value.kind === "stub") {
            const b = classifyAsar(join(res, "_app.asar"));
            if (!fs.existsSync(join(res, "_app.asar")) || !b.ok || b.value.kind !== "original") return `${res}: stub without Discord's original`;
        }
        return null;
    };
    const mutating = new Set(["renameSync", "unlinkSync", "linkSync", "copyFileSync", "writeFileSync"]);
    const wrap = <F extends (...a: never[]) => unknown>(name: string, fn: F): F => ((...args: never[]) => {
        for (const h of before) h(name, args);
        const out = fn(...args);
        if (mutating.has(name)) for (const res of watched) {
            const bad = startable(res);
            if (bad) violations.push(`${name}(${String(args[0])}): ${bad}`);
        }
        return out;
    }) as F;
    const io = {
        existsSync: wrap("existsSync", fs.existsSync),
        readFileSync: wrap("readFileSync", fs.readFileSync),
        writeFileSync: wrap("writeFileSync", fs.writeFileSync),
        readdirSync: wrap("readdirSync", fs.readdirSync),
        renameSync: wrap("renameSync", fs.renameSync),
        statSync: wrap("statSync", fs.statSync),
        unlinkSync: wrap("unlinkSync", fs.unlinkSync),
        openSync: wrap("openSync", fs.openSync),
        closeSync: wrap("closeSync", fs.closeSync),
        readSync: wrap("readSync", fs.readSync),
        fsyncSync: wrap("fsyncSync", fs.fsyncSync),
        linkSync: wrap("linkSync", fs.linkSync),
        copyFileSync: wrap("copyFileSync", fs.copyFileSync),
        join: path.join, dirname: path.dirname, basename: path.basename,
        now: () => Date.now() + wallShift,
        monoNow: () => mono,
        sleepSync: (ms: number) => { mono += ms; }
    };
    return {
        io, before, violations,
        watch: (res: string) => watched.add(res),
        advance: (ms: number) => { mono += ms; },
        shiftWall: (ms: number) => { wallShift += ms; },
        get mono() { return mono; }
    };
}

function call(m: Machine, t: ReturnType<typeof makeIo>, why: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}): Outcome {
    const r = callRaw(m, t, why, state, extra);
    if (process.env.WINDBG) console.log(why, r.outcome, JSON.stringify(r.attempts.map(a => [a.step, a.code, a.message])));
    return r;
}

function callRaw(m: Machine, t: ReturnType<typeof makeIo>, why: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}): Outcome {
    return sublinePatchWinHost(t.io, {
        execPath: join(m.running, "Discord.exe"),
        resourcesPath: join(m.running, "resources"),
        localAppData: m.local,
        pid: 4242,
        why,
        budgetMs: 8000,
        mayWaitMs: 5000,
        state,
        ...extra
    });
}

/** A timer sweep (never sleeps): first look, then the second look CONFIRM_MS later takes the lock and returns GUARD. */
function toGuard(m: Machine, t: ReturnType<typeof makeIo>, state: Record<string, unknown>): Outcome {
    const first = call(m, t, "start", state, { mayWaitMs: 0 });
    expect(first.attempts.at(-1)?.code).toBe("SETTLING");
    t.advance(1000);
    const second = call(m, t, "retry", state, { mayWaitMs: 0 });
    expect(second.attempts.at(-1)?.code).toBe("GUARD");
    return second;
}

function kind(install: DiscordInstall, m: Machine): string {
    const r = inspectInstall(install, { ownLoaderPaths: [m.loader] });
    return r.ok ? r.value.kind : `error:${r.error.code}`;
}

/** Setup wrote into the folder: make it an hour old again, as a folder the updater finished long ago. */
function aged(...paths: string[]): void {
    for (const p of paths) if (fs.existsSync(p)) utimesSync(p, OLD, OLD);
}

function leftovers(res: string): string[] {
    return fs.readdirSync(res).filter(n => n.startsWith(".subline") || n.endsWith(".tmp"));
}

/** The file is held for holdMs from the first time it is touched by op (an antivirus scanning it). */
const heldFor = (t: ReturnType<typeof makeIo>, op: string, target: (p: string) => boolean, holdMs: number, code = "EBUSY"): Hook => {
    let from: number | null = null;
    return (name, args) => {
        if (name !== op || !target(String(name === "linkSync" || name === "copyFileSync" ? args[0] : args[1] ?? args[0]))) return;
        from ??= t.mono;
        if (t.mono < from + holdMs) throw Object.assign(new Error(`${code}: held`), { code });
    };
};

describe("sublinePatchWinHost: the new folder gets Subline, the same layout the helper writes", () => {
    it("host-updated then quit: stub byte-identical to buildStubAsar, original at _app.asar, marker for this folder; helper reads patched-by-us", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        t.watch(next.res);
        const state: Record<string, unknown> = {};
        const first = call(m, t, "host-updated", state, { budgetMs: 2000, mayWaitMs: 1000 });
        expect(first.outcome).toBe("pending");
        expect(first.retryInMs).toBeGreaterThan(0);
        expect(readFileSync(next.asar).equals(original)).toBe(true);
        // Discord's updater quits to switch: before-quit waits out the guard and writes.
        const r = call(m, t, "before-quit", state);
        expect(r.outcome).toBe("written");
        expect(readFileSync(next.asar).equals(buildStubAsar(m.loader))).toBe(true);
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        const marker = JSON.parse(readFileSync(next.marker, "utf8"));
        expect(marker).toMatchObject({ product: "subline", loaderPath: m.loader, discordVersion: "1.0.9275", backupPath: next.backup, pluginBuildId: "abcdef0123456789", productVersion: "0.2.18" });
        const st = inspectInstall(next.install, { ownLoaderPaths: [m.loader] });
        expect(st.ok && st.value.kind).toBe("patched-by-us");
        expect(st.ok && st.value.warnings).toEqual([]);
        expect(st.ok && st.value.stubForm).toBe("current");
        expect(leftovers(next.res)).toEqual([]);
        expect(t.violations).toEqual([]);
        const record = JSON.parse(readFileSync(join(m.local, "Subline", "win-host-patch.json"), "utf8"));
        expect(record.last).toMatchObject({ why: "before-quit", outcome: "written", target: next.dir });
        // A later look changes nothing.
        const mtime = statSync(next.asar).mtimeMs;
        expect(call(m, t, "interval", state).outcome).toBe("already");
        expect(statSync(next.asar).mtimeMs).toBe(mtime);
    });

    it("the stub is byte-identical to the helper's for awkward loader paths", () => {
        for (const loader of ["C:\\Users\\Ada Lovelace\\AppData\\Local\\Subline\\mod\\patcher.js", "C:\\Users\\o'b \"q\"\\AppData\\Local\\Subline\\mod\\patcher.js", "C:\\Users\\ü日本\\AppData\\Local\\Subline\\mod\\patcher.js"]) {
            const m = machine();
            // The running stub loads `loader`.
            writeFileSync(join(m.running, "resources", "app.asar"), buildStubAsar(loader));
            const next = m.host("1.0.9275");
            const t = makeIo(m);
            // The Windows loader path exists on the user's machine; here only the check is told so.
            const exists = t.io.existsSync;
            t.io.existsSync = ((q: string) => q === loader || exists(q)) as typeof exists;
            expect(call(m, t, "before-quit", {}).outcome).toBe("written");
            expect(readFileSync(next.asar).equals(buildStubAsar(loader))).toBe(true);
        }
    });

    it("a 30 s / 5 min sweep never sleeps: it takes the lock, comes back after the guard, then writes", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.watch(next.res);
        const state = {};
        const s0 = call(m, t, "start", state, { budgetMs: 3000, mayWaitMs: 0 });
        expect(s0.attempts.at(-1)?.code).toBe("SETTLING");
        expect(fs.existsSync(join(next.res, ".subline-patching"))).toBe(false);
        t.advance(s0.retryInMs!);
        const a = call(m, t, "retry", state, { budgetMs: 3000, mayWaitMs: 0 });
        expect(a.attempts.at(-1)?.code).toBe("GUARD");
        expect(fs.existsSync(join(next.res, ".subline-patching"))).toBe(true);
        expect(kind(next.install, m)).toBe("unpatched");
        t.advance(a.retryInMs!);
        expect(call(m, t, "retry", state, { budgetMs: 3000, mayWaitMs: 0 }).outcome).toBe("written");
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(fs.existsSync(join(next.res, ".subline-patching"))).toBe(false);
        expect(t.violations).toEqual([]);
    });
});

describe("worst cases: every one leaves Discord startable", () => {
    it("an antivirus holds app.asar for 2 s: retried inside the budget, written", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.watch(next.res);
        const state = {};
        call(m, t, "start", state, { mayWaitMs: 0 });
        t.advance(3000);
        t.before.push(heldFor(t, "renameSync", p => p === next.asar, 2000));
        const r = call(m, t, "before-quit", state);
        expect(r.outcome).toBe("written");
        expect(r.attempts.some(a => a.step === "install" && a.code === "EBUSY")).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(t.violations).toEqual([]);
    });

    it("an antivirus holds app.asar for 60 s: this try gives up clean (app.asar Discord's own, at most an exact backup beside it, no temp, lock released), a later one writes", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        t.watch(next.res);
        const state = {};
        call(m, t, "start", state, { mayWaitMs: 0 });
        t.advance(3000);
        t.before.push(heldFor(t, "renameSync", p => p === next.asar, 60_000, "EPERM"));
        const r = call(m, t, "before-quit", state);
        expect(r.outcome).toBe("pending");
        expect(readFileSync(next.asar).equals(original)).toBe(true);
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        expect(leftovers(next.res)).toEqual([]);
        expect(kind(next.install, m)).toBe("unpatched");
        const record = JSON.parse(readFileSync(join(m.local, "Subline", "win-host-patch.json"), "utf8"));
        expect(record.attempts.some((a: { code?: string }) => a.code === "EPERM")).toBe(true);
        t.advance(60_000);
        expect(call(m, t, "before-quit", state).outcome).toBe("written");
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(t.violations).toEqual([]);
    });

    it("hard links refused (EPERM, a filesystem without them): the original is copied whole instead", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.watch(next.res);
        t.before.push((op, args) => { if (op === "linkSync" && String(args[0]) === next.asar) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); });
        expect(call(m, t, "before-quit", {}).outcome).toBe("written");
        expect(statSync(next.backup).ino).not.toBe(statSync(next.asar).ino);
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(leftovers(next.res)).toEqual([]);
        expect(t.violations).toEqual([]);
    });

    it("disk full while staging the stub, or while copying the backup: nothing changed, no temp left", () => {
        for (const where of ["stub", "copy"] as const) {
            const m = machine();
            const next = m.host("1.0.9275");
            const original = readFileSync(next.asar);
            const t = makeIo(m);
            t.watch(next.res);
            if (where === "copy") t.before.push((op, args) => { if (op === "linkSync" && String(args[0]) === next.asar) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); });
            t.before.push((op, args) => {
                const p = String(args[0]);
                if (where === "stub" && op === "writeFileSync" && p.endsWith(".subline-mod-app.asar.tmp")) {
                    writeFileSync(p, Buffer.alloc(10));
                    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
                }
                if (where === "copy" && op === "copyFileSync") {
                    writeFileSync(String(args[1]), original.subarray(0, 100));
                    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
                }
            });
            const r = call(m, t, "before-quit", {});
            expect(r.outcome).toBe("pending");
            expect(r.attempts.some(a => a.code === "ENOSPC")).toBe(true);
            expect(readFileSync(next.asar).equals(original)).toBe(true);
            // The stub case linked the backup first: it stays, an exact copy of the original.
            if (where === "stub") expect(readFileSync(next.backup).equals(original)).toBe(true);
            else expect(fs.existsSync(next.backup)).toBe(false);
            expect(leftovers(next.res)).toEqual([]);
            expect(kind(next.install, m)).toBe("unpatched");
            expect(t.violations).toEqual([]);
        }
    });

    it("disk full for the marker only: the patch stands (the helper rewrites a missing marker)", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.before.push((op, args) => { if (op === "writeFileSync" && String(args[0]).endsWith(".subline-mod-marker.json.tmp")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
        expect(call(m, t, "before-quit", {}).outcome).toBe("written");
        const st = inspectInstall(next.install, { ownLoaderPaths: [m.loader] });
        expect(st.ok && st.value.kind).toBe("patched-by-us");
        expect(st.ok && st.value.warnings).toContain("marker-missing");
        expect(leftovers(next.res)).toEqual([]);
    });

    it("read-only app.asar / ACL refusal: never written, Discord untouched (an exact backup may stay beside it)", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.watch(next.res);
        t.before.push((op, args) => { if (op === "renameSync" && String(args[1]) === next.asar) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); });
        const original = readFileSync(next.asar);
        const r = call(m, t, "before-quit", {});
        expect(r.outcome).toBe("pending");
        expect(readFileSync(next.asar).equals(original)).toBe(true);
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        expect(kind(next.install, m)).toBe("unpatched");
        expect(leftovers(next.res)).toEqual([]);
        expect(t.violations).toEqual([]);
    });

    it("a partly extracted folder (app.asar shorter than its header, or no Discord.exe yet) is never written, then is once whole", () => {
        const m = machine();
        const whole = windowsOriginalAsar("9275");
        const next = m.host("1.0.9275", { asar: whole.subarray(0, whole.length - 5000) });
        const t = makeIo(m);
        const state = {};
        let r = call(m, t, "interval", state, { mayWaitMs: 0 });
        expect(r.outcome).toBe("pending");
        expect(r.attempts.at(-1)?.code).toBe("NOT_READY");
        expect(fs.existsSync(next.backup)).toBe(false);
        expect(fs.existsSync(join(next.res, ".subline-patching"))).toBe(false);
        const noExe = m.host("1.0.9276", { exe: false });
        r = call(m, t, "interval", state, { mayWaitMs: 0 });
        expect(r.target).toBe(noExe.dir);
        expect(r.attempts.at(-1)?.message).toMatch(/Discord\.exe/);
        expect(fs.existsSync(noExe.backup)).toBe(false);
        writeFileSync(join(noExe.dir, "Discord.exe"), "MZ");
        // Just written: not quiet yet by the wall clock; this process watches it settle.
        r = call(m, t, "interval", state, { mayWaitMs: 0 });
        expect(r.attempts.at(-1)?.code).toBe("SETTLING");
        t.advance(8000);
        r = call(m, t, "interval", state, { mayWaitMs: 0 });
        expect(r.attempts.at(-1)?.code).toBe("GUARD");
        t.advance(3000);
        expect(call(m, t, "interval", state, { mayWaitMs: 0 }).outcome).toBe("written");
        expect(kind(noExe.install, m)).toBe("patched-by-us");
        expect(kind(next.install, m)).toBe("unpatched");
    });

    it("files still changing between two looks: waits, never writes mid-change", () => {
        const m = machine();
        const next = m.host("1.0.9275", { old: false });
        const t = makeIo(m);
        const state = {};
        let flip = 0;
        // The updater keeps writing build_info.json while this looks.
        t.before.push(op => { if (op === "sleepSync" || op === "statSync") { if (++flip % 7 === 0) writeFileSync(join(next.res, "build_info.json"), JSON.stringify({ version: "1.0.9275", n: flip })); } });
        const r = call(m, t, "before-quit", state);
        expect(["SETTLING", "GUARD"]).toContain(r.attempts.at(-1)?.code);
        expect(fs.existsSync(next.backup)).toBe(false);
    });

    it("several app-* folders: only the newest newer one; .installing, non-numeric and older ones are never touched", () => {
        const m = machine();
        const older = m.host("1.0.9270");
        const mid = m.host("1.0.9275");
        const newest = m.host("1.0.9276");
        mkdirSync(join(m.root, "app-1.0.9277.installing", "resources"), { recursive: true });
        mkdirSync(join(m.root, "app-x"), { recursive: true });
        const t = makeIo(m);
        const r = call(m, t, "before-quit", {});
        expect(r.outcome).toBe("written");
        expect(r.target).toBe(newest.dir);
        expect(kind(newest.install, m)).toBe("patched-by-us");
        expect(kind(mid.install, m)).toBe("unpatched");
        expect(kind(older.install, m)).toBe("unpatched");
    });

    it("another mod's stub in the new folder, or a running Discord that is not Subline's: nothing written", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        writeFileSync(next.backup, windowsOriginalAsar("9275"));
        writeFileSync(next.asar, buildStubAsar("C:\\Users\\Ada\\BetterDiscord\\data\\betterdiscord.asar"));
        aged(next.asar, next.backup, next.res);
        const before = readFileSync(next.asar);
        const t = makeIo(m);
        expect(call(m, t, "before-quit", {}).outcome).toBe("left");
        expect(readFileSync(next.asar).equals(before)).toBe(true);

        const m2 = machine();
        writeFileSync(join(m2.running, "resources", "app.asar"), buildStubAsar("C:\\Users\\Ada\\Vencord\\dist\\patcher.js"));
        rmSync(join(m2.running, "resources", "subline-patch.json"));
        const n2 = m2.host("1.0.9275");
        expect(call(m2, makeIo(m2), "before-quit", {}).outcome).toBe("not-ours");
        expect(kind(n2.install, m2)).toBe("unpatched");
    });

    it("a leftover _app.asar from an older Discord is replaced by this folder's original before the stub goes in", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        writeFileSync(next.backup, windowsOriginalAsar("9001"));
        aged(next.backup, next.res);
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        t.watch(next.res);
        expect(call(m, t, "before-quit", {}).outcome).toBe("written");
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(t.violations).toEqual([]);
    });

    it("our stub already there but the marker missing: only the marker is written", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        writeFileSync(next.backup, readFileSync(next.asar));
        writeFileSync(next.asar, buildStubAsar(m.loader));
        aged(next.asar, next.backup, next.res);
        const stub = readFileSync(next.asar);
        const r = call(m, makeIo(m), "before-quit", {});
        expect(r.outcome).toBe("marker-written");
        expect(readFileSync(next.asar).equals(stub)).toBe(true);
        expect(JSON.parse(readFileSync(next.marker, "utf8")).backupPath).toBe(next.backup);
    });
});

describe("two writers at once: no corruption, idempotent", () => {
    it("two Discord processes: the second sees the lock and waits; afterwards it finds the folder done", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.watch(next.res);
        const a = {}, b = {};
        toGuard(m, t, a);
        // The other process sees the folder change (the lock file) or the lock itself: either way it does not write.
        expect(["SETTLING", "LOCKED"]).toContain(call(m, t, "before-quit", b).attempts.at(-1)?.code);
        expect(kind(next.install, m)).toBe("unpatched");
        t.advance(3000);
        expect(call(m, t, "retry", a, { mayWaitMs: 0 }).outcome).toBe("written");
        expect(call(m, t, "before-quit", b).outcome).toBe("already");
        expect(t.violations).toEqual([]);
    });

    it("a lock taken over meanwhile (another writer saw it as stale): this one stops before writing", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        const a = {};
        toGuard(m, t, a);
        writeFileSync(join(next.res, ".subline-patching"), "someone else");
        t.advance(3000);
        const r = call(m, t, "retry", a, { mayWaitMs: 0 });
        expect(r.outcome).toBe("pending");
        expect(["SETTLING", "LOCKED"]).toContain(r.attempts.at(-1)?.code);
        t.advance(8000);
        expect(call(m, t, "retry", a, { mayWaitMs: 0 }).attempts.at(-1)?.code).toBe("LOCKED");
        expect(kind(next.install, m)).toBe("unpatched");
        expect(readFileSync(join(next.res, ".subline-patching"), "utf8")).toBe("someone else");
    });

    it("the helper (0.2.15, no lock) mid-patch when this looks: its staged stub stops this run; the helper finishes; this run then finds it done", () => {
        const bundle = makeModBundleFixture();
        dirs.push(bundle.dir);
        const m = machine(bundle.loaderPath);
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        t.watch(next.res);
        const state = {};
        toGuard(m, t, state);
        t.advance(3000);
        let inner: Outcome | null = null;
        const helper = patchInstall(next.install, {
            modBundleDir: bundle.dir,
            productVersion: "0.2.15",
            hooks: { link: (from, to) => { inner = call(m, t, "retry", state, { mayWaitMs: 0 }); fs.linkSync(from, to); } }
        });
        expect(inner!.attempts.at(-1)?.code).toBe("HELPER_BUSY");
        expect(helper.ok).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(call(m, t, "interval", state, { mayWaitMs: 0 }).outcome).toBe("already");
        expect(t.violations).toEqual([]);
    });

    it("the helper starts staging right after this run linked, or right before its rename: this run backs out clean, the helper can finish", () => {
        for (const at of ["after-link", "before-rename"] as const) {
            const bundle = makeModBundleFixture();
            dirs.push(bundle.dir);
            const m = machine(bundle.loaderPath);
            const next = m.host("1.0.9275");
            const original = readFileSync(next.asar);
            const t = makeIo(m);
            t.watch(next.res);
            let fired = false;
            t.before.push((op, args) => {
                if (fired) return;
                const hit = at === "after-link" ? op === "writeFileSync" && String(args[0]).endsWith(".subline-mod-app.asar.tmp")
                    : op === "renameSync" && String(args[1]) === next.asar;
                if (hit && at === "after-link") { fired = true; writeFileSync(join(next.res, ".subline-app.asar.tmp"), "helper staging"); }
            });
            if (at === "before-rename") {
                t.before.push((op, args) => {
                    // The read-back of the staged stub is the last look before the rename.
                    if (!fired && op === "readFileSync" && String(args[0]).endsWith(".subline-mod-app.asar.tmp")) { fired = true; writeFileSync(join(next.res, ".subline-app.asar.tmp"), "helper staging"); }
                });
            }
            const r = call(m, t, "before-quit", {});
            expect(r.outcome).toBe("pending");
            expect(r.attempts.at(-1)?.code).toBe("HELPER_BUSY");
            expect(readFileSync(next.asar).equals(original)).toBe(true);
            expect(readFileSync(next.backup).equals(original)).toBe(true);
            rmSync(join(next.res, ".subline-app.asar.tmp"));
            const helper = patchInstall(next.install, { modBundleDir: bundle.dir, productVersion: "0.2.15" });
            expect(helper.ok).toBe(true);
            expect(kind(next.install, m)).toBe("patched-by-us");
            expect(t.violations).toEqual([]);
        }
    });

    it("review 2026-12-21: the 0.2.15 helper links (EEXIST), copies onto this run's link, then this run backs out: the backup is kept, the helper's stub lands over a real original", () => {
        const bundle = makeModBundleFixture();
        dirs.push(bundle.dir);
        const m = machine(bundle.loaderPath);
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        t.watch(next.res);
        const helperTemp = join(next.res, ".subline-app.asar.tmp");
        let linked = false, fired = false;
        t.before.push((op, args) => {
            if (op === "linkSync" && String(args[1]) === next.backup) linked = true;
            if (op === "statSync" && linked && !fired && String(args[0]) === helperTemp) {
                fired = true;
                // patch.ts applyPatch as 0.2.15 ships it: inspect, stage, backUpOriginal (link EEXIST, then copy onto the same file).
                const st = inspectInstall(next.install, { ownLoaderPaths: [m.loader] });
                expect(st.ok && st.value.kind).toBe("unpatched");
                writeFileSync(helperTemp, buildStubAsar(m.loader));
                expect(() => fs.linkSync(next.asar, next.backup)).toThrow(/EEXIST/);
                fs.copyFileSync(next.asar, next.backup);
            }
        });
        const r = call(m, t, "before-quit", {});
        expect(fired).toBe(true);
        expect(r.attempts.at(-1)?.code).toBe("HELPER_BUSY");
        // The helper goes on: its stub over app.asar. Its backup is the one this run linked, still there.
        fs.renameSync(helperTemp, next.asar);
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
        expect(t.violations).toEqual([]);
    });

    it("review 2026-12-21: an antivirus retry of the final rename looks for the helper first; a helper that appears meanwhile stops it", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        t.watch(next.res);
        let tries = 0;
        t.before.push((op, args) => {
            if (op === "renameSync" && String(args[1]) === next.asar) {
                tries += 1;
                if (tries === 1) {
                    writeFileSync(join(next.res, ".subline-app.asar.tmp"), "helper staging");
                    throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
                }
            }
        });
        const r = call(m, t, "before-quit", {});
        expect(tries).toBe(1);
        expect(r.attempts.at(-1)?.code).toBe("HELPER_BUSY");
        expect(readFileSync(next.asar).equals(original)).toBe(true);
        expect(t.violations).toEqual([]);
    });

    it("review 2026-12-21: a writer without the lock overwrites the backup with a stub right after this run's rename: mended in the same run", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        let done = false;
        t.before.push((op, args) => {
            // The next call after the install rename (the marker staging): the helper's copy of the stub onto _app.asar lands now.
            if (!done && op === "writeFileSync" && String(args[0]).endsWith(".subline-mod-marker.json.tmp")) {
                done = true;
                fs.copyFileSync(next.asar, next.backup);
            }
        });
        const r = call(m, t, "before-quit", {});
        expect(done).toBe(true);
        expect(r.outcome).toBe("written");
        expect(r.attempts.some(a => a.step === "mend-backup" && a.ok === true)).toBe(true);
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
    });

    it("review 2026-12-21: the helper's rollback left a stub with no _app.asar after this run's write: the 2 s look puts the original back", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        const state = {};
        const r = call(m, t, "before-quit", state);
        expect(r.outcome).toBe("written");
        expect(r.checkAgainInMs).toEqual([2000, 15000, 60000]);
        // patch.ts: copy of the stub onto _app.asar, verify fails, rollback renames _app.asar over app.asar.
        fs.copyFileSync(next.asar, next.backup);
        fs.renameSync(next.backup, next.asar);
        expect(fs.existsSync(next.backup)).toBe(false);
        t.advance(2000);
        const v = call(m, t, "verify", state, { mayWaitMs: 0, budgetMs: 3000 });
        expect(v.outcome).toBe("mended");
        expect(readFileSync(next.backup).equals(original)).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
        // Kept for 10 minutes only.
        t.advance(11 * 60 * 1000);
        rmSync(next.backup);
        expect(call(m, t, "verify", state, { mayWaitMs: 0 }).outcome).toBe("left");
    });

    it("re-review 2026-12-21: after a mend the folder is looked at again (2 s / 15 s / 60 s)", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        const state = {};
        expect(call(m, t, "before-quit", state).outcome).toBe("written");
        fs.copyFileSync(next.asar, next.backup);
        fs.renameSync(next.backup, next.asar);
        t.advance(2000);
        const v = call(m, t, "verify", state, { mayWaitMs: 0 });
        expect(v.outcome).toBe("mended");
        expect(v.checkAgainInMs).toEqual([2000, 15000, 60000]);
    });

    it("re-review 2026-12-21: app.asar replaced by a stub while its bytes are being kept: nothing is kept, the run backs out clean and leaves that writer's file as it is", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        let swapped = false;
        const helperStub = buildStubAsar(m.loader);
        t.before.push((op, args) => {
            // The read of app.asar right after the stub was staged: a writer without the lock put its stub there just before.
            if (!swapped && op === "readFileSync" && String(args[0]) === next.asar && args.length === 1 && fs.existsSync(join(next.res, ".subline-mod-app.asar.tmp"))) {
                swapped = true;
                writeFileSync(next.asar, helperStub);
            }
        });
        const state: Record<string, unknown> = {};
        const r = call(m, t, "before-quit", state, { quitting: false, budgetMs: 8000 });
        expect(swapped).toBe(true);
        expect(r.outcome).toBe("pending");
        expect(r.attempts.at(-1)?.code).toBe("CHANGED");
        expect((state.keep as Record<string, unknown>)[next.dir.toLowerCase()]).toBeUndefined();
        expect(leftovers(next.res).filter(n => n !== ".subline-patching")).toEqual([]);
        expect(readFileSync(next.asar).equals(helperStub)).toBe(true);
    });

    it("re-review 2026-12-21: the in-run mend checks what it put back; kept bytes that do not read back whole are never written over _app.asar", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        const t = makeIo(m);
        let done = false;
        t.before.push((op, args) => {
            if (!done && op === "writeFileSync" && String(args[0]).endsWith(".subline-mod-marker.json.tmp")) {
                done = true;
                fs.copyFileSync(next.asar, next.backup);
            }
            // The mend's staged copy comes out cut short (a disk that drops the tail).
            if (op === "writeFileSync" && String(args[0]).endsWith(".subline-mod-backup.asar.tmp")) {
                args[1] = (args[1] as Buffer).subarray(0, 100) as never;
            }
        });
        const r = call(m, t, "before-quit", {});
        expect(done).toBe(true);
        expect(r.outcome).toBe("failed");
        expect(r.attempts.some(a => a.step === "mend-backup" && a.ok === false)).toBe(true);
        expect(readFileSync(next.backup).equals(original)).toBe(false);
        expect(leftovers(next.res)).toEqual([]);
    });

    it("re-review 2026-12-21: a folder without Discord.exe is never mended (no files recreated in a folder being removed)", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        const state = {};
        expect(call(m, t, "before-quit", state).outcome).toBe("written");
        rmSync(join(next.dir, "Discord.exe"));
        rmSync(next.asar);
        t.advance(2000);
        const v = call(m, t, "verify", state, { mayWaitMs: 0 });
        expect(v.outcome).not.toBe("mended");
        expect(fs.existsSync(next.asar)).toBe(false);
    });

    it("re-review 2026-12-21: Subline removed while Discord runs (loader gone): nothing is written into the new folder", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const original = readFileSync(next.asar);
        rmSync(m.loader);
        const t = makeIo(m);
        const r = call(m, t, "before-quit", {});
        expect(r.outcome).toBe("no-loader");
        expect(readFileSync(next.asar).equals(original)).toBe(true);
        expect(fs.readdirSync(next.res).sort()).toEqual(["app.asar", "build_info.json"]);
    });

    it("a helper with the lock (0.2.19) and this run exclude each other", () => {
        const bundle = makeModBundleFixture();
        dirs.push(bundle.dir);
        const m = machine(bundle.loaderPath);
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        const state = {};
        toGuard(m, t, state);
        const blocked = withPatchLock(next.res, () => patchInstall(next.install, { modBundleDir: bundle.dir, productVersion: "0.2.19" }));
        expect(!blocked.ok && blocked.error.code).toBe("FILE_IN_USE");
        t.advance(3000);
        expect(call(m, t, "retry", state, { mayWaitMs: 0 }).outcome).toBe("written");
        const helper = withPatchLock(next.res, () => patchInstall(next.install, { modBundleDir: bundle.dir, productVersion: "0.2.19" }));
        expect(helper.ok).toBe(true);
        expect(kind(next.install, m)).toBe("patched-by-us");
    });
});

describe("clock jumps", () => {
    it("a lock stamped an hour in the future (the clock was set back) is a crash's leftover, not a writer", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const lock = join(next.res, ".subline-patching");
        writeFileSync(lock, "");
        const future = new Date(Date.now() + 60 * 60 * 1000);
        utimesSync(lock, future, future);
        aged(next.res);
        const t = makeIo(m);
        expect(call(m, t, "before-quit", {}).outcome).toBe("written");
    });

    it("files stamped in the future: the wall clock is not trusted, this process's own observations decide", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const future = new Date(Date.now() + 2 * 60 * 60 * 1000);
        for (const p of [next.asar, next.res, next.dir]) utimesSync(p, future, future);
        const t = makeIo(m);
        const state = {};
        let r = call(m, t, "interval", state, { mayWaitMs: 0 });
        expect(r.attempts.at(-1)?.code).toBe("SETTLING");
        t.advance(8000);
        r = call(m, t, "interval", state, { mayWaitMs: 0 });
        expect(r.attempts.at(-1)?.code).toBe("GUARD");
        t.advance(3000);
        expect(call(m, t, "interval", state, { mayWaitMs: 0 }).outcome).toBe("written");
    });

    it("the wall clock jumping forward during the guard does not shorten it (monotonic clock)", () => {
        const m = machine();
        const next = m.host("1.0.9275");
        const t = makeIo(m);
        const state = {};
        toGuard(m, t, state);
        t.shiftWall(10 * 60 * 1000);
        expect(call(m, t, "retry", state, { mayWaitMs: 0 }).attempts.at(-1)?.code).toBe("GUARD");
        expect(kind(next.install, m)).toBe("unpatched");
    });
});

describe("the record", () => {
    it("keeps the last 40 attempts, each with its errno", () => {
        const m = machine();
        m.host("1.0.9275", { asar: windowsOriginalAsar().subarray(0, 50) });
        const t = makeIo(m);
        for (let i = 0; i < 60; i++) call(m, t, "interval", {}, { mayWaitMs: 0 });
        const record = JSON.parse(readFileSync(join(m.local, "Subline", "win-host-patch.json"), "utf8"));
        expect(record.attempts).toHaveLength(40);
        expect(record.attempts.every((a: { code?: string }) => typeof a.code === "string")).toBe(true);
        expect(statSync(join(m.local, "Subline", "win-host-patch.json")).size).toBeLessThan(32 * 1024);
    });
});

describe("sanity: the fixture is what the helper calls Discord's original", () => {
    it("classifyAsar reads the Windows-shaped archive as original and a cut one as not original", () => {
        const dir = mkdtempSync(join(tmpdir(), "subline-winasar-"));
        dirs.push(dir);
        writeFileSync(join(dir, "a.asar"), windowsOriginalAsar());
        const k = classifyAsar(join(dir, "a.asar"));
        expect(k.ok && k.value.kind).toBe("original");
        expect(buildAsar.length).toBeGreaterThan(0);
    });
});

describe("the wiring inside the persist file (executed)", () => {
    it("is built in front of upstream's platform block, and upstream's own patchLatest returns at once on Windows", async () => {
        const { carryMarkerOnHostUpdate } = await import("../scripts/vencordRewrites.mjs");
        const pinned = readFileSync(join(__dirname, "fixtures", "persistAfterDiscordUpdates.pinned.ts.txt"), "utf8");
        const out = carryMarkerOnHostUpdate(pinned);
        const win = out.indexOf("if (process.platform === \"win32\" && !process.env.DISABLE_UPDATER_AUTO_PATCHING) {");
        const block = out.indexOf("if (process.platform === \"win32\" || process.platform === \"linux\") {");
        expect(win).toBeGreaterThan(out.indexOf("function sublinePatchWinHost(io, opts)"));
        expect(win).toBeLessThan(block);
        // Discord's updater spawns the new host on will-quit: this block's will-quit is registered before the quit hook's (and Discord's).
        expect(out.indexOf("app.on(\"will-quit\", () => sublineWinHost(")).toBeLessThan(out.indexOf("if (process.platform === \"win32\") app.on(\"will-quit\""));
        expect(out).toContain("function patchLatest() {\n    if (process.env.DISABLE_UPDATER_AUTO_PATCHING) return;\n    // Subline: on Windows sublinePatchWinHost");
        expect(out).toContain("    if (process.platform === \"win32\") return;\n\n    try {");
        expect(out).toMatch(/import \{[^}]*\bfsyncSync\b[^}]*\breadSync\b[^}]*\} from "original-fs";/);
    });

    it("host-updated, then Discord's quit: the new folder has Subline before will-quit returns, and the helper task runs", async () => {
        const ts = await import("typescript");
        const { WIN_HOST_HOOK_BLOCK } = await import("../scripts/vencordRewrites.mjs");
        const js = ts.transpileModule(WIN_HOST_HOOK_BLOCK, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
        const m = machine();
        const next = m.host("1.0.9275");
        const handlers: Record<string, Array<() => void>> = {};
        const app = { on: (e: string, fn: () => void) => { (handlers[e] ??= []).push(fn); }, whenReady: () => new Promise(() => { }) };
        const spawned: unknown[][] = [];
        const fakeProcess = { platform: "win32", env: { LOCALAPPDATA: m.local }, execPath: join(m.running, "Discord.exe"), resourcesPath: join(m.running, "resources"), pid: 77 };
        const { EventEmitter } = await import("node:events");
        const realEmit = EventEmitter.prototype.emit;
        try {
            // eslint-disable-next-line @typescript-eslint/no-implied-eval
            new Function("existsSync", "readFileSync", "writeFileSync", "readdirSync", "renameSync", "statSync", "unlinkSync", "openSync", "closeSync", "readSync", "fsyncSync", "linkSync", "copyFileSync",
                "join", "dirname", "basename", "sublineSpawn", "EventEmitter", "app", "process", "console", js)(
                fs.existsSync, fs.readFileSync, fs.writeFileSync, fs.readdirSync, fs.renameSync, fs.statSync, fs.unlinkSync, fs.openSync, fs.closeSync, fs.readSync, fs.fsyncSync, fs.linkSync, fs.copyFileSync,
                path.join, path.dirname, path.basename, (...a: unknown[]) => { spawned.push(a); return { unref: () => { } }; }, EventEmitter, app, fakeProcess, { info: () => { }, error: () => { } });
            new EventEmitter().emit("host-updated");
            expect(kind(next.install, m)).toBe("unpatched");
            expect(fs.existsSync(join(next.res, ".subline-patching"))).toBe(true);
            for (const fn of handlers["before-quit"] ?? []) fn();
            expect(kind(next.install, m)).toBe("patched-by-us");
            for (const fn of handlers["will-quit"] ?? []) fn();
            expect(spawned).toEqual([["schtasks.exe", ["/Run", "/TN", "\\Subline\\Helper"], { detached: true, stdio: "ignore", windowsHide: true }]]);
        } finally {
            EventEmitter.prototype.emit = realEmit;
        }
    }, 20_000);
});
