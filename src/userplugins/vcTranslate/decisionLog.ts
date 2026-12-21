/**
 * THE DECISION LOG (2026-12-21): every decision Subline makes on this
 * computer, kept small and sent to the relay, so the owner never has to
 * guess what happened for a user (relay/src/causeChain.ts).
 *
 * ONE PIPELINE. Every part of the plugin calls `track(kind, fields)`:
 *   track("summary.state", { reason: "below-30", unread: 12, source: "discord-estimated" })
 *   track("notice.update", { act: "shown", version: "0.2.20" })
 *   track("error", { code: "rate-limited", status: 429 })
 * Frequent things (each translation, each local skip) are COUNTED instead
 * (`count(kind)`) and leave as one "counts" event per report.
 * The beacon (statusBeacon.ts) feeds it already: every error, every change
 * of the summary diagnosis, every translation count. causeReport.ts sends it.
 *
 * WHAT A FIELD MAY HOLD. A short code (letters, digits, `_ . : + -`, at most
 * 64 characters), a finite number, a boolean or null. Anything else is
 * dropped here and counted in `dropped`: never a message, a name, a path, an
 * address. A Discord id (a channel) goes through `idTag` first: a SHA-256 of
 * this install's own random salt and the id, so the relay can tell "the same
 * channel" without learning which one.
 *
 * BOUNDED. At most LOG_MAX events kept on this computer (the oldest go
 * first), at most FIELDS_MAX fields an event. Kept in Vencord's DataStore,
 * written at most once in SAVE_DELAY_MS (flushDecisions writes now, before a
 * restart). Nothing here throws.
 */

export const DECISION_STORE_KEY = "VcTranslate_decisionLog";
export const LOG_MAX = 200;
export const FIELDS_MAX = 13;
export const SAVE_DELAY_MS = 5_000;
/**
 * THE LOG CANNOT BE FLOODED (review 2026-12-21). One kind (an error aside)
 * goes in at most once per REPEAT_GAP_MS. A repeat inside the gap is HELD,
 * newest wins, with `skipped` counting the ones it replaced. The held one goes
 * in when that kind is allowed again, or before a report (closeCounts). So a
 * burst (a redraw per scroll, 100 messages in a background chat) costs at most
 * two entries per kind per gap, and its last state is never lost.
 */
export const REPEAT_GAP_MS = 30_000;
/** Keys one event may have, t, k and s included (relay causeChain.ts CAUSE_EVENT_MAX_KEYS). */
export const EVENT_KEYS_MAX = 16;

const KIND_RE = /^[a-z][A-Za-z0-9.]{0,39}$/;
const KEY_RE = /^[a-z][A-Za-z0-9]{0,31}$/;
const VALUE_RE = /^[A-Za-z0-9_.:+-]{0,64}$/;
/** Keys the log sets itself; a caller's field of that name is dropped. */
const RESERVED = new Set(["t", "k", "s"]);

export type DecisionValue = string | number | boolean | null;
export type DecisionFields = Record<string, DecisionValue | undefined>;
export interface DecisionEvent { t: number; k: string; s: number; [key: string]: DecisionValue }

interface Stored { v: 1; seq: number; sent: number; events: DecisionEvent[]; salt?: string }

export interface DecisionLogDeps {
    now: () => number;
    load: () => Promise<unknown>;
    save: (value: Stored) => Promise<void>;
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    /** Called after an "error" event, so the report can go within a minute. */
    onError?: () => void;
}

let deps: DecisionLogDeps | null = null;
let seq = 0;
let sent = 0;
let events: DecisionEvent[] = [];
let counts: Record<string, number> = {};
let salt: string | null = null;
let saveTimer: unknown = null;
let loaded = false;
/** Events tracked before the stored log was read: merged in after it. */
let early: DecisionEvent[] = [];
/** Per kind: when it last went in, and the newest repeat held back since. */
let lastAt: Record<string, number> = {};
let held: Record<string, DecisionEvent> = {};

function isError(kind: string): boolean {
    return kind === "error" || kind.endsWith(".error");
}

/** Put one event in the log. Over LOG_MAX the oldest NON-error goes first: noise never pushes an error out. */
function append(e: DecisionEvent): void {
    if (!loaded) {
        if (early.length < LOG_MAX) early.push(e);
        return;
    }
    e.s = ++seq;
    events.push(e);
    while (events.length > LOG_MAX) {
        const i = events.findIndex(x => !isError(x.k));
        events.splice(i === -1 ? 0 : i, 1);
    }
    scheduleSave();
}

/** Every held repeat goes in now (before a report). */
function releaseHeld(): void {
    const kinds = Object.keys(held);
    for (const k of kinds) {
        const e = held[k];
        delete held[k];
        lastAt[k] = e.t;
        append(e);
    }
}

/** One field value as the log keeps it, or undefined when it may not be kept. */
export function cleanValue(v: unknown): DecisionValue | undefined {
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= 1e15 ? v : undefined;
    if (typeof v === "string") return VALUE_RE.test(v) ? v : undefined;
    return undefined;
}

/** The fields as the log keeps them; `dropped` counts what was refused. Pure. */
export function cleanFields(fields: DecisionFields | undefined): Record<string, DecisionValue> {
    const out: Record<string, DecisionValue> = {};
    let dropped = 0, kept = 0;
    for (const [k, raw] of Object.entries(fields ?? {})) {
        if (raw === undefined) continue;
        const v = cleanValue(raw);
        if (!KEY_RE.test(k) || RESERVED.has(k) || v === undefined || kept >= FIELDS_MAX - 1) { dropped++; continue; }
        out[k] = v;
        kept++;
    }
    if (dropped > 0) out.dropped = dropped;
    return out;
}

