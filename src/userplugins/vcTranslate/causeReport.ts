/**
 * THE CAUSE REPORT (2026-12-21): what this computer knows about why Subline
 * did or did not run, sent to the relay (POST /v1/cause, relay
 * causeChain.ts), so a failure mail already names its cause.
 *
 * WHAT IS SENT. The plugin version and build, the OS, Discord's channel, the
 * Discord version running and the newest one installed, the local cause
 * records the main process reads (causeSources.ts: the helper's state and
 * alerts, the host patch attempts, the staged bundle, this launch), and the
 * decisions logged since the last report (decisionLog.ts). Codes, counts and
 * times only; the relay refuses anything else.
 *
 * WHEN. START_DELAY_MS after each start, once a day while Discord stays
 * open (checked every hour, the day kept on disk), and ERROR_DELAY_MS after
 * an error (at most one error report in ERROR_GAP_MS). A send that fails or
 * is refused for rate is tried again RETRY_MS later, at most RETRIES times;
 * the decisions stay on disk until the relay takes them. Never throws.
 */

import { closeCounts, markDecisionsSent, pendingDecisions, type DecisionEvent } from "./decisionLog";

export const CAUSE_STORE_KEY = "VcTranslate_causeReport";
export const START_DELAY_MS = 90_000;
export const DAILY_MS = 24 * 60 * 60_000;
export const DAILY_CHECK_MS = 60 * 60_000;
export const ERROR_DELAY_MS = 60_000;
export const ERROR_GAP_MS = 10 * 60_000;
export const RETRY_MS = 2 * 60_000;
export const RETRIES = 3;
/** The relay takes 16 KB; this leaves room. */
export const MAX_JSON = 15_500;
export const EVENTS_PER_REPORT = 60;
export const SECTIONS_MAX = 12;

export type CauseKind = "start" | "daily" | "error";
export type Fact = string | number | boolean | null;
export interface CauseSourcesLike { os?: string; host: { running: string | null; newest: string | null }; sections: Record<string, Record<string, Fact> | Array<Record<string, Fact>>> }
export type SendResult = "ok" | "rejected" | "later";

export interface CauseReportDeps {
    now: () => number;
    pluginVersion: string;
    buildId: string | null;
    channel: () => unknown;
    os: () => string;
    readSources: () => Promise<CauseSourcesLike | null>;
    /** Extra state from the renderer (the loaded build against the staged one, ...): one section. */
    pluginFacts?: () => Record<string, Fact>;
    send: (json: string) => Promise<SendResult>;
    load: () => Promise<unknown>;
    save: (value: { dailyAt: number | null }) => Promise<void>;
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
    log?: (message: string, detail?: unknown) => void;
}

const CHANNELS = ["stable", "ptb", "canary"];
const OSES = ["mac", "win", "linux", "other"];
const VERSION_RE = /^\d{1,6}(\.\d{1,6}){1,3}$/;
const BUILD_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;

/** The report as JSON within MAX_JSON: fewer events first, then the largest sections go. Pure. */
export function buildCauseJson(kind: CauseKind, d: Pick<CauseReportDeps, "pluginVersion" | "buildId" | "channel" | "os">, src: CauseSourcesLike | null, events: DecisionEvent[], plugin: Record<string, Fact> | null): { json: string; sentUpTo: number } {
    const ch = String(d.channel() ?? "");
    const os = OSES.includes(String(src?.os)) ? String(src!.os) : OSES.includes(d.os()) ? d.os() : "other";
    const host = {
        ch: CHANNELS.includes(ch) ? ch : "unknown",
        running: src?.host.running && VERSION_RE.test(src.host.running) ? src.host.running : null,
        newest: src?.host.newest && VERSION_RE.test(src.host.newest) ? src.host.newest : null
    };
    const sections: CauseSourcesLike["sections"] = { ...(src?.sections ?? {}) };
    if (plugin && Object.keys(plugin).length) sections.plugin = plugin;
    let names = Object.keys(sections);
    while (names.length > SECTIONS_MAX) { delete sections[names.at(-1)!]; names = Object.keys(sections); }
    let ev = events.slice(0, EVENTS_PER_REPORT);
    const make = () => JSON.stringify({
        format: 1, kind, plugin: d.pluginVersion, build: d.buildId && BUILD_RE.test(d.buildId) ? d.buildId : null, os, host, sections, events: ev
    });
    let json = make();
    while (json.length > MAX_JSON && ev.length > 0) { ev = ev.slice(0, Math.floor(ev.length / 2)); json = make(); }
    while (json.length > MAX_JSON && Object.keys(sections).length > 0) {
        const biggest = Object.keys(sections).sort((a, b) => JSON.stringify(sections[b]).length - JSON.stringify(sections[a]).length)[0]!;
        delete sections[biggest];
        json = make();
    }
    return { json, sentUpTo: ev.length ? Math.max(...ev.map(e => e.s)) : 0 };
}

