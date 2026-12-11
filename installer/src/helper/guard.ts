/**
 * THE GUARD (0.2.15): the owner's rule is that no computer ever loses Subline
 * from Discord. The helper already repairs (helper.ts). This file adds the
 * three things a repair alone does not give:
 *
 *  1. ADOPTION. A Discord installed AFTER Subline (PTB or Canary later, or a
 *     Discord reinstalled under a new path) used to be "never patched" and
 *     was left without Subline for good. It is adopted when it is plain
 *     Discord, the guard has never seen it before, Uninstall did not release
 *     it, and Subline is in use on this account. A Discord that existed when
 *     the guard first looked, and that Subline does not own, was a choice
 *     (the installer asks which Discord), so it is never adopted.
 *
 *  2. A VERDICT for each run: ok, repaired, waiting (a running Discord holds
 *     the repair), repair-failed (with why), no-discord, dormant (Subline.app
 *     was removed). With since when, so "broken more than 6 hours" is a fact.
 *
 *  3. A REPORT to the relay: small and private (no names, no paths, no ids
 *     but the install id's scrambled form the relay already keys on), sent on
 *     a change, after a repair, and once a day; at most one per 10 minutes and
 *     48 a day; kept and retried when the relay is down. The guard works the
 *     same offline.
 *
 * And the USER NOTICE for a repair that keeps failing: built, and OFF until
 * the owner approves its exact words (docs/guard-user-messages.md).
 *
 * Everything here is pure: no clock, no disk, no network. helper.ts feeds it
 * and ports.ts carries out what it decides.
 */

import type { DiscordBranch } from "../patcher/locate.js";

/* ------------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------------ */

export const GUARD_REPORT_URL = "https://relay.subline.page/v1/guard";
export const GUARD_REPORT_FORMAT = 1;
/** A report at least this often while nothing changes, so "not reporting" means something. */
export const GUARD_HEARTBEAT_MS = 24 * 60 * 60_000;
/** Never two reports closer than this, whatever changed (a flapping state). */
export const GUARD_MIN_GAP_MS = 10 * 60_000;
export const GUARD_MAX_PER_DAY = 48;
/** After a failed send: wait this long, doubling per failure, at most GUARD_RETRY_MAX_MS. */
export const GUARD_RETRY_BASE_MS = 15 * 60_000;
export const GUARD_RETRY_MAX_MS = 6 * 60 * 60_000;
/** The network is never waited on longer than this. */
export const GUARD_SEND_TIMEOUT_MS = 8_000;
/** At most this many Discords in one report (stable, ptb, canary and one spare). */
export const GUARD_MAX_DISCORDS = 4;
/** How many stable ids the guard remembers as seen. */
export const GUARD_MAX_SEEN = 32;

/** The user notice: after this long broken, at most once in GUARD_USER_NOTICE_REPEAT_MS. */
export const GUARD_USER_NOTICE_AFTER_MS = 6 * 60 * 60_000;
export const GUARD_USER_NOTICE_REPEAT_MS = 24 * 60 * 60_000;
/**
 * OFF until the owner approves the exact text in docs/guard-user-messages.md.
 * Turning it on is this one line, in a release.
 */
export const GUARD_USER_NOTICE_ENABLED = false;
/**
 * The DRAFT text (docs/guard-user-messages.md, section A). Not shown while
 * GUARD_USER_NOTICE_ENABLED is false. No quote characters: the Windows
 * notifier replaces them.
 */
export const GUARD_USER_NOTICE_TEXT = {
    mac: "Subline could not put itself back into Discord after an update, so translation is off. Open Subline from Applications and it will finish the repair.",
    win: "Subline could not put itself back into Discord after an update, so translation is off. Open Subline from the Start menu and it will finish the repair."
} as const;

export function guardNoticeTextFor(platform: NodeJS.Platform): string {
    return platform === "win32" ? GUARD_USER_NOTICE_TEXT.win : GUARD_USER_NOTICE_TEXT.mac;
}

/* ------------------------------------------------------------------------ *
 * Types
 * ------------------------------------------------------------------------ */

/** One Discord's state after a run. */
export type GuardDiscordState = "ok" | "repaired" | "waiting" | "repair-failed";
/** The computer's state after a run: the worst Discord, or one of the two no-Discord states. */
export type GuardState = GuardDiscordState | "no-discord" | "dormant";

const DISCORD_STATES: readonly GuardDiscordState[] = ["ok", "repaired", "waiting", "repair-failed"];
const GUARD_STATES: readonly GuardState[] = [...DISCORD_STATES, "no-discord", "dormant"];
/** Worst first: the computer's state is the first of these any Discord is in. */
const WORST_FIRST: readonly GuardDiscordState[] = ["repair-failed", "waiting", "repaired", "ok"];