/** Start the log for this session: read what an earlier session kept. Never throws. */
export async function startDecisionLog(d: DecisionLogDeps): Promise<void> {
    deps = d;
    try {
        const raw = await d.load() as Partial<Stored> | null | undefined;
        if (raw && raw.v === 1 && Array.isArray(raw.events)) {
            seq = typeof raw.seq === "number" && Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
            sent = typeof raw.sent === "number" && Number.isSafeInteger(raw.sent) && raw.sent >= 0 ? Math.min(raw.sent, seq) : 0;
            events = raw.events.filter(e => e && typeof e.t === "number" && typeof e.k === "string" && typeof e.s === "number").slice(-LOG_MAX);
            if (typeof raw.salt === "string" && /^[0-9a-f]{32}$/.test(raw.salt)) salt = raw.salt;
        }
    } catch { /* a fresh log */ }
    loaded = true;
    // Events from before the read get sequence numbers after the stored ones.
    for (const e of early) events.push({ ...e, s: ++seq });
    early = [];
    events = events.slice(-LOG_MAX);
    scheduleSave();
}

function scheduleSave(): void {
    if (!deps || !loaded || saveTimer !== null) return;
    try {
        saveTimer = deps.setTimeout(() => { saveTimer = null; void saveNow(); }, SAVE_DELAY_MS);
    } catch { saveTimer = null; }
}

async function saveNow(): Promise<void> {
    if (!deps || !loaded) return;
    try { await deps.save({ v: 1, seq, sent, events, ...(salt ? { salt } : {}) }); } catch { /* the next save tries again */ }
}

/** Write the log now (before a restart). Never throws, never waits longer than `maxMs`. */
export async function flushDecisions(maxMs = 500): Promise<void> {
    if (!deps) return;
    if (saveTimer !== null) { try { deps.clearTimeout(saveTimer); } catch { /* gone */ } saveTimer = null; }
    await Promise.race([saveNow(), new Promise<void>(r => setTimeout(r, maxMs))]);
}

/**
 * Note one decision. `kind`: a dotted code ("summary.state"); `fields`: why
 * and the inputs, as codes and counts. Never throws.
 */
export function track(kind: string, fields?: DecisionFields): void {
    try {
        if (typeof kind !== "string" || !KIND_RE.test(kind)) return;
        const t = deps ? deps.now() : Date.now();
        const e = { ...cleanFields(fields), t, k: kind, s: 0 } as DecisionEvent;
        if (isError(kind)) {
            append(e);
            deps?.onError?.();
            return;
        }
        const last = lastAt[kind];
        if (last !== undefined && t >= last && t - last < REPEAT_GAP_MS) {
            const skipped = held[kind] ? Number(held[kind].skipped ?? 0) + 1 : 0;
            // The relay takes at most 16 keys an event (CAUSE_EVENT_MAX_KEYS): `skipped` only fits beside fewer.
            held[kind] = skipped > 0 && Object.keys(e).length < EVENT_KEYS_MAX ? { ...e, skipped } : e;
            return;
        }
        const prev = held[kind];
        if (prev) { delete held[kind]; append(prev); }
        lastAt[kind] = t;
        append(e);
    } catch { /* the log must never become the failure */ }
}

/** Count a frequent decision (a translation, a local skip); sent as one "counts" event. Never throws. */
export function count(kind: string, by = 1): void {
    try {
        if (typeof kind !== "string" || !/^[a-z][A-Za-z0-9._-]{0,39}$/.test(kind)) return;
        const key = kind.replace(/\.(.)/g, (_, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
        if (!KEY_RE.test(key)) return;
        if (!(key in counts) && Object.keys(counts).length >= FIELDS_MAX - 1) return;
        counts[key] = (counts[key] ?? 0) + by;
    } catch { /* never */ }
}

/** Move the counts so far into one "counts" event (before a report). */
export function closeCounts(): void {
    releaseHeld();
    if (Object.keys(counts).length === 0) return;
    const c = counts;
    counts = {};
    track("counts", c);
}

/** The events the relay has not taken yet, oldest first, at most `max`. */
export function pendingDecisions(max: number): DecisionEvent[] {
    return events.filter(e => e.s > sent).slice(0, Math.max(0, max));
}

/** The relay took every event up to sequence `s`. */
export function markDecisionsSent(s: number): void {
    if (s > sent) { sent = Math.min(s, seq); scheduleSave(); }
}

/** This install's salt for idTag: 32 hex, made once and kept. */
function saltNow(): string {
    if (salt) return salt;
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    salt = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
    scheduleSave();
    return salt;
}

/** A Discord id as a tag the relay cannot reverse: 12 hex of SHA-256(salt + ":" + id). Null on any trouble. */
export async function idTag(id: unknown): Promise<string | null> {
    try {
        if (typeof id !== "string" || !/^\d{1,20}$/.test(id)) return null;
        const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${saltNow()}:${id}`));
        return [...new Uint8Array(d)].slice(0, 6).map(x => x.toString(16).padStart(2, "0")).join("");
    } catch {
        return null;
    }
}

/** Track with a channel tag (idTag) in `ch`. Never throws, never rejects. */
export function trackIn(kind: string, channelId: unknown, fields?: DecisionFields): void {
    void idTag(channelId).then(ch => track(kind, { ...fields, ch })).catch(() => track(kind, fields));
}

/** Tests only. */
export function __resetDecisionLog(): void {
    deps = null; seq = 0; sent = 0; events = []; counts = {}; salt = null; saveTimer = null; loaded = false; early = []; lastAt = {}; held = {};
}
export function __decisionState(): { seq: number; sent: number; events: DecisionEvent[]; counts: Record<string, number> } {
    return { seq, sent, events: [...events], counts: { ...counts } };
}
