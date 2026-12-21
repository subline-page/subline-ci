/**
 * THE LOCAL CAUSE RECORDS, read for the relay (causeReport.ts, relay
 * causeChain.ts). MAIN PROCESS ONLY, reached through native.ts.
 *
 * WHAT IS READ (all beside the installed app, statusFile.ts statusDirFor):
 *  - helper-state.json: the helper's memory (last run, feed check, the last
 *    release it installed, update failures, restart pending, app update,
 *    guard state, health), each Discord it patched (version, build,
 *    failures, blockedByRunningSince), and the alerts it raised.
 *  - alerts.json: the alerts the helper shows (codes and counts).
 *  - win-host-patch.json / mac-host-patch.json: the mod's own host patch
 *    attempts (step, ok, errno code) across a Discord update.
 *  - mod/subline-mod.json: the bundle staged on disk (build, version).
 *  - status.json: this launch and the one before (times, error code).
 *  - app-version.json, app-update-result.json, helper-upgrade.json,
 *    guard-copy.json, discord-quit.json: the app and helper upgrade records.
 *  - The Discord running (its version) and, on Windows, the newest app-<v>
 *    folder installed beside it: "not the newest" is a Discord updated under
 *    a running one.
 *
 * PRIVACY. Only scalars that are short codes leave (relay causeChain.ts
 * FACT_STR): a path is cut to its last part when that part is an
 * `app-<version>` folder, and dropped otherwise; a sentence (an error
 * message) fails the code rule and is dropped. Install keys (stable ids,
 * which are paths) are never sent. The helper's random id leaves only as the
 * same hash its guard report carries (gid), so the two reports join.
 *
 * BOUNDED. At most SECTION_KEYS keys a section, ROWS_MAX rows a list, as
 * the relay takes. NOTHING HERE THROWS: a missing or corrupt file is an
 * absent section, and an absent section says "not there" (it is in `files`).
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, win32 } from "node:path";

import { statusDirFor } from "./statusFile";

export const SECTION_KEYS = 32;
export const ROWS_MAX = 12;
export const ROW_KEYS = 16;
const VALUE_RE = /^[A-Za-z0-9_.:+-]{0,64}$/;
const KEY_RE = /^[a-z][A-Za-z0-9]{0,31}$/;
const APP_DIR_RE = /^app-(\d+(?:\.\d+){1,3})$/i;
const VERSION_RE = /^\d{1,6}(\.\d{1,6}){1,3}$/;
/** A file larger than this is not read (a broken writer, never a real record). */
const MAX_FILE_BYTES = 512 * 1024;

export type Fact = string | number | boolean | null;
export type Facts = Record<string, Fact>;
export interface CauseSources {
    os: "mac" | "win" | "linux" | "other";
    host: { running: string | null; newest: string | null };
    sections: Record<string, Facts | Facts[]>;
}

/** One value as it may leave, or undefined. A path keeps only an app-<v> folder name. Pure. */
export function factOf(v: unknown): Fact | undefined {
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= 1e15 ? v : undefined;
    if (typeof v !== "string") return undefined;
    if (v.includes("/") || v.includes("\\")) {
        // Only the app-<version> folder in it, if any (the Discord build), never a name.
        const app = v.split(/[\\/]+/).filter(x => APP_DIR_RE.test(x)).at(-1);
        return app ?? undefined;
    }
    return VALUE_RE.test(v) ? v : undefined;
}

/**
 * The scalars of an object, one level of nesting flattened with a prefix
 * (`restartPending.since` -> `restartPendingSince`), arrays skipped, keys in
 * `skip` left out. At most `max` keys. Pure.
 */
export function flat(obj: unknown, max: number, skip: readonly string[] = [], prefix = "", depth = 1): Facts {
    const out: Facts = {};
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (Object.keys(out).length >= max) break;
        if (skip.includes(k)) continue;
        const key = prefix ? prefix + k.charAt(0).toUpperCase() + k.slice(1) : k;
        if (!KEY_RE.test(key)) continue;
        if (v && typeof v === "object" && !Array.isArray(v)) {
            if (depth > 0) Object.assign(out, flat(v, max - Object.keys(out).length, skip, key, depth - 1));
            continue;
        }
        const f = factOf(v);
        if (f !== undefined) out[key] = f;
    }
    return out;
}

function readJson(path: string): unknown {
    try {
        if (statSync(path).size > MAX_FILE_BYTES) return undefined;
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return undefined;
    }
}

function rows(list: unknown, max: number, pick: (x: unknown) => Facts): Facts[] {
    return Array.isArray(list) ? list.slice(-max).map(pick).filter(f => Object.keys(f).length > 0) : [];
}

/** First 16 hex of SHA-256 of the helper's random id: the guard report's gid. */
export function gidOf(guardId: unknown): string | null {
    if (typeof guardId !== "string" || !/^[0-9a-f]{32}$/.test(guardId)) return null;
    return createHash("sha256").update(guardId).digest("hex").slice(0, 16);
}

/** The Discord running and (Windows) the newest app-<v> beside it. Never throws. */
export function hostVersions(execPath: string, platform: NodeJS.Platform, appVersion: string | null, list: (dir: string) => string[] = d => readdirSync(d)): { running: string | null; newest: string | null } {
    let running = appVersion && VERSION_RE.test(appVersion) ? appVersion : null;
    let newest: string | null = null;
    try {
        if (platform === "win32" && execPath) {
            // Windows paths on any host (a test on a Mac included).
            const { basename, dirname } = win32;
            const dir = basename(dirname(execPath));
            const m = APP_DIR_RE.exec(dir);
            if (m && !running) running = m[1]!;
            if (m) {
                for (const name of list(dirname(dirname(execPath)))) {
                    const x = APP_DIR_RE.exec(name);
                    if (x && (newest === null || newerVersion(x[1]!, newest))) newest = x[1]!;
                }
            }
        }
    } catch { /* unknown */ }
    return { running, newest };
}

