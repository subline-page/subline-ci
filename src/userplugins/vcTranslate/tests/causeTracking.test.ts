import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { validateCauseReport } from "../../../../relay/src/causeChain";
import { buildCauseJson, createCauseReporter, type CauseReportDeps, ERROR_DELAY_MS, ERROR_GAP_MS, MAX_JSON, START_DELAY_MS } from "../causeReport";
import { factOf, readCauseSourcesSync } from "../causeSources";
import {
    __decisionState, __resetDecisionLog, cleanFields, closeCounts, count, DECISION_STORE_KEY, type DecisionLogDeps, idTag, LOG_MAX, markDecisionsSent,
    pendingDecisions, startDecisionLog, track
} from "../decisionLog";

/**
 * CAUSE TRACKING (decisionLog.ts, causeSources.ts, causeReport.ts): every
 * decision logged as codes and counts, the local cause records read without
 * a name or a path, and one report the relay's own validator takes.
 */

const NOW = Date.UTC(2026, 11, 21, 12);

function logDeps(disk: Map<string, unknown>, over: Partial<DecisionLogDeps> = {}): DecisionLogDeps & { fire: () => void } {
    const timers: Array<() => void> = [];
    return {
        now: () => NOW,
        load: async () => disk.get(DECISION_STORE_KEY),
        save: async v => { disk.set(DECISION_STORE_KEY, JSON.parse(JSON.stringify(v))); },
        setTimeout: fn => { timers.push(fn); return fn; },
        clearTimeout: () => undefined,
        fire: () => { while (timers.length) timers.shift()!(); },
        ...over
    };
}

beforeEach(() => __resetDecisionLog());
afterEach(() => __resetDecisionLog());

describe("decision log: only codes and counts", () => {
    it("drops a sentence, a path, an address, an object; counts what it dropped; caps the fields", () => {
        expect(cleanFields({ code: "rate-limited", status: 429, ok: true, none: null })).toEqual({ code: "rate-limited", status: 429, ok: true, none: null });
        expect(cleanFields({ text: "hello there", path: "C:\\Users\\alice", mail: "a@b.c", obj: {} as never, t: 1, Bad: 1 })).toEqual({ dropped: 6 });
        const many = cleanFields(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])));
        expect(Object.keys(many)).toHaveLength(13);
        expect(many.dropped).toBe(18);
    });
    it("events before the stored log is read keep their order after it; at most LOG_MAX; sequence numbers rise", async () => {
        const disk = new Map<string, unknown>([[DECISION_STORE_KEY, { v: 1, seq: 5, sent: 3, events: [{ t: 1, k: "old", s: 5 }] }]]);
        track("early.one");
        const d = logDeps(disk);
        await startDecisionLog(d);
        track("late.two", { n: 1 });
        const st = __decisionState();
        expect(st.events.map(e => [e.k, e.s])).toEqual([["old", 5], ["early.one", 6], ["late.two", 7]]);
        expect(pendingDecisions(10).map(e => e.s)).toEqual([5, 6, 7]);
        markDecisionsSent(6);
        expect(pendingDecisions(10).map(e => e.s)).toEqual([7]);
        for (let i = 0; i < LOG_MAX + 50; i++) track(`flood.k${i}`); // distinct kinds: one kind repeating is held (REPEAT_GAP_MS)
        expect(__decisionState().events).toHaveLength(LOG_MAX);
        d.fire();
        expect((disk.get(DECISION_STORE_KEY) as any).events).toHaveLength(LOG_MAX);
        expect((disk.get(DECISION_STORE_KEY) as any).sent).toBe(6);
    });
    it("counts leave as one counts event; an error calls onError; a bad kind is ignored; nothing throws", async () => {
        let errors = 0;
        await startDecisionLog(logDeps(new Map(), { onError: () => { errors++; } }));
        count("translate.approx"); count("translate.approx"); count("skip.target-language");
        closeCounts();
        const ev = __decisionState().events.at(-1)!;
        expect(ev.k).toBe("counts");
        expect(ev.translateApprox).toBe(2);
        expect(ev.skipTargetlanguage).toBe(1);
        track("error", { code: "engine-error" });
        track("summary.error", {});
        expect(errors).toBe(2);
        track("Bad Kind");
        track(undefined as never);
        expect(__decisionState().events.at(-1)!.k).toBe("summary.error");
    });
    it("a channel id becomes a salted tag: stable on this install, never the id", async () => {
        await startDecisionLog(logDeps(new Map()));
        const a = await idTag("123456789012345678"), b = await idTag("123456789012345678"), c = await idTag("999");
        expect(a).toMatch(/^[0-9a-f]{12}$/);
        expect(a).toBe(b);
        expect(a).not.toBe(c);
        expect(await idTag("not-an-id")).toBeNull();
    });
});