export interface CauseReporter {
    start(): void;
    /** An error was logged: report within ERROR_DELAY_MS (at most one in ERROR_GAP_MS). */
    noteError(): void;
    stop(): void;
}

export function createCauseReporter(d: CauseReportDeps): CauseReporter {
    let timers: unknown[] = [];
    let interval: unknown = null;
    let errorTimer: unknown = null;
    let lastErrorSend = 0;
    let busy = false;
    let stopped = false;
    let followUp = false;
    const later = (fn: () => void, ms: number) => {
        try {
            const t: unknown = d.setTimeout(() => { timers = timers.filter(x => x !== t); fn(); }, ms);
            timers.push(t);
        } catch { /* none */ }
    };

    async function send(kind: CauseKind, tries = 0): Promise<void> {
        if (stopped) return;
        if (busy) { if (tries < RETRIES) later(() => void send(kind, tries + 1), RETRY_MS); return; }
        busy = true;
        try {
            closeCounts();
            const src = await d.readSources().catch(() => null);
            let plugin: Record<string, Fact> | null = null;
            try { plugin = d.pluginFacts?.() ?? null; } catch { plugin = null; }
            const { json, sentUpTo } = buildCauseJson(kind, d, src, pendingDecisions(EVENTS_PER_REPORT), plugin);
            const r = await d.send(json).catch(() => "later" as const);
            if (r === "ok") {
                if (sentUpTo > 0) markDecisionsSent(sentUpTo);
                if (kind !== "error") await d.save({ dailyAt: d.now() }).catch(() => undefined);
                // More decisions than one report carries: the rest after the error gap, one follow-up at a time.
                if (pendingDecisions(1).length > 0 && !followUp) {
                    followUp = true;
                    later(() => { followUp = false; void send("error"); }, ERROR_GAP_MS);
                }
            } else if (r === "rejected") {
                // The relay refused the shape (400): this batch is dropped, never resent as is, so one bad
                // event cannot block every later report. The next report carries newer decisions.
                if (sentUpTo > 0) markDecisionsSent(sentUpTo);
                d.log?.("cause report refused by the relay (400); that batch is dropped");
            } else if (tries < RETRIES) {
                later(() => void send(kind, tries + 1), RETRY_MS * (tries + 1));
            }
        } catch (e) {
            d.log?.("cause report failed", String((e as Error)?.message ?? e).slice(0, 200));
        } finally {
            busy = false;
        }
    }

    async function dailyCheck(): Promise<void> {
        try {
            const raw = await d.load() as { dailyAt?: unknown } | null | undefined;
            const at = typeof raw?.dailyAt === "number" ? raw.dailyAt : 0;
            if (d.now() - at >= DAILY_MS) await send("daily");
        } catch { /* next hour */ }
    }

    return {
        start() {
            stopped = false;
            later(() => void send("start"), START_DELAY_MS);
            try { interval = d.setInterval(() => void dailyCheck(), DAILY_CHECK_MS); } catch { interval = null; }
        },
        noteError() {
            if (stopped || errorTimer !== null) return;
            const wait = Math.max(ERROR_DELAY_MS, lastErrorSend + ERROR_GAP_MS - d.now());
            try {
                errorTimer = d.setTimeout(() => { errorTimer = null; lastErrorSend = d.now(); void send("error"); }, wait);
            } catch { errorTimer = null; }
        },
        stop() {
            stopped = true;
            for (const t of timers) { try { d.clearTimeout(t); } catch { /* gone */ } }
            timers = [];
            if (errorTimer !== null) { try { d.clearTimeout(errorTimer); } catch { /* gone */ } errorTimer = null; }
            if (interval !== null) { try { d.clearInterval(interval); } catch { /* gone */ } interval = null; }
        }
    };
}