function newerVersion(a: string, b: string): boolean {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = (x[i] ?? 0) - (y[i] ?? 0);
        if (d !== 0) return d > 0;
    }
    return false;
}

export interface SourceOptions {
    platform?: NodeJS.Platform;
    dir?: string | null;
    execPath?: string;
    appVersion?: string | null;
    list?: (dir: string) => string[];
}

/** Every local cause record, cleaned. Never throws. */
export function readCauseSourcesSync(o: SourceOptions = {}): CauseSources {
    const platform = o.platform ?? process.platform;
    const sections: CauseSources["sections"] = {};
    const os = platform === "darwin" ? "mac" : platform === "win32" ? "win" : platform === "linux" ? "linux" : "other";
    let host: CauseSources["host"] = { running: null, newest: null };
    try {
        let appVersion = o.appVersion ?? null;
        if (o.appVersion === undefined) {
            try { appVersion = (require("electron") as { app?: { getVersion?: () => string } }).app?.getVersion?.() ?? null; } catch { appVersion = null; }
        }
        host = hostVersions(o.execPath ?? process.execPath, platform, appVersion, o.list);
        const dir = o.dir !== undefined ? o.dir : statusDirFor(platform);
        if (dir === null) { sections.files = { dir: false }; return { os, host, sections }; }
        const files: Facts = {};
        const read = (name: string, key: string): unknown => {
            const v = readJson(join(dir, name));
            files[key] = v !== undefined;
            return v;
        };

        const state = read("helper-state.json", "helperState") as Record<string, any> | undefined;
        if (state && typeof state === "object") {
            // One key kept free for gid: the relay takes SECTION_KEYS at most.
            const helper = flat(state, SECTION_KEYS - 1, ["installs", "alerts", "released", "guard", "lastDeferralKey", "lastUnmanagedKey"]);
            const g = state.guard && typeof state.guard === "object" ? state.guard : null;
            const gid = gidOf(g?.guardId);
            sections.helper = { ...helper, ...(gid ? { gid } : {}) };
            if (g) sections.guard = flat(g, SECTION_KEYS, ["seen", "guardId", "lastSentKey"]);
            const inst = state.installs && typeof state.installs === "object" ? Object.values(state.installs as Record<string, unknown>) : [];
            if (inst.length) sections.installs = rows(inst, ROWS_MAX, x => flat(x, ROW_KEYS));
            const al = state.alerts && typeof state.alerts === "object" ? Object.entries(state.alerts as Record<string, unknown>) : [];
            if (al.length) sections.alerts = rows(al.map(([code, m]) => ({ src: "state", code, ...(m as object) })), ROWS_MAX / 2, x => flat(x, ROW_KEYS, ["key"]));
        }

        const alerts = read("alerts.json", "alerts") as Record<string, unknown> | undefined;
        if (alerts && Array.isArray(alerts.alerts)) {
            const fromFile = rows(alerts.alerts.map(a => ({ src: "file", ...(a && typeof a === "object" ? a : {}) })), ROWS_MAX / 2, x => flat(x, ROW_KEYS, ["message", "key"]));
            sections.alerts = [...((sections.alerts as Facts[] | undefined) ?? []), ...fromFile];
        }

        for (const [name, key] of [["win-host-patch.json", "winHostPatch"], ["mac-host-patch.json", "macHostPatch"]] as const) {
            const hp = read(name, key) as Record<string, unknown> | undefined;
            if (!hp || typeof hp !== "object") continue;
            sections[key] = rows(hp.attempts, ROWS_MAX - 1, x => flat(x, ROW_KEYS, ["message", "path"]));
            (sections[key] as Facts[]).push(flat({ record: "last", at: hp.at, why: hp.why, running: hp.running, ...(hp.last && typeof hp.last === "object" ? hp.last as object : {}) }, ROW_KEYS));
        }

        const mod = read(join("mod", "subline-mod.json"), "mod") as Record<string, unknown> | undefined;
        if (mod && typeof mod === "object") sections.mod = flat(mod, SECTION_KEYS, ["entries"]);

        const beacon = read("status.json", "beacon") as Record<string, unknown> | undefined;
        if (beacon && typeof beacon === "object") sections.beacon = flat(beacon, SECTION_KEYS, ["summary", "counts", "product"]);

        const extra: Facts = {};
        const av = read("app-version.json", "appVersion");
        Object.assign(extra, flat(av, 6, [], "appVersion", 0));
        const ar = read("app-update-result.json", "appUpdateResult");
        Object.assign(extra, flat(ar, 10, ["message", "error"], "appUpdateResult", 0));
        const hu = read("helper-upgrade.json", "helperUpgrade");
        Object.assign(extra, flat(hu, 10, [], "helperUpgrade", 0));
        const gc = read("guard-copy.json", "guardCopy");
        Object.assign(extra, flat(gc, 6, [], "guardCopy", 0));
        const dq = read("discord-quit.json", "discordQuit");
        Object.assign(extra, flat(dq, 3, ["pid"], "discordQuit", 0));
        if (Object.keys(extra).length) sections.app = Object.fromEntries(Object.entries(extra).slice(0, SECTION_KEYS));
        sections.files = files;
    } catch {
        sections.files = { readError: true };
    }
    return { os, host, sections };
}