describe("cause sources: the local records, no name and no path", () => {
    function fixture(): string {
        const dir = mkdtempSync(join(tmpdir(), "subline-cause-"));
        mkdirSync(join(dir, "mod"));
        const guardId = "0123456789abcdef0123456789abcdef";
        writeFileSync(join(dir, "helper-state.json"), JSON.stringify({
            format: 1, lastRunAt: NOW - 60_000, lastUpdateCheckAt: NOW - 120_000, lastReleaseBuildId: "09608a459420d954", lastReleasePluginVersion: "0.2.19",
            updateFailures: 2, lastDeferralKey: "C:\\Users\\alice\\AppData\\Local\\Discord|1.0.9275", released: ["C:\\Users\\alice"],
            restartPending: { since: NOW - 3_600_000, why: "repair-waiting", stableId: "C:\\Users\\alice\\AppData\\Local\\Discord" },
            installs: { "C:\\Users\\alice\\AppData\\Local\\Discord": { discordVersion: "1.0.9274", buildId: "aaaa", patchedAt: NOW - 86_400_000, failures: 0, blockedByRunningSince: NOW - 3_600_000 } },
            alerts: { "quit-required": { firstAt: NOW - 1000, lastNotifiedAt: NOW - 1000, count: 1, key: "C:\\Users\\alice" } },
            guard: { state: "waiting", why: "discord-running", since: NOW - 3_600_000, brokenSince: NOW - 3_600_000, guardId, seen: ["C:\\Users\\alice"], lastSentKey: "x" },
            appUpdate: { version: "0.2.15", failures: 0, lastError: "spawn EPERM C:\\Users\\alice\\x.exe" }
        }));
        writeFileSync(join(dir, "alerts.json"), JSON.stringify({ format: 1, alerts: [{ code: "restart-required", message: "Restart Discord, alice", firstAt: NOW, count: 1 }] }));
        writeFileSync(join(dir, "win-host-patch.json"), JSON.stringify({
            format: 1, at: "2026-12-20T20:00:05.000Z", pid: 4242, running: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9274\\Discord.exe",
            last: { why: "host-updated", target: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9275", outcome: "retry" },
            attempts: [{ at: "2026-12-20T20:00:05.000Z", why: "host-updated", target: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9275", step: "rename", ok: false, code: "EBUSY", message: "EBUSY: resource busy, rename 'C:\\Users\\alice\\...'", path: "C:\\Users\\alice\\x" }]
        }));
        writeFileSync(join(dir, "mod", "subline-mod.json"), JSON.stringify({ format: 1, buildId: "09608a459420d954", pluginVersion: "0.2.19", entries: ["patcher.js"] }));
        writeFileSync(join(dir, "status.json"), JSON.stringify({ format: 2, pluginVersion: "0.2.15", loadedAt: "2026-12-20T19:00:00.000Z", exe: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9274\\Discord.exe", lastError: { code: "rate-limited", at: "2026-12-20T19:10:00.000Z", status: 429 } }));
        writeFileSync(join(dir, "app-version.json"), JSON.stringify({ version: "0.2.15" }));
        return dir;
    }
    it("a path keeps only an app-<version> folder; a sentence is dropped", () => {
        expect(factOf("C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9275")).toBe("app-1.0.9275");
        expect(factOf("/Users/alice/Library")).toBeUndefined();
        expect(factOf("EBUSY: resource busy")).toBeUndefined();
        expect(factOf("EBUSY")).toBe("EBUSY");
    });
    it("reads every record as codes: host versions, attempts with errno, helper memory, gid; no 'alice' anywhere", () => {
        const dir = fixture();
        const src = readCauseSourcesSync({
            platform: "win32", dir, appVersion: "1.0.9274", execPath: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9274\\Discord.exe",
            list: () => ["app-1.0.9273", "app-1.0.9274", "app-1.0.9275", "packages", "Update.exe"]
        });
        const text = JSON.stringify(src);
        expect(text).not.toMatch(/alice/i);
        expect(text).not.toContain("\\");
        expect(src.os).toBe("win");
        expect(src.host).toEqual({ running: "1.0.9274", newest: "1.0.9275" });
        const attempts = src.sections.winHostPatch as any[];
        expect(attempts[0]).toMatchObject({ step: "rename", ok: false, code: "EBUSY", target: "app-1.0.9275" });
        expect(attempts.at(-1)).toMatchObject({ record: "last", outcome: "retry", running: "app-1.0.9274" });
        expect(src.sections.helper).toMatchObject({ updateFailures: 2, lastReleasePluginVersion: "0.2.19", restartPendingWhy: "repair-waiting" });
        expect((src.sections.helper as any).gid).toBe(createHash("sha256").update("0123456789abcdef0123456789abcdef").digest("hex").slice(0, 16));
        expect(src.sections.guard).toMatchObject({ state: "waiting", why: "discord-running" });
        expect((src.sections.installs as any[])[0]).toMatchObject({ discordVersion: "1.0.9274", blockedByRunningSince: NOW - 3_600_000 });
        expect((src.sections.alerts as any[]).map(a => [a.src, a.code])).toEqual([["state", "quit-required"], ["file", "restart-required"]]);
        expect(src.sections.mod).toMatchObject({ buildId: "09608a459420d954", pluginVersion: "0.2.19" });
        expect(src.sections.beacon).toMatchObject({ exe: "app-1.0.9274", lastErrorCode: "rate-limited", lastErrorStatus: 429 });
        expect(src.sections.files).toMatchObject({ helperState: true, winHostPatch: true, macHostPatch: false });
    });
    it("no Subline folder, corrupt files, a huge file: absent sections, never a throw", () => {
        const dir = mkdtempSync(join(tmpdir(), "subline-cause-"));
        writeFileSync(join(dir, "helper-state.json"), "{not json");
        writeFileSync(join(dir, "alerts.json"), "x".repeat(600 * 1024));
        const src = readCauseSourcesSync({ platform: "win32", dir, appVersion: null, execPath: "", list: () => { throw new Error("EACCES"); } });
        expect(src.sections.helper).toBeUndefined();
        expect(src.sections.files).toMatchObject({ helperState: false, alerts: false });
        expect(readCauseSourcesSync({ platform: "linux", dir: null, appVersion: null, execPath: "" }).sections.files).toEqual({ dir: false });
    });
    it("the report built from them is taken by the relay's own validator, and stays under the size limit", async () => {
        await startDecisionLog(logDeps(new Map()));
        for (let i = 0; i < 300; i++) track("summary.state", { reason: "below-30", unread: i, source: "discord-estimated", kind: "text", placed: "none", plan: "paid" });
        const src = readCauseSourcesSync({ platform: "win32", dir: fixture(), appVersion: "1.0.9274", execPath: "C:\\x\\app-1.0.9274\\Discord.exe", list: () => ["app-1.0.9275"] });
        const { json, sentUpTo } = buildCauseJson("start", { pluginVersion: "0.2.20", buildId: "09608a459420d954", channel: () => "stable", os: () => "other" }, src, pendingDecisions(60), { aiOn: true, level: "ai" });
        expect(json.length).toBeLessThanOrEqual(MAX_JSON);
        const parsed = JSON.parse(json);
        expect(validateCauseReport(parsed, NOW)).not.toBeNull();
        expect(parsed.events.length).toBeGreaterThan(0);
        expect(sentUpTo).toBe(parsed.events.at(-1).s);
        expect(parsed.host).toEqual({ ch: "stable", running: "1.0.9274", newest: "1.0.9275" });
        expect(parsed.sections.plugin).toEqual({ aiOn: true, level: "ai" });
    });
});

describe("cause report: more decisions than one report carries", () => {
    it("the rest go one follow-up at a time, ERROR_GAP_MS apart (never every 2 minutes)", async () => {
        await startDecisionLog(logDeps(new Map()));
        for (let i = 0; i < 150; i++) track("translate.error", { code: "engine-error" });
        const sent: any[] = [];
        const timers: Array<{ fn: () => void; ms: number }> = [];
        const rep = createCauseReporter({
            now: () => NOW, pluginVersion: "0.2.20", buildId: null, channel: () => "stable", os: () => "win",
            readSources: async () => null, send: async json => { sent.push(JSON.parse(json)); return "ok"; },
            load: async () => null, save: async () => undefined,
            setTimeout: (fn, ms) => { const x = { fn, ms }; timers.push(x); return x; }, clearTimeout: () => undefined,
            setInterval: () => 0, clearInterval: () => undefined
        });
        rep.start();
        timers.shift()!.fn();
        await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0));
        expect(sent).toHaveLength(1);
        expect(sent[0].events).toHaveLength(60);
        expect(timers.map(x => x.ms)).toEqual([ERROR_GAP_MS]);
        rep.stop();
    });
});

describe("cause report: when it goes", () => {
    function harness(results: Array<"ok" | "rejected" | "later">) {
        const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
        const sent: any[] = [];
        let now = NOW;
        const disk = new Map<string, unknown>();
        const deps: CauseReportDeps = {
            now: () => now, pluginVersion: "0.2.20", buildId: "09608a459420d954", channel: () => "stable", os: () => "win",
            readSources: async () => ({ os: "win", host: { running: "1.0.9275", newest: "1.0.9275" }, sections: {} }),
            send: async json => { sent.push(JSON.parse(json)); return results.shift() ?? "ok"; },
            load: async () => disk.get("r"), save: async v => { disk.set("r", v); },
            setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
            clearTimeout: t => { (t as any).live = false; },
            setInterval: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
            clearInterval: t => { (t as any).live = false; }
        };
        const run = async (ms: number) => {
            const due = timers.filter(t => t.live && t.ms === ms);
            for (const t of due) { if (t.ms !== 60 * 60_000) t.live = false; t.fn(); }
            await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0));
        };
        return { deps, sent, timers, run, setNow: (t: number) => { now = t; }, disk };
    }
    it("start after 90 s; the sent decisions are marked; a later send is retried; an error goes within a minute, at most one per 10 minutes", async () => {
        await startDecisionLog(logDeps(new Map()));
        track("plugin.start");
        const h = harness(["later", "ok", "ok"]);
        const rep = createCauseReporter(h.deps);
        rep.start();
        await h.run(START_DELAY_MS);
        expect(h.sent).toHaveLength(1);
        expect(pendingDecisions(10)).toHaveLength(1);
        await h.run(2 * 60_000);
        expect(h.sent).toHaveLength(2);
        expect(h.sent[1].kind).toBe("start");
        expect(pendingDecisions(10)).toHaveLength(0);
        expect(h.disk.get("r")).toMatchObject({ dailyAt: NOW });
        rep.noteError(); rep.noteError();
        await h.run(ERROR_DELAY_MS);
        expect(h.sent.at(-1).kind).toBe("error");
        rep.noteError();
        expect(h.timers.filter(t => t.live && t.ms >= ERROR_GAP_MS - ERROR_DELAY_MS && t.ms <= ERROR_GAP_MS)).toHaveLength(1);
        rep.stop();
        expect(h.timers.filter(t => t.live)).toHaveLength(0);
    });
    it("a refused report (400) drops its batch (never resent, never blocks later ones); a daily report goes when the day is over", async () => {
        await startDecisionLog(logDeps(new Map()));
        track("bad.one");
        const h = harness(["rejected", "ok"]);
        const rep = createCauseReporter(h.deps);
        rep.start();
        await h.run(START_DELAY_MS);
        expect(h.sent).toHaveLength(1);
        expect(pendingDecisions(10)).toHaveLength(0);
        await h.run(2 * 60_000);
        expect(h.sent).toHaveLength(1);
        h.setNow(NOW + 25 * 60 * 60_000);
        await h.run(60 * 60_000);
        expect(h.sent.at(-1).kind).toBe("daily");
        rep.stop();
    });
});

describe("cause sources: a grown helper-state.json still fits the relay's section limit", () => {
    it("40 scalar keys plus the guard id: at most 32 keys, gid kept", () => {
        const dir = mkdtempSync(join(tmpdir(), "subline-cause-"));
        writeFileSync(join(dir, "helper-state.json"), JSON.stringify({
            ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, i])), guard: { guardId: "ab".repeat(16) }
        }));
        const src = readCauseSourcesSync({ platform: "darwin", dir, appVersion: "0.0.425", execPath: "/Applications/Discord.app/Contents/MacOS/Discord" });
        expect(Object.keys(src.sections.helper as object).length).toBeLessThanOrEqual(32);
        expect((src.sections.helper as any).gid).toMatch(/^[0-9a-f]{16}$/);
        expect(src.host).toEqual({ running: "0.0.425", newest: null });
    });
});