export interface GuardDiscord {
    /** Discord's channel. */
    ch: DiscordBranch;
    /** Discord's version, or null when unreadable. */
    ver: string | null;
    st: GuardDiscordState;
    /** A short code (an error code, a settle status), or null. */
    why: string | null;
    /** Adopted by the guard in this run (a Discord installed after Subline). */
    adopted?: boolean;
    /** Discord is running without the Subline on disk (a restart is waiting). */
    restart?: boolean;
}

export interface GuardMemory {
    /** Stable ids of every Discord the guard has seen (adoption rule). */
    seen: string[];
    /** The first look happened: `seen` holds what existed then. */
    seeded: boolean;
    state: GuardState | null;
    why: string | null;
    /** When `state` began. */
    since: number | null;
    /** When Discord last stopped having a working Subline (waiting or repair-failed), or null. */
    brokenSince: number | null;
    /** Repairs since the last report that reached the relay. */
    repairsUnsent: number;
    /** The app version this helper updated itself to, not reported yet. */
    appUpdatedUnsent: string | null;
    lastSentAt: number | null;
    /** What the last report said (state, why, discords), to tell a change. */
    lastSentKey: string | null;
    /** The UTC day `sentToday` counts. */
    sentDay: string | null;
    sentToday: number;
    failedSends: number;
    /** No send before this (after a failure). */
    nextTryAt: number | null;
    /** When the user notice was last shown. */
    noticeAt: number | null;
    /** This helper's random id (32 hex), for a computer with no install id. */
    guardId: string | null;
}

export function emptyGuardMemory(): GuardMemory {
    return {
        seen: [], seeded: false, state: null, why: null, since: null, brokenSince: null,
        repairsUnsent: 0, appUpdatedUnsent: null, lastSentAt: null, lastSentKey: null,
        sentDay: null, sentToday: 0, failedSends: 0, nextTryAt: null, noticeAt: null, guardId: null
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** Whatever is on disk, as a usable memory. Never throws. */
export function parseGuardMemory(raw: unknown): GuardMemory {
    const memory = emptyGuardMemory();
    if (!isRecord(raw)) return memory;
    if (Array.isArray(raw.seen)) {
        memory.seen = [...new Set(raw.seen.filter((id): id is string => typeof id === "string" && id !== ""))].slice(-GUARD_MAX_SEEN);
    }
    memory.seeded = raw.seeded === true;
    const state = str(raw.state);
    memory.state = GUARD_STATES.includes(state as GuardState) ? state as GuardState : null;
    memory.why = str(raw.why);
    memory.since = num(raw.since);
    memory.brokenSince = num(raw.brokenSince);
    memory.repairsUnsent = count(raw.repairsUnsent);
    memory.appUpdatedUnsent = str(raw.appUpdatedUnsent);
    memory.lastSentAt = num(raw.lastSentAt);
    memory.lastSentKey = str(raw.lastSentKey);
    memory.sentDay = str(raw.sentDay);
    memory.sentToday = count(raw.sentToday);
    memory.failedSends = count(raw.failedSends);
    memory.nextTryAt = num(raw.nextTryAt);
    memory.noticeAt = num(raw.noticeAt);
    const id = str(raw.guardId);
    memory.guardId = id !== null && /^[0-9a-f]{32}$/.test(id) ? id : null;
    return memory;
}

/* ------------------------------------------------------------------------ *
 * Adoption
 * ------------------------------------------------------------------------ */

export interface AdoptionInput {
    stableId: string;
    /** The install's state kind (InstallState.kind). */
    kind: string;
    released: boolean;
    /** The guard saw this Discord before (memory.seen). */
    seenBefore: boolean;
    /** The first look already happened (memory.seeded). */
    seeded: boolean;
    /** At least one Discord on this account is Subline's and not released. */
    sublineInUse: boolean;
    /** The guard is dormant (Subline.app removed). */
    dormant: boolean;
}

export type AdoptionVerdict =
    | { adopt: true }
    | { adopt: false; reason: "dormant" | "released" | "not-plain" | "first-look" | "seen-before" | "not-in-use" };

/**
 * Should a Discord Subline has never patched be adopted? Only a NEW one: the
 * first look records what exists (the installer asked the user which Discord,
 * so the others were a choice), and only a Discord first seen after that is
 * new. Worst case first: every "no" is checked before the one "yes".
 */
export function adoptionVerdict(input: AdoptionInput): AdoptionVerdict {
    if (input.dormant) return { adopt: false, reason: "dormant" };
    if (input.released) return { adopt: false, reason: "released" };
    if (input.kind !== "unpatched") return { adopt: false, reason: "not-plain" };
    if (!input.seeded) return { adopt: false, reason: "first-look" };
    if (input.seenBefore) return { adopt: false, reason: "seen-before" };
    if (!input.sublineInUse) return { adopt: false, reason: "not-in-use" };
    return { adopt: true };
}

/** Add ids to `seen`, newest last, at most GUARD_MAX_SEEN. */
export function rememberSeen(memory: GuardMemory, ids: readonly string[]): void {
    const seen = memory.seen.filter(id => !ids.includes(id));
    memory.seen = [...seen, ...ids].slice(-GUARD_MAX_SEEN);
}

/* ------------------------------------------------------------------------ *
 * The verdict
 * ------------------------------------------------------------------------ */

/** The computer's state from its Discords. No Discord at all: "no-discord". */
export function overallState(discords: readonly GuardDiscord[]): { state: GuardState; why: string | null } {
    if (discords.length === 0) return { state: "no-discord", why: null };
    for (const state of WORST_FIRST) {
        const hit = discords.find(d => d.st === state);
        if (hit !== undefined) return { state, why: hit.why };
    }
    return { state: "ok", why: null };
}

/** A broken state: Discord runs (or will run) without a working Subline and the guard could not fix it yet. */
export function isBroken(state: GuardState | null): boolean {
    return state === "repair-failed" || state === "waiting";
}

/**
 * Move the memory to this run's verdict. A clock that went backwards never
 * makes a negative duration: a `since` in the future is pulled back to now.
 */
export function advanceGuard(
    memory: GuardMemory,
    verdict: { state: GuardState; why: string | null; repairs: number; appUpdatedTo: string | null },
    now: number
): void {
    if (memory.since !== null && memory.since > now) memory.since = now;
    if (memory.brokenSince !== null && memory.brokenSince > now) memory.brokenSince = now;
    if (memory.state !== verdict.state) memory.since = now;
    memory.state = verdict.state;
    memory.why = verdict.why;
    if (isBroken(verdict.state)) {
        if (memory.brokenSince === null) memory.brokenSince = now;
    } else {
        // Repaired, ok, dormant (the user removed Subline) or no Discord at
        // all: nothing is broken, and a later break may be told again.
        memory.brokenSince = null;
        memory.noticeAt = null;
    }
    memory.repairsUnsent = Math.min(999, memory.repairsUnsent + Math.max(0, verdict.repairs));
    if (verdict.appUpdatedTo !== null) memory.appUpdatedUnsent = verdict.appUpdatedTo;
}

/** How long the computer has been broken, or 0. */
export function brokenForMs(memory: GuardMemory, now: number): number {
    if (memory.brokenSince === null) return 0;
    return Math.max(0, now - memory.brokenSince);
}

/* ------------------------------------------------------------------------ *
 * The report
 * ------------------------------------------------------------------------ */

export interface GuardReport {
    format: typeof GUARD_REPORT_FORMAT;
    /** The install id's scrambled form (first 16 hex of SHA-256 of "free_<id>"), or null. */
    inst: string | null;
    /** The first 16 hex of SHA-256 of this helper's random id. */
    gid: string;
    os: "mac" | "win";
    /** The Subline app (helper) version. */
    app: string;
    state: GuardState;
    why: string | null;
    /** Epoch ms the state began. */
    since: number | null;
    /** Epoch ms Discord stopped having a working Subline, or null. */
    brokenSince: number | null;
    repairs: number;
    appUpdated: string | null;
    /** The helper runs from the guard copy (old computers upgraded by the mod). */
    copy?: boolean;
    discords: GuardDiscord[];
}

/** What the last report said, to tell a change from a repeat. */
export function reportKey(state: GuardState, why: string | null, discords: readonly GuardDiscord[]): string {
    const parts = discords.map(d => `${d.ch}:${d.ver ?? "?"}:${d.st}:${d.why ?? ""}`).sort();
    return `${state}|${why ?? ""}|${parts.join(",")}`;
}

function utcDay(now: number): string {
    return new Date(now).toISOString().slice(0, 10);
}

export type SendDecision =
    | { send: true; reason: "first" | "changed" | "repaired" | "app-updated" | "heartbeat" | "retry" }
    | { send: false; reason: "too-soon" | "day-cap" | "backoff" | "nothing-new" };

/**
 * Is a report due now? Worst case first: the day cap and the backoff hold
 * everything; a change, a repair or an app update goes at once unless one went
 * within GUARD_MIN_GAP_MS; otherwise the daily heartbeat. A last send in the
 * future (the clock went back) counts as long ago.
 */
export function sendDecision(memory: GuardMemory, key: string, now: number): SendDecision {
    const day = utcDay(now);
    const sentToday = memory.sentDay === day ? memory.sentToday : 0;
    if (sentToday >= GUARD_MAX_PER_DAY) return { send: false, reason: "day-cap" };
    const lastSent = memory.lastSentAt !== null && memory.lastSentAt <= now ? memory.lastSentAt : null;
    if (memory.nextTryAt !== null && memory.nextTryAt > now && memory.nextTryAt - now <= GUARD_RETRY_MAX_MS) {
        return { send: false, reason: "backoff" };
    }
    const something =
        memory.lastSentKey === null ? "first"
            : memory.lastSentKey !== key ? "changed"
                : memory.repairsUnsent > 0 ? "repaired"
                    : memory.appUpdatedUnsent !== null ? "app-updated"
                        : null;
    if (something !== null) {
        if (lastSent !== null && now - lastSent < GUARD_MIN_GAP_MS && memory.failedSends === 0) return { send: false, reason: "too-soon" };
        return { send: true, reason: memory.failedSends > 0 ? "retry" : something };
    }
    if (lastSent === null || now - lastSent >= GUARD_HEARTBEAT_MS) return { send: true, reason: memory.failedSends > 0 ? "retry" : "heartbeat" };
    return { send: false, reason: "nothing-new" };
}

/** After a send: success clears what it carried; failure backs off. */
export function noteSent(memory: GuardMemory, key: string, ok: boolean, now: number): void {
    const day = utcDay(now);
    if (memory.sentDay !== day) {
        memory.sentDay = day;
        memory.sentToday = 0;
    }
    memory.sentToday += 1;
    if (ok) {
        memory.lastSentAt = now;
        memory.lastSentKey = key;
        memory.repairsUnsent = 0;
        memory.appUpdatedUnsent = null;
        memory.failedSends = 0;
        memory.nextTryAt = null;
        return;
    }
    memory.failedSends = Math.min(20, memory.failedSends + 1);
    const delay = Math.min(GUARD_RETRY_MAX_MS, GUARD_RETRY_BASE_MS * 2 ** Math.min(memory.failedSends - 1, 10));
    memory.nextTryAt = now + delay;
}

/** The report body. Short codes only: never a path, a name or an error text. */
export function buildGuardReport(o: {
    memory: GuardMemory;
    inst: string | null;
    gid: string;
    platform: NodeJS.Platform;
    appVersion: string;
    discords: readonly GuardDiscord[];
    copy: boolean;
}): GuardReport {
    const why = (w: string | null): string | null => (w === null ? null : safeCode(w));
    return {
        format: GUARD_REPORT_FORMAT,
        inst: o.inst !== null && /^[0-9a-f]{16}$/.test(o.inst) ? o.inst : null,
        gid: o.gid,
        os: o.platform === "win32" ? "win" : "mac",
        app: /^\d+\.\d+\.\d+$/.test(o.appVersion) ? o.appVersion : "0.0.0",
        state: o.memory.state ?? "ok",
        why: why(o.memory.why),
        since: o.memory.since,
        brokenSince: o.memory.brokenSince,
        repairs: o.memory.repairsUnsent,
        appUpdated: o.memory.appUpdatedUnsent !== null && /^\d+\.\d+\.\d+$/.test(o.memory.appUpdatedUnsent) ? o.memory.appUpdatedUnsent : null,
        ...(o.copy ? { copy: true } : {}),
        discords: o.discords.slice(0, GUARD_MAX_DISCORDS).map(d => ({
            ch: d.ch,
            ver: d.ver !== null && /^\d+(\.\d+){1,3}$/.test(d.ver) ? d.ver : null,
            st: d.st,
            why: why(d.why),
            ...(d.adopted === true ? { adopted: true } : {}),
            ...(d.restart === true ? { restart: true } : {})
        }))
    };
}

/** A reason as a short code: letters, digits, dash, underscore, colon; at most 40. */
export function safeCode(text: string): string {
    // Only the leading code: whatever follows a space or a slash (a path, a
    // sentence) is dropped, never squeezed into the code.
    const head = /^[A-Za-z0-9_:-]*/.exec(text.trim())?.[0] ?? "";
    const cleaned = head.replace(/[:-]+$/g, "").slice(0, 40);
    return cleaned === "" ? "unknown" : cleaned;
}

/* ------------------------------------------------------------------------ *
 * The user notice
 * ------------------------------------------------------------------------ */

/**
 * Show the user notice now? Only when enabled (owner approval), only for a
 * repair that FAILED (not one waiting on a restart, which the restart window
 * already asks for), after GUARD_USER_NOTICE_AFTER_MS, at most once in
 * GUARD_USER_NOTICE_REPEAT_MS.
 */
export function userNoticeDue(memory: GuardMemory, now: number, enabled: boolean = GUARD_USER_NOTICE_ENABLED): boolean {
    if (!enabled) return false;
    if (memory.state !== "repair-failed") return false;
    if (brokenForMs(memory, now) < GUARD_USER_NOTICE_AFTER_MS) return false;
    if (memory.noticeAt !== null && memory.noticeAt <= now && now - memory.noticeAt < GUARD_USER_NOTICE_REPEAT_MS) return false;
    return true;
}
