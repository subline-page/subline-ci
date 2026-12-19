/**
 * CHAT SUMMARY (0.2.15): the messages a reader has not read, in a few lines.
 *
 * THE BASE RULE (owner, 2026-12-04). A summary is for messages the reader has
 * neither read nor had summarised. Once a summary is SEEN (drawn in an open
 * panel), its messages are done: never offered again, not after leaving,
 * coming back or restarting Discord ("summarised up to" per channel, kept per
 * Discord account in the DoneBook, the newest SUMMARY_DONE_CAP channels).
 * The offer takes as little room as it can and never any from typing.
 *
 * THE OFFER (SUMMARY_MIN_UNREAD or more new messages; fewer: nothing).
 *  - Discord's blue "N new messages" bar on screen: "✦ Summarize" inside it.
 *  - No bar (a voice chat, Discord marked it read, the patch did not apply):
 *    a small number badge ON ✦ ("45+"), absolutely placed, no width added.
 *    Its click never reaches ✦. ✦ hidden by the reader: no badge.
 *  - New messages count from the later of Discord's last read message and the
 *    reader's mark (afterMark); the next summary covers only those.
 *  - Discord marks the chat read while the reader looks (voice chats do on
 *    open): the offer is KEPT for this visit, until the reader leaves,
 *    summarises, or presses Mark As Read.
 *  - A message the reader watches arrive is read: Discord marks it read
 *    inside its own MESSAGE_CREATE (reader at the bottom of the open, focused
 *    chat), before any listener runs, so it is never counted. One that came
 *    while the chat was not on screen (scrolled up, window in the background,
 *    idle) is unread in Discord and counts once. The count never exceeds the
 *    messages after the read point (mergeUnread).
 *  - Free readers: the same offer; a tap opens the plan page and lets those
 *    messages go (no offer again until SUMMARY_MIN_UNREAD newer ones).
 *  - The relay's daily limit (summary_limit): said once in the panel, then no
 *    offer anywhere until the next UTC day. The answer that uses the last one
 *    (left: 0) starts that already, so no press is wasted on "More tomorrow".
 *
 * THE PANEL. Pressing opens it at once with the loading line (the button says
 * busy). It drops down INSIDE the chat under Discord's blue bar (a host
 * patched into the messages wrapper), or above the message box when that
 * host is missing. While it is open with a summary, no offer shows. ✕ closes
 * it; the reader can open it again ("✦ Summary" in the bar, a dot on ✦)
 * until they leave or a new offer replaces it. Leaving or Mark As Read: gone
 * for good. Jump keeps it open (Discord centres the message; the panel stays
 * in the top half). An error shows in it with Try again; nothing is done.
 * Over SUMMARY_MAX_MESSAGES (or a relay that read only the latest): the newest
 * are summarised, the panel says so, and all of them are done: no press ever
 * pays for the same summary twice. Messages that come while it loads are not in it.
 * The reader leaves while it loads: the answer is kept and opens on return
 * only while its messages are still new.
 *
 * Pure: every Discord, storage and relay call is a dependency, so this is
 * tested on its own (tests/chatSummary.test.ts).
 */
import { type MarkupResolvers, renderDiscordMarkup } from "./discordMarkup";
import type { ChatSummary, RelaySummaryResult } from "./engines/relay";
import {
    SUMMARY_DIAG_KINDS as CHANNEL_KINDS, SUMMARY_DIAG_REASONS as SUMMARY_REASONS, SUMMARY_DIAG_SOURCES as COUNT_SOURCES,
    type SummaryDiag
} from "./statusShape";
import { fitTexts, graphemes, MIDDLE_MARK, shortenMiddle, SUMMARY_FIT_FLOOR, SUMMARY_MAX_CHARS, SUMMARY_MAX_TEXT, summaryName, summaryText, withinMaxChars } from "./summaryText";

export { CHANNEL_KINDS, COUNT_SOURCES, SUMMARY_REASONS, type SummaryDiag };

export const SUMMARY_MIN_UNREAD = 30;
export const SUMMARY_MAX_MESSAGES = 400;
/** Discord's REST page size for a channel's messages. */
export const SUMMARY_PAGE = 100;
/** UTF-16 units of one message sent whole; a longer one is shortened FROM THE MIDDLE (summaryText.ts). */
export const SUMMARY_SEND_TEXT = SUMMARY_MAX_TEXT;
/** All texts together, in UTF-16 units: the relay's SUMMARY_MAX_CHARS (the same constant, summaryText.ts). */
export const SUMMARY_SEND_CHARS = SUMMARY_MAX_CHARS;
/** The request's size limit (engines/relay.ts SUMMARY_MAX_JSON), with room to spare. */
export const SUMMARY_SEND_BYTES = 250_000;
export { fitTexts, graphemes, MIDDLE_MARK, shortenMiddle, SUMMARY_FIT_FLOOR };

export const SUMMARY_COPY = {
    /** The offer in full words: the badge's and the bar button's tooltip. */
    bar: (n: number, more: boolean) => `✦ Summarize ${n}${more ? "+" : ""} new messages`,
    /** The badge's tooltip for a reader without the AI plan. */
    freeTitle: (n: number, more: boolean) => `✦ Summarize ${n}${more ? "+" : ""} new messages: on the AI plan`,
    /** Inside Discord's blue bar, which already says how many. */
    barShort: "✦ Summarize",
    busy: "✦ Summarizing…",
    /**
     * In the message box: a badge ON the ✦ (Discord's own unread-badge shape),
     * so the summary takes no room from typing at all, even in a narrow voice
     * chat. The full words are its tooltip.
     */
    chip: (n: number, more: boolean) => n > 999 ? "999+" : `${n}${more ? "+" : ""}`,
    chipBusy: "…",
    open: "✦ Summary",
    /** The tooltip of "✦ Summary" in the bar and of the dot on ✦. */
    reopen: "✦ Open the summary again",
    free: "✦ Summary: on the AI plan",
    loading: (n: number, more: boolean) => `Reading ${n}${more ? "+" : ""} new messages…`,
    private: "Only you see this summary",
    close: "Close the summary",
    jump: "Jump",
    limit: "That's today's 5 summaries. More tomorrow.",
    failed: "The summary didn't work.",
    retry: "Try again",
    /** Fewer read than were new (over SUMMARY_MAX_MESSAGES, or the relay left out the oldest): what the summary covers. The earlier ones are done all the same. */
    covers: (covered: number, total: number, more: boolean) => `The latest ${covered} of ${total}${more ? "+" : ""} new messages; the earlier ones are not in this summary`,
    nothing: "No messages to summarize here."
} as const;

/**
 * Discord's ReadStateStore, the reads used here (Vencord's
 * packages/discord-types ReadStateStore.d.ts has the same names). The
 * optional ones are read only when present.
 */
export interface ReadStateLike {
    ackMessageId(channelId: string): string | null | undefined;
    getUnreadCount(channelId: string): number;
    hasUnread(channelId: string): boolean;
    isEstimated?(channelId: string): boolean;
    getTrackedAckMessageId?(channelId: string): string | null | undefined;
    hasTrackedUnread?(channelId: string): boolean;
    lastMessageId?(channelId: string): string | null | undefined;
}

/** A message as Discord's REST API (or MessageStore) has it, the fields used here. */
export interface RawMessage {
    id: string;
    type?: number;
    content?: string;
    author?: { id?: string; username?: string; global_name?: string | null; globalName?: string | null; };
    /** The people mentioned (REST: user objects), the last place a mention's name is found. */
    mentions?: Array<{ id?: string; username?: string; global_name?: string | null; globalName?: string | null; } | string>;
    attachments?: unknown[];
    embeds?: Array<{ title?: string; description?: string; }>;
    sticker_items?: unknown[];
    stickerItems?: unknown[];
}

/** Plain decimal without a leading zero: for two of these, numeric order is length, then text order. */
const CANONICAL_ID = /^(?:0|[1-9]\d*)$/;

/**
 * A Discord id (snowflake) compared as the number it is. Hot: every refresh
 * compares each loaded id (up to the 5,000 of a window) with the read point,
 * so real snowflakes are compared as text (no BigInt per call; the same
 * order, tests/chatSummary.test.ts "compareIds"); anything else goes the BigInt way.
 */
export function compareIds(a: string, b: string): number {
    if (CANONICAL_ID.test(a) && CANONICAL_ID.test(b)) {
        if (a.length !== b.length) return a.length < b.length ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    }
    try {
        const x = BigInt(a), y = BigInt(b);
        return x < y ? -1 : x > y ? 1 : 0;
    } catch {
        return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
    }
}

const ID_RE = /^\d{1,20}$/;

/** The last read message compared: null (nothing read) is the oldest. */
function compareAcks(a: string | null, b: string | null): number {
    if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
    return compareIds(a, b);
}

/* -------------------------------------------------------------- unread -- */

/** Where the count came from (status.json `summary.source`). */
export type CountSource = typeof COUNT_SOURCES[number];

/** What the reader has unread in one channel. */
export interface Unread {
    channelId: string;
    guildId: string | null;
    /** The last message read, or null when nothing in the channel was read. */
    ackId: string | null;
    count: number;
    /** The count may be short (Discord's estimate, or a loaded window that starts after the last read one). */
    more: boolean;
    source: CountSource;
    /**
     * Discord's newest message in the channel when this count was taken
     * (ReadStateStore.lastMessageId), when known. A message newer than it that
     * Discord had already marked read by the next look was read while it came
     * (Discord marks a message read inside its own MESSAGE_CREATE when the
     * reader is at the bottom of the open chat, before any listener runs): it
     * is never counted.
     */
    top?: string | null;
    /**
     * The count is exact (round 4): Discord's own count (not an estimate), or
     * every loaded message from the mark to Discord's newest. At the same last
     * read message an exact count is trusted, also when it is lower (messages
     * deleted); a count from a loaded window is not (it moves with scrolling).
     */
    exact?: boolean;
    /**
     * A kept count after Discord moved its last read message past `ackId`
     * (mergeUnread): `before` messages from `ackId` up to `splitAck` (fixed
     * once counted) and Discord's own count `after` it. count = before + after,
     * so the same Discord state merged again gives the same count: a message
     * is counted once, however often the button is drawn (the 999+ badge,
     * 2026-12-18: the old merge added Discord's count again at every draw).
     */
    split?: { before: number; splitAck: string; after: number; top?: string | null; };
}

const idOrNull = (v: unknown): string | null => typeof v === "string" && ID_RE.test(v) ? v : null;
/** The most unread one channel is counted with (status.json's own limit): a larger number from Discord is not a real count. */
export const SUMMARY_COUNT_MAX = 1_000_000;
const countOf = (v: unknown): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), SUMMARY_COUNT_MAX) : 0;

/**
 * What Discord says is unread in `channelId` NOW, or null when nothing is.
 * Discord's count first (the one its blue bar shows); else, while Discord
 * still says the channel is unread, the loaded messages after the last read
 * one. Throws when Discord's store does (the caller logs it).
 */
export function liveUnread(rs: ReadStateLike, channelId: string, guildId: string | null, loadedIds: () => readonly string[]): Unread | null {
    const count = countOf(rs.getUnreadCount(channelId));
    const ackId = idOrNull(rs.ackMessageId(channelId));
    let top: string | null = null;
    try { top = idOrNull(rs.lastMessageId?.(channelId)); } catch { top = null; }
    if (count > 0) {
        const more = rs.isEstimated?.(channelId) === true;
        return { channelId, guildId, ackId, count, more, source: more ? "discord-estimated" : "discord", top, ...(more ? {} : { exact: true }) };
    }
    const unread = rs.hasUnread(channelId) === true || rs.hasTrackedUnread?.(channelId) === true;
    if (!unread) return null;
    const ack = ackId ?? idOrNull(rs.getTrackedAckMessageId?.(channelId));
    const ids = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id));
    const newer = ids.filter(id => ack === null || compareIds(id, ack) > 0);
    if (newer.length === 0) return null;
    // Exactly these when the last read message is loaded too; a lower bound otherwise.
    const covers = ack !== null && ids.some(id => compareIds(id, ack) <= 0);
    return { channelId, guildId, ackId: ack, count: newer.length, more: !covers, source: "loaded", top };
}

/**
 * What to offer, from what was kept and what Discord says now:
 *  - nothing unread now: the kept state when it was worth offering (30+), as
 *    "kept" (Discord marked the channel read after the reader saw it);
 *  - unread now and nothing worth keeping: Discord's;
 *  - Discord's last read message is OLDER than the kept one (marked unread
 *    further back): Discord's;
 *  - the same last read message: Discord's, never fewer than kept;
 *  - a NEWER last read message (Discord marked part read, more came since):
 *    the kept start; the messages up to Discord's last read one (`before`,
 *    counted once) plus Discord's count after it (`after`, replaced, never
 *    added again). Idempotent: the same `live` merged again changes nothing.
 *
 * `before` grows only when Discord's last read message moves, by the
 * messages counted before that are now read (never by one that came and was
 * read at once: Discord reads a message the reader watches arrive inside its
 * own MESSAGE_CREATE, so it is never seen unread here):
 *  - the new last read message is at or past the newest message of the last
 *    count (`top`): every message counted after the old one (`after`);
 *  - else the loaded messages between the old and the new one, when the old
 *    one is loaded (exact: all of them were counted, none is newer than `top`);
 *  - else `after` less what Discord still counts after the new one, the
 *    messages newer than `top` taken out when the loaded window shows them;
 *    when it does not, as if none came (fewer, never more than exist).
 */
export function mergeUnread(kept: Unread | null, live: Unread | null, loadedIds?: () => readonly string[], ackNow?: string | null): Unread | null {
    // A kept state that is not whole (a count that is not a count, a split that does not add up) is dropped: Discord's counts again.
    if (kept !== null && !wholeUnread(kept)) kept = null;
    if (kept && live && kept.channelId !== live.channelId) kept = null;
    // Worth keeping: 30 or more, or a part Discord read this visit (it rebuilds the total when Discord counts again).
    const worth = kept !== null && (kept.count >= SUMMARY_MIN_UNREAD || (kept.split?.before ?? 0) > 0);
    if (live === null) {
        if (!worth) return null;
        // Nothing unread while Discord's last read message did not move: the unread ones were deleted, not read
        // (reading moves it). Only those go: the part Discord read before stays (a reconnect that reports 0 once
        // keeps it too, and Discord's count after it adds up again: before + after).
        if (typeof ackNow === "string" && ID_RE.test(ackNow) && ackNow === (kept!.split?.splitAck ?? kept!.ackId)) {
            const k = kept!;
            const read = k.split ? readPartNow(k.split.before, k.ackId, k.split.splitAck, loadedIds) : 0;
            if (!k.split || read === 0) return null;
            return { ...k, count: read, source: "kept", split: { ...k.split, before: read, after: 0 } };
        }
        return { ...kept!, source: "kept" };
    }
    if (!worth) return live;
    const k = kept!;
    const order = compareAcks(live.ackId, k.ackId);
    if (order < 0) return live;
    // The same last read message: an exact count is trusted (deleted messages go); a loaded-window count never counts fewer.
    if (order === 0) return live.exact || live.count >= k.count ? live : { ...live, count: k.count, more: live.more || k.more };
    // Newer than kept's start, so a message id.
    const at = live.ackId!;
    const prevAck = k.split?.splitAck ?? k.ackId;
    const prevAfter = k.split ? k.split.after : k.count;
    const prevTop = k.split ? k.split.top ?? null : k.top ?? null;
    const base = k.split?.before ?? 0;
    const step = compareAcks(at, prevAck);
    let before: number;
    // The same split point: the part read before, less any of it deleted since (exact only).
    if (step === 0) before = readPartNow(base, k.ackId, at, loadedIds);
    else if (step > 0) before = base + readSince(prevAck, prevAfter, prevTop, at, live, loadedIds);
    // Discord moved back, still after kept's start: recount from the start, never more than before.
    else before = between(k.ackId, at, loadedIds) ?? Math.min(base, k.count);
    const top = live.top ?? prevTop;
    return { ...k, count: before + live.count, more: k.more || live.more, source: "kept", split: { before, splitAck: at, after: live.count, top } };
}

/**
 * Of the `prevAfter` messages counted after `prevAck` (the newest of them
 * `prevTop`), how many Discord has read now that its last read message is
 * `at` (mergeUnread). Never more than `prevAfter`. Never throws.
 */
function readSince(prevAck: string | null, prevAfter: number, prevTop: string | null, at: string, live: Unread, loadedIds?: () => readonly string[]): number {
    if (prevTop !== null && compareIds(at, prevTop) >= 0) return prevAfter;
    const exact = between(prevAck, at, loadedIds);
    if (exact !== null) return Math.min(exact, prevAfter);
    // Still counted after `at`: Discord's count now, less the messages newer than prevTop (when the window shows them all).
    const came = prevTop === null ? null : newerLoaded(prevTop, live.top ?? null, loadedIds);
    const left = Math.max(0, live.count - (came ?? 0));
    return Math.max(0, Math.min(prevAfter, prevAfter - left));
}

/** The loaded messages newer than `from`, when the loaded window holds `from` (or older) and the newest `top`; else null. Never throws. */
function newerLoaded(from: string, top: string | null, loadedIds?: () => readonly string[]): number | null {
    if (!loadedIds || top === null) return null;
    try {
        const ids = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id));
        if (!ids.some(id => compareIds(id, from) <= 0) || !ids.some(id => compareIds(id, top) >= 0)) return null;
        return ids.filter(id => compareIds(id, from) > 0).length;
    } catch {
        return null;
    }
}

const okCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
/** A kept state that adds up: counts that are counts, ids that are ids, before + after = count. */
function wholeUnread(u: Unread): boolean {
    const idOrNone = (v: unknown) => v === undefined || v === null || (typeof v === "string" && ID_RE.test(v));
    if (!okCount(u.count) || typeof u.channelId !== "string" || (u.ackId !== null && !(typeof u.ackId === "string" && ID_RE.test(u.ackId))) || !idOrNone(u.top)) return false;
    if (u.split === undefined) return true;
    const sp = u.split;
    return sp !== null && typeof sp === "object" && okCount(sp.before) && okCount(sp.after) && sp.before + sp.after === u.count
        && typeof sp.splitAck === "string" && ID_RE.test(sp.splitAck) && idOrNone(sp.top);
}

/** The loaded messages after `from` up to and including `to`; null when `from` is unknown or not loaded (not exact). Never throws. */
function between(from: string | null, to: string, loadedIds?: () => readonly string[]): number | null {
    if (!loadedIds || from === null) return null;
    try {
        const ids = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id));
        if (!ids.some(id => compareIds(id, from) <= 0)) return null;
        return ids.filter(id => compareIds(id, from) > 0 && compareIds(id, to) <= 0).length;
    } catch {
        return null;
    }
}

/**
 * The part Discord read (`before`, from `from` up to `to`), less the ones
 * deleted since: the loaded messages in that range when the window holds both
 * ends (exact), never more than `before`; else `before` as it is.
 */
function readPartNow(before: number, from: string | null, to: string, loadedIds?: () => readonly string[]): number {
    if (!loadedIds || from === null || before === 0) return before;
    try {
        const ids = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id));
        if (!ids.some(id => compareIds(id, from) <= 0) || !ids.some(id => compareIds(id, to) >= 0)) return before;
        return Math.min(before, ids.filter(id => compareIds(id, from) > 0 && compareIds(id, to) <= 0).length);
    } catch {
        return before;
    }
}

/** What kind of chat (status.json `summary.kind`). */
export type ChannelKind = typeof CHANNEL_KINDS[number];

/** Discord's channel type number as one of CHANNEL_KINDS. */
export function channelKind(type: unknown): ChannelKind {
    switch (type) {
        case 0: case 5: return "text";
        case 2: case 13: return "voice";
        case 1: return "dm";
        case 3: return "group";
        case 10: case 11: case 12: return "thread";
        default: return "other";
    }
}

/**
 * The newest unread messages, oldest first, at most `max`: Discord's history
 * read backwards from the newest, page by page, until the last read message
 * (ackId) or `max`. `fetchPage(before)` answers one page (any order).
 * `info.complete` (when given) says whether the fetch reached the last read
 * message or the start of the channel: false means older unread messages may
 * exist that were not fetched (the panel says so).
 */
export async function collectUnread(
    fetchPage: (before: string | undefined) => Promise<RawMessage[]>,
    ackId: string | null,
    max: number = SUMMARY_MAX_MESSAGES,
    info?: { complete: boolean; }
): Promise<RawMessage[]> {
    const out: RawMessage[] = [];
    let complete = false;
    const seen = new Set<string>();
    let before: string | undefined;
    for (let page = 0; page < Math.ceil(max / SUMMARY_PAGE) + 1 && out.length < max; page++) {
        const rows = (await fetchPage(before)).filter(m => m && typeof m.id === "string" && ID_RE.test(m.id));
        if (rows.length === 0) { complete = true; break; }
        rows.sort((a, b) => compareIds(b.id, a.id));
        let reachedRead = false;
        /** Rows of this page left unread because `max` was hit. */
        let left = false;
        for (let k = 0; k < rows.length; k++) {
            const m = rows[k]!;
            if (ackId !== null && compareIds(m.id, ackId) <= 0) { reachedRead = true; break; }
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            out.push(m);
            if (out.length >= max) {
                left = k < rows.length - 1;
                // The next row is the read point itself: nothing unread was left out.
                if (left && ackId !== null && compareIds(rows[k + 1]!.id, ackId) <= 0) { reachedRead = true; left = false; }
                break;
            }
        }
        const oldest = rows[rows.length - 1]!.id;
        // The read point, or a short page (the start of the channel) while `max` was not hit: nothing older is unread.
        if (reachedRead || (rows.length < SUMMARY_PAGE && !left)) { complete = true; break; }
        if (out.length >= max && !left) {
            // `max` hit at a full page's last row: one more page tells whether anything older is unread
            // (its newest row is the read point or older, or the channel starts). Unreadable: not known, so not complete.
            try {
                const next = (await fetchPage(oldest)).filter(m => m && typeof m.id === "string" && ID_RE.test(m.id));
                // The newest row not fetched before (a page that repeats rows tells nothing).
                const newest = next.filter(m => !seen.has(m.id)).reduce<string | null>((a, m) => a === null || compareIds(m.id, a) > 0 ? m.id : a, null);
                complete = next.length === 0 || (newest !== null && ackId !== null && compareIds(newest, ackId) <= 0);
            } catch { complete = false; }
            break;
        }
        if (out.length >= max || oldest === before) break;
        before = oldest;
    }
    if (info) info.complete = complete;
    return out.sort((a, b) => compareIds(a.id, b.id));
}

/** Message kinds a person wrote (default, reply, slash command, app command); the rest are Discord's own notes. */
const PERSON_TYPES = new Set([0, 19, 20, 23]);

/**
 * Mentions as names: Discord's stores first (`markup`: the server nickname),
 * else the user the message itself carries. Never the number (discordMarkup.ts).
 */
function readable(text: string, m: RawMessage, markup?: MarkupResolvers): string {
    const carried = (id: string): string | undefined => {
        for (const u of Array.isArray(m.mentions) ? m.mentions : []) {
            if (typeof u !== "object" || u === null || u.id !== id) continue;
            const n = u.global_name ?? u.globalName ?? u.username;
            if (typeof n === "string" && n.trim() !== "") return n;
        }
        return undefined;
    };
    const ask = (fn: ((id: string) => string | undefined) | undefined, id: string): string | undefined => {
        try { const n = fn?.(id); return typeof n === "string" && n.trim() !== "" ? n : undefined; } catch { return undefined; }
    };
    return renderDiscordMarkup(text, {
        user: id => ask(markup?.user, id) ?? carried(id),
        channel: id => ask(markup?.channel, id),
        role: id => ask(markup?.role, id)
    });
}

/**
 * What a message says, as text for the summary: its text, else an embed's,
 * else what it carries; cleaned as the relay cleans it (summaryText.ts, one
 * copy), so a text sent here is never one the relay finds empty.
 */
export function messageText(m: RawMessage, markup?: MarkupResolvers): string {
    if (typeof m.type === "number" && !PERSON_TYPES.has(m.type)) return "";
    const parts: string[] = [];
    const said = (t: unknown): string => typeof t === "string" && t.trim() !== "" ? summaryText(readable(t.trim(), m, markup)) : "";
    const content = said(m.content);
    if (content !== "") parts.push(content);
    if (parts.length === 0 && Array.isArray(m.embeds)) {
        for (const e of m.embeds) {
            const t = [said(e?.title), said(e?.description)].filter(x => x !== "").join(": ");
            if (t !== "") { parts.push(t); break; }
        }
    }
    if (Array.isArray(m.attachments) && m.attachments.length > 0) parts.push(`[${m.attachments.length === 1 ? "an attachment" : `${m.attachments.length} attachments`}]`);
    if ((m.sticker_items ?? m.stickerItems ?? []).length > 0) parts.push("[a sticker]");
    return summaryText(parts.join(" "));
}

/** The author's shown name (`nameOf` may know the server nickname). */
export function authorName(m: RawMessage, nameOf?: (m: RawMessage) => string | null | undefined): string {
    let n: string | null | undefined = null;
    try { n = nameOf?.(m); } catch { n = null; }
    const shown = typeof n === "string" ? summaryName(n) : "";
    if (shown !== "") return shown;
    const a = m.author;
    const name = a?.global_name ?? a?.globalName ?? a?.username;
    return (typeof name === "string" ? summaryName(name) : "") || "someone";
}

/**
 * The POST /v1/summary body: oldest first, empty messages left out. It fits
 * the relay's limits BEFORE it is sent (SUMMARY_SEND_CHARS of text,
 * SUMMARY_SEND_BYTES of JSON): the longest texts are shortened from the
 * middle to one common length, so every message reaches the model with its
 * start and its end. SUMMARY_FIT_FLOOR is counted in UTF-16 units, so 400
 * messages at the floor always fit (16,000 units; at most ~150,000 bytes even
 * with 64-unit names and 3-byte characters): the loop that drops the oldest
 * is a guard that never runs for a real request. `count` says how many were
 * sent, `total` how many a person wrote. Null when nothing is left.
 */
export function summaryBody(messages: readonly RawMessage[], lang: string, nameOf?: (m: RawMessage) => string | null | undefined, markup?: MarkupResolvers): { json: string; count: number; total: number; } | null {
    const rows = messages
        .map(m => ({ id: m.id, a: authorName(m, nameOf), t: messageText(m, markup) }))
        .filter(r => r.t !== "")
        .slice(-SUMMARY_MAX_MESSAGES);
    const enc = new TextEncoder();
    const jsonOf = (list: typeof rows, texts: string[]) => JSON.stringify({ lang, messages: list.map((r, i) => ({ ...r, t: texts[i] })) });
    for (let from = 0; from < rows.length; from += Math.max(1, Math.ceil((rows.length - from) / 20))) {
        const list = rows.slice(from);
        const fitted = fitTexts(list.map(r => r.t), texts =>
            withinMaxChars(texts) && enc.encode(jsonOf(list, texts)).length <= SUMMARY_SEND_BYTES);
        if (fitted) return { json: jsonOf(list, fitted), count: list.length, total: rows.length };
    }
    return null;
}

/**
 * The panel's "The latest X of Y new messages" line, or null when the summary
 * read everything: more were new than were fetched (over SUMMARY_MAX_MESSAGES),
 * the fetch did not reach the last read message or the start of the channel
 * (`complete` false: no read point and only Discord's estimate, "45+"), or
 * the model read fewer than a person wrote (the relay's `covered`). A seen
 * summary marks everything up to its newest message done, so every case where
 * older unread messages were left out is said here.
 */
export function summaryCovers(v: { covered: number; total: number; more: boolean; read?: number; persons?: number; complete?: boolean; }): string | null {
    const read = typeof v.read === "number" ? v.read : v.covered;
    if (v.covered >= SUMMARY_MAX_MESSAGES && v.total > v.covered) return SUMMARY_COPY.covers(Math.min(read, v.covered), v.total, v.more);
    if (v.complete === false) return SUMMARY_COPY.covers(Math.min(read, v.covered), Math.max(v.total, v.covered), true);
    if (typeof v.persons === "number" && read < v.persons) return SUMMARY_COPY.covers(read, v.persons, false);
    return null;
}

/** Where a topic's jump goes: Discord's own message link path. */
export function jumpPath(guildId: string | null, channelId: string, messageId: string): string {
    return `/channels/${guildId ?? "@me"}/${channelId}/${messageId}`;
}

/** What the plan says, as far as the summary goes: a subscription or AI for good. */
export function isPaidState(state: unknown): boolean {
    return state === "subscribed" || state === "buyer";
}

/* ---------------------------------------------------------------- done -- */

/** Channels whose "summarised up to" mark is kept: the newest marks, the oldest dropped first. */
export const SUMMARY_DONE_CAP = 500;
/** The daily limit never hides offers longer than this (a wrong stored time cannot hide them for good). */
export const SUMMARY_LIMIT_MAX_MS = 25 * 60 * 60_000;

/**
 * What the reader is done with, per Discord account (persisted): per channel,
 * the newest message a summary they SAW covered (or an offer they let go on
 * the free plan), and the end of the relay's daily limit.
 */
export interface DoneBook {
    /** channel -> message id, the oldest mark first. */
    marks: Map<string, string>;
    /** No new offers before this time (ms since epoch); 0: none. */
    limitUntil: number;
}

export const emptyDoneBook = (): DoneBook => ({ marks: new Map(), limitUntil: 0 });

function trimDoneBook(b: DoneBook): void {
    while (b.marks.size > SUMMARY_DONE_CAP) {
        const oldest = b.marks.keys().next();
        if (oldest.done) break;
        b.marks.delete(oldest.value);
    }
}

/** The book from storage. Anything malformed is left out (never throws): a corrupt entry costs that entry only. */
export function parseDoneBook(raw: unknown): DoneBook {
    const book = emptyDoneBook();
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return book;
    const o = raw as { marks?: unknown; limitUntil?: unknown; };
    if (Array.isArray(o.marks)) {
        for (const e of o.marks) {
            if (!Array.isArray(e) || e.length !== 2) continue;
            const [ch, id] = e as unknown[];
            if (typeof ch !== "string" || !ID_RE.test(ch) || typeof id !== "string" || !ID_RE.test(id)) continue;
            const had = book.marks.get(ch);
            book.marks.delete(ch);
            book.marks.set(ch, had !== undefined && compareIds(had, id) > 0 ? had : id);
        }
    }
    trimDoneBook(book);
    if (typeof o.limitUntil === "number" && Number.isFinite(o.limitUntil) && o.limitUntil > 0) book.limitUntil = o.limitUntil;
    return book;
}

/** The book as stored: plain JSON, the oldest mark first. */
export function serializeDoneBook(b: DoneBook): { v: 1; marks: Array<[string, string]>; limitUntil?: number; } {
    return { v: 1, marks: [...b.marks], ...(b.limitUntil > 0 ? { limitUntil: b.limitUntil } : {}) };
}

/** The next midnight, UTC (the relay's day). */
export function nextUtcMidnight(now: number): number {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/**
 * What Discord has unread AFTER the reader's mark (the newest message a
 * summary covered, or the newest a free tap let go), as one live look.
 * `unread` is what was kept this visit, `live` what Discord has unread NOW
 * (null: nothing; left out: `unread` is Discord's own).
 *  - `unread` starts at or after the mark: `unread` as it is.
 *  - Else it counts from the LATER of the mark and Discord's last read
 *    message: Discord's last read message at or past the mark, Discord's own
 *    unread after it (a message the reader watched arrive is read, never
 *    counted); before the mark, the loaded messages after the mark (all
 *    unread in Discord), never more than Discord counts. Nothing unread in
 *    Discord: nothing.
 * Null when none are. The controller keeps these looks as KEPT says
 * (mergeUnread), so unread messages after a mark that Discord reads later
 * (the reader comes back to the window) stay offered, as in a channel never
 * summarised.
 */
export function afterMark(unread: Unread | null, mark: string | null | undefined, loadedIds: () => readonly string[], live: Unread | null = unread): Unread | null {
    if (unread === null || mark == null || compareAcks(unread.ackId, mark) >= 0) return unread;
    if (live === null) return null;
    if (live.ackId !== null && compareIds(live.ackId, mark) >= 0) {
        return { channelId: unread.channelId, guildId: unread.guildId, ackId: live.ackId, count: live.count, more: live.more, source: "after-summary", ...(live.top ? { top: live.top } : {}), ...(live.exact ? { exact: true } : {}) };
    }
    const ids = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id));
    const newer = ids.filter(id => compareIds(id, mark) > 0);
    // Exactly these when the mark (or one before it) is loaded too; a lower bound otherwise.
    const covers = ids.some(id => compareIds(id, mark) <= 0);
    // Exact when the window also holds Discord's newest message: every message after the mark is in it.
    const exact = covers && typeof live.top === "string" && ids.some(id => compareIds(id, live.top!) >= 0);
    // None after the mark: exactly none (deleted) is a count of 0, so a kept count for them goes; else unknown.
    if (newer.length === 0) return exact ? { channelId: unread.channelId, guildId: unread.guildId, ackId: mark, count: 0, more: false, source: "after-summary", top: live.top, exact: true } : null;
    const count = live.more ? newer.length : Math.min(newer.length, live.count);
    return { channelId: unread.channelId, guildId: unread.guildId, ackId: mark, count, more: !covers, source: "after-summary", ...(live.top ? { top: live.top } : {}), ...(exact ? { exact: true } : {}) };
}

/** The later of two marks. */
const laterMark = (a: string | null | undefined, b: string | null | undefined): string | null =>
    a == null ? b ?? null : b == null ? a : compareIds(a, b) >= 0 ? a : b;

/* ------------------------------------------------------------ controller -- */

export type SummaryEvent = "sum_bar" | "sum_click" | "sum_free_tap";

/** Where the button is drawn: inside Discord's blue bar, or on ✦ in the message box. */
export type SummaryPlace = "bluebar" | "chatbutton";

/**
 * What is on screen for a channel: the button's two places, the panel's host
 * at the top of the chat, and ✦ itself. A channel with nothing on screen
 * that is not the selected one has been left.
 */
export type MountPlace = SummaryPlace | "panel" | "spark";

/**
 * Where the panel is drawn: at the top of the chat (the host patch, under
 * Discord's blue bar), or above the message box when that host is not on
 * screen (the patch did not apply).
 */
export type PanelWhere = "top" | "popout";

/** Why the button is where it is, or not shown (status.json `summary.reason`). */
export type SummaryReason = typeof SUMMARY_REASONS[number];

export interface SummaryDeps {
    readState(): ReadStateLike | null | undefined;
    /** The ids Discord has loaded for the channel (any order), the reader's own messages left out. */
    loadedIds(channelId: string): string[];
    /** The newest message in the channel as Discord knows it, or null. */
    newestId(channelId: string): string | null | undefined;
    guildOf(channelId: string): string | null;
    kindOf(channelId: string): ChannelKind;
    fetchPage(channelId: string, before: string | undefined): Promise<RawMessage[]>;
    nameOf?(m: RawMessage, guildId: string | null): string | null | undefined;
    /** Names for the mentions in `channelId` (Discord's stores). */
    markup?(channelId: string): MarkupResolvers;
    /** The reader's language: the language Subline translates into. */
    lang(): string;
    paid(): boolean;
    /** The owner's off switch for "chat-summary", or Subline's own off state. */
    off(): boolean;
    /** The reader hid ✦ (Vencord's right-click hide): no panel above the message box. */
    sparkHidden?(): boolean;
    /** Whether the blue-bar patch is in Discord (true), certainly not (false), or unknown (null). */
    patchApplied(): boolean | null;
    send(json: string): Promise<RelaySummaryResult>;
    event(name: SummaryEvent): void;
    openPlan(): void;
    log(why: string): void;
    /** Runs `fn` soon, outside React's render (a redraw asked for while drawing). */
    defer(fn: () => void): void;
    diag?(d: SummaryDiag): void;
    /** The Discord account signed in (the done book is kept per account), or null (logged out). */
    account(): string | null | undefined;
    /** The stored done book of `account` (a value, or a promise of one). */
    loadBook(account: string): unknown;
    saveBook(account: string, data: ReturnType<typeof serializeDoneBook>): unknown;
    now(): number;
}

/**
 * The button in one place: an offer (paid), the plan offer (free), the relay
 * at work, or "open the summary again". `text` is what is drawn (on ✦: a
 * number, "…", or nothing for the dot), `title` the tooltip and label.
 */
export type BarView = { kind: "offer" | "free" | "busy" | "reopen"; text: string; title: string; };

/** What the open panel shows: the relay at work, a short error, or the summary. */
export type PanelView =
    | { kind: "loading"; count: number; more: boolean; }
    | { kind: "error"; text: string; retry: boolean; }
    | { kind: "done"; summary: ChatSummary; count: number; covered: number; total: number; more: boolean; guildId: string | null; read?: number; persons?: number; complete?: boolean; };

interface Job {
    unread: Unread;
    /** The reader wants to see the answer (the panel was not closed while it ran). */
    wanted: boolean;
}

interface Result {
    summary: ChatSummary;
    /** Messages sent to the relay (with text). */
    count: number;
    /** Messages read from Discord for it (all of them are done once seen). */
    covered: number;
    /**
     * Messages a person wrote among them, and how many of those the model read
     * (the relay's `covered`; the relay leaves out only the oldest). Fewer
     * read: the panel says "the latest X of Y". Seen, ALL of them are done all
     * the same: an offer of the same messages again would cost another of the
     * day's summaries for the same answer.
     */
    persons: number;
    read: number;
    /** The fetch reached the last read message or the start of the channel (collectUnread); false: the panel says older ones are left out. */
    complete: boolean;
    /** What was new when the reader pressed. */
    total: number;
    more: boolean;
    /** The newest message it covers. */
    mark: string;
    guildId: string | null;
    /** Drawn in an open panel at least once: its messages are done. */
    seen: boolean;
}

interface ChannelState {
    /** What Discord said was unread this visit, kept as KEPT says. */
    kept: Unread | null;
    /** What Discord has unread now (its last look). */
    live: Unread | null;
    /**
     * After a mark: Discord's looks after it (afterMark), kept as KEPT says
     * (mergeUnread), for that mark only. Built from looks whose read point is
     * at or past the mark, so a message the reader watched arrive (read at
     * once) is never in it; one that came unread stays when Discord reads it
     * later. Reset with `kept` when the reader leaves.
     */
    after: { mark: string; kept: Unread | null; } | null;
    job: Job | null;
    /** The visit's summary: open, closed (reopen), or landed while the reader was away. */
    result: Result | null;
    /** The panel is open (it shows the job, the error, or the result). */
    panel: boolean;
    error: { text: string; retry: boolean; unread: Unread | null; } | null;
    /** No offer this visit (the relay is switched off, or the messages are gone). */
    hidden: boolean;
    /** The reader left the channel while a job ran or a wanted result waited. */
    away: boolean;
    /** Open the waiting result when the reader comes back (if its messages are still new). */
    openOnReturn: boolean;
}

export interface SummaryController {
    /** The reader switched to `channelId`: every channel not on screen any more is left. */
    onChannelSelect(channelId: string): void;
    /** Read Discord again for `channelId` (a new message, focus back), when it is selected or on screen. Never throws. */
    refresh(channelId: string): void;
    /** Discord's Mark As Read (a manual ack of everything) in `channelId`: the panel, the kept offer and the summary go. */
    markedRead(channelId: string): void;
    /** The channel is gone (deleted, or no access any more): its state and its mark go. */
    forget(channelId: string): void;
    /** The button for `place` in `channelId`, or null. Called while drawing; never throws. */
    view(channelId: unknown, place: SummaryPlace): BarView | null;
    /** Something of `channelId` is on screen at `place`. Returns the undo. Never throws. */
    mount(channelId: string, place: MountPlace): () => void;
    /** The panel's host at the top of the chat is on screen for `channelId`. Returns the undo. */
    mountPanel(channelId: string): () => void;
    /** What the panel shows at `where`, drawing it: a summary drawn is seen (its messages are done). Never throws. */
    panel(channelId: unknown, where: PanelWhere): PanelView | null;
    /** Whether the panel would draw at `where`, without drawing it. Never throws. */
    panelShown(channelId: unknown, where: PanelWhere): boolean;
    /** ✕. Never throws. */
    close(channelId: string): void;
    press(channelId: string): Promise<void>;
    /** The panel's Try again. */
    retry(channelId: string): Promise<void>;
    subscribe(fn: () => void): () => void;
    reset(): void;
}

const whyOf = (e: unknown) => e instanceof Error ? `${e.name}: ${e.message}` : String(e);
const errorClass = (e: unknown): string => {
    const name = e instanceof Error ? e.name : typeof e;
    return /^[A-Za-z]{1,40}$/.test(name) ? name : "Error";
};
const sameUnread = (a: Unread | null, b: Unread | null) =>
    a === b || (a !== null && b !== null && a.channelId === b.channelId && a.ackId === b.ackId && a.count === b.count && a.more === b.more && a.source === b.source
        && (a.top ?? null) === (b.top ?? null) && (a.exact === true) === (b.exact === true)
        && a.split?.before === b.split?.before && a.split?.splitAck === b.split?.splitAck && a.split?.after === b.split?.after && (a.split?.top ?? null) === (b.split?.top ?? null));
const validId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
const isThenable = (v: unknown): v is PromiseLike<unknown> => v !== null && typeof v === "object" && typeof (v as { then?: unknown; }).then === "function";

type Decision = { kind: BarView["kind"] | null; reason: SummaryReason; unread: Unread | null; };

export function createSummaryController(d: SummaryDeps): SummaryController {
    const states = new Map<string, ChannelState>();
    const mounted: Record<MountPlace, Map<string, number>> = { bluebar: new Map(), chatbutton: new Map(), panel: new Map(), spark: new Map() };
    const subs = new Set<() => void>();
    const barSent = new Set<string>();
    /** Why the last read of Discord failed, per channel (status.json). */
    const failed = new Map<string, { reason: SummaryReason; error?: string; }>();
    /** Bumped by reset(): an answer of an older generation is dropped. */
    let generation = 0;
    /** The channel the reader selected last. */
    let current: string | null = null;
    let book = emptyDoneBook();
    /** The account the book is for (undefined: not asked yet), and whether it is loaded. */
    let bookFor: string | null | undefined;
    let ready = false;
    let lastDiag = "";
    let soon = false;

    const changed = () => { for (const fn of [...subs]) { try { fn(); } catch { /* one listener */ } } };
    /** A redraw asked for while drawing: after the draw, once. */
    const changedSoon = () => {
        if (soon) return;
        soon = true;
        try {
            d.defer(() => { soon = false; changed(); });
        } catch {
            soon = false;
        }
    };

    function stateOf(channelId: string): ChannelState {
        let s = states.get(channelId);
        if (!s) states.set(channelId, s = { kept: null, live: null, after: null, job: null, result: null, panel: false, error: null, hidden: false, away: false, openOnReturn: false });
        return s;
    }
    const idle = (s: ChannelState) => !s.job && !s.result && !s.panel && !s.error && !s.hidden && !s.away;

    /* ------------------------------------------------------- done book -- */

    /** The book of the account signed in now, loading it when the account changed. True when it is there. */
    function bookReady(): boolean {
        let acct: string | null = null;
        try {
            const a = d.account();
            acct = validId(a) ? a : null;
        } catch { acct = null; }
        if (acct !== bookFor) {
            // Another account (not the first look): nothing of the last one stays (its offers, summaries, jobs).
            if (bookFor !== undefined) {
                generation++;
                states.clear();
                failed.clear();
                barSent.clear();
            }
            bookFor = acct;
            ready = false;
            book = emptyDoneBook();
            if (acct !== null) loadBook(acct);
        }
        return ready && bookFor !== null;
    }

    function loadBook(acct: string): void {
        const gen = generation;
        const done = (raw: unknown, failure?: unknown) => {
            if (gen !== generation || bookFor !== acct) return;
            if (failure !== undefined) d.log(`the summary marks could not be read: ${whyOf(failure)}`);
            book = parseDoneBook(raw);
            ready = true;
            if (current !== null) report(current);
            changedSoon();
        };
        let r: unknown;
        try {
            r = d.loadBook(acct);
        } catch (e) {
            done(undefined, e);
            return;
        }
        if (isThenable(r)) r.then(v => done(v), e => done(undefined, e ?? "rejected"));
        else done(r);
    }

    function saveBook(): void {
        const acct = bookFor;
        if (!ready || !validId(acct)) return;
        try {
            const r = d.saveBook(acct, serializeDoneBook(book));
            if (isThenable(r)) r.then(undefined, e => d.log(`the summary marks could not be saved: ${whyOf(e)}`));
        } catch (e) {
            d.log(`the summary marks could not be saved: ${whyOf(e)}`);
        }
    }

    /** Everything up to `id` in `channelId` is done (never moves back). */
    function setMark(channelId: string, id: string | null | undefined): void {
        if (!validId(id) || !bookReady()) return;
        const had = book.marks.get(channelId);
        if (had !== undefined && compareIds(had, id) >= 0) return;
        book.marks.delete(channelId);
        book.marks.set(channelId, id);
        trimDoneBook(book);
        saveBook();
    }

    const limited = (): boolean => {
        const left = book.limitUntil - d.now();
        return left > 0 && left <= SUMMARY_LIMIT_MAX_MS;
    };

    /* ------------------------------------------------------- discord -- */

    /** Read Discord for `channelId` and merge with what was kept. True when it changed. */
    function observe(channelId: string): boolean {
        // An account switch clears the last account's state before Discord is read for the new one.
        bookReady();
        let rs: ReadStateLike | null | undefined;
        try {
            rs = d.readState();
        } catch (e) {
            d.log(`the unread state could not be read: ${whyOf(e)}`);
            failed.set(channelId, { reason: "error", error: errorClass(e) });
            return false;
        }
        if (!rs) {
            failed.set(channelId, { reason: "no-read-state" });
            return false;
        }
        let live: Unread | null;
        try {
            live = liveUnread(rs, channelId, d.guildOf(channelId), () => d.loadedIds(channelId));
        } catch (e) {
            d.log(`the unread state could not be read: ${whyOf(e)}`);
            failed.set(channelId, { reason: "error", error: errorClass(e) });
            return false;
        }
        failed.delete(channelId);
        const s = states.get(channelId);
        const prev = s?.kept ?? null;
        let ackNow: string | null = null;
        try { const v = rs.ackMessageId(channelId); ackNow = validId(v) ? v : null; } catch { ackNow = null; }
        let next = mergeUnread(prev, live, () => d.loadedIds(channelId), ackNow);
        // An open panel keeps what it summarises, whatever Discord marks read.
        if (next === null && s?.panel) next = prev;
        const mark = markOf(channelId);
        const prevAfter = mark !== null && s?.after?.mark === mark ? s.after.kept : null;
        let after: Unread | null = prevAfter;
        try {
            if (mark !== null) after = afterKept(channelId, mark, live, prevAfter);
        } catch (e) {
            // The loaded messages could not be read: the kept state after the mark stays as it was.
            d.log(`the messages after the summary could not be counted: ${whyOf(e)}`);
        }
        if (sameUnread(prev, next) && sameUnread(s?.live ?? null, live) && (s?.after?.mark ?? null) === mark && sameUnread(prevAfter, after)) return false;
        if (next === null && after === null && s && idle(s)) states.delete(channelId);
        else if (next !== null || after !== null || s) {
            const st = stateOf(channelId);
            st.kept = next;
            st.live = live;
            st.after = mark === null ? null : { mark, kept: after };
        }
        return true;
    }

    /** Discord's last read message now (null: nothing read, or unknown). */
    function liveAck(channelId: string): string | null {
        try {
            const v = d.readState()?.ackMessageId(channelId);
            return validId(v) ? v : null;
        } catch {
            return null;
        }
    }

    /**
     * The mark that counts in `channelId`: the stored one, or the newest
     * message of a summary there that the reader has not opened yet (it
     * covers those messages; a new offer is only for newer ones).
     */
    const markOf = (channelId: string): string | null => {
        const r = states.get(channelId)?.result;
        return laterMark(book.marks.get(channelId), r?.mark);
    };

    /** The kept state after `mark`: `prev` (kept for that mark) merged with Discord's look after it. Throws only what afterMark throws. */
    function afterKept(channelId: string, mark: string, live: Unread | null, prev: Unread | null): Unread | null {
        const loaded = () => d.loadedIds(channelId);
        return mergeUnread(prev, afterMark(live, mark, loaded, live), loaded, liveAck(channelId));
    }

    /** What is new for the reader in `channelId`: Discord's (and kept) unread, after their mark. */
    function offerOf(channelId: string): { raw: Unread | null; offer: Unread | null; } {
        const s = states.get(channelId);
        const raw = s?.kept ?? null;
        try {
            const mark = markOf(channelId);
            // No mark, or this visit's unread starts after it: the visit's own (KEPT).
            if (mark === null || (raw !== null && compareAcks(raw.ackId, mark) >= 0)) return { raw, offer: raw };
            // Else what came after the mark, kept as in a channel never summarised (the stored looks plus Discord's now).
            return { raw, offer: afterKept(channelId, mark, s?.live ?? null, s?.after?.mark === mark ? s.after.kept : null) };
        } catch (e) {
            d.log(`the messages after the summary could not be counted: ${whyOf(e)}`);
            failed.set(channelId, { reason: "error", error: errorClass(e) });
            return { raw, offer: null };
        }
    }

    /* -------------------------------------------------------- screen -- */

    const onScreen = (channelId: string) =>
        (mounted.bluebar.get(channelId) ?? 0) + (mounted.chatbutton.get(channelId) ?? 0) + (mounted.panel.get(channelId) ?? 0) + (mounted.spark.get(channelId) ?? 0) > 0;
    const isMounted = (place: MountPlace, channelId: string) => (mounted[place].get(channelId) ?? 0) > 0;
    /** Where the panel of `channelId` is drawn now: at the top while the host is there, else above the message box. */
    const panelWhere = (channelId: string): PanelWhere => isMounted("panel", channelId) ? "top" : "popout";
    const sparkHidden = (): boolean => { try { return d.sparkHidden?.() === true; } catch { return false; } };

    /** What the button is in `channelId` now, and why. The caller guards. */
    function decide(channelId: string): Decision {
        const s = states.get(channelId);
        if (d.off()) return { kind: null, reason: "off-switch", unread: s?.kept ?? null };
        if (s?.job) return { kind: "busy", reason: "shown", unread: s.job.unread };
        if (s?.panel && (s.result || s.error)) return { kind: null, reason: "panel-open", unread: s.kept };
        // Discord could not be read: nothing (and status.json says why).
        const f = failed.get(channelId);
        if (f) return { kind: null, reason: f.reason, unread: s?.kept ?? null };
        if (!bookReady()) return { kind: null, reason: "starting", unread: s?.kept ?? null };
        const { raw, offer } = offerOf(channelId);
        // Counting after the mark failed just now: nothing.
        const g = failed.get(channelId);
        if (g) return { kind: null, reason: g.reason, unread: null };
        if (s?.hidden) return { kind: null, reason: "dismissed", unread: offer };
        const reopen = s?.result ? "reopen" as const : null;
        if (offer !== null && offer.count >= SUMMARY_MIN_UNREAD) {
            if (!d.paid()) return { kind: "free", reason: "shown", unread: offer };
            if (limited()) return { kind: reopen, reason: "limit", unread: offer };
            return { kind: "offer", reason: "shown", unread: offer };
        }
        if (reopen) return { kind: reopen, reason: "reopen", unread: offer };
        if (raw === null) return { kind: null, reason: "no-unread", unread: null };
        return { kind: null, reason: raw.count >= SUMMARY_MIN_UNREAD ? "summarized" : "below-30", unread: offer };
    }

    /** The decision as drawn: no button that opens a panel with no place to draw it. */
    function placed(channelId: string): Decision {
        const dec = decide(channelId);
        // ✦ hidden and no host at the top: the panel could open nowhere.
        if ((dec.kind === "offer" || dec.kind === "reopen") && !isMounted("panel", channelId) && sparkHidden()) return { kind: null, reason: "no-panel-place", unread: dec.unread };
        return dec;
    }

    /** The button's words in `place`. */
    function textOf(kind: BarView["kind"], place: SummaryPlace, u: Unread | null): BarView {
        const n = u?.count ?? 0, more = u?.more ?? false;
        const bar = place === "bluebar";
        switch (kind) {
            case "offer": return { kind, text: bar ? SUMMARY_COPY.barShort : SUMMARY_COPY.chip(n, more), title: SUMMARY_COPY.bar(n, more) };
            case "free": return { kind, text: bar ? SUMMARY_COPY.free : SUMMARY_COPY.chip(n, more), title: SUMMARY_COPY.freeTitle(n, more) };
            case "busy": return { kind, text: bar ? SUMMARY_COPY.busy : SUMMARY_COPY.chipBusy, title: SUMMARY_COPY.busy };
            default: return { kind: "reopen", text: bar ? SUMMARY_COPY.open : "", title: SUMMARY_COPY.reopen };
        }
    }

    /** status.json's summary, written only when it changes. Never throws. */
    function report(channelId: string): void {
        if (!d.diag) return;
        try {
            const dec = placed(channelId);
            let where: SummaryDiag["placed"] = "none";
            let why: SummaryReason = dec.reason;
            if (dec.kind !== null) {
                if (isMounted("bluebar", channelId)) {
                    where = "bluebar";
                } else {
                    where = isMounted("chatbutton", channelId) ? "chatbutton" : "none";
                    if (dec.reason === "shown") {
                        const applied = d.patchApplied();
                        why = applied === false ? "patch-not-applied" : applied === null ? "patch-unknown" : where === "chatbutton" ? "bluebar-absent" : "no-place";
                    }
                }
            }
            const error = failed.get(channelId)?.error;
            const open = panelShown(channelId, panelWhere(channelId));
            const diag: SummaryDiag = {
                kind: d.kindOf(channelId),
                unread: dec.unread?.count ?? 0,
                source: dec.unread?.source ?? "none",
                placed: where,
                reason: why,
                plan: d.paid() ? "paid" : "free",
                panel: open ? panelWhere(channelId) : "closed",
                ...(error ? { error } : {})
            };
            const key = JSON.stringify(diag);
            if (key === lastDiag) return;
            lastDiag = key;
            d.diag(diag);
        } catch (e) {
            d.log(`the summary's status could not be noted: ${whyOf(e)}`);
        }
    }

    /* -------------------------------------------------------- visits -- */

    /** The reader left `channelId` (another is selected, nothing of it is on screen). */
    function leave(channelId: string): void {
        const s = states.get(channelId);
        failed.delete(channelId);
        if (!s) return;
        // A summary the reader asked for and has not seen yet: it opens on return (if still new then).
        const waiting = s.result !== null && !s.result.seen && (s.panel || s.openOnReturn);
        s.kept = null;
        s.after = null;
        s.error = null;
        s.hidden = false;
        s.panel = false;
        if (s.job) {
            // The answer still lands; job.wanted says whether it opens on return.
            s.result = null;
            s.away = true;
            return;
        }
        if (waiting) {
            s.away = true;
            s.openOnReturn = true;
            return;
        }
        // A summary seen, or never wanted, is gone for good.
        states.delete(channelId);
    }

    /** The reader is back in `channelId` after leaving it. */
    function returnTo(channelId: string): void {
        const s = states.get(channelId);
        if (!s) return;
        s.away = false;
        if (s.job) {
            s.panel = s.job.wanted;
            return;
        }
        const r = s.result;
        const open = s.openOnReturn;
        s.openOnReturn = false;
        if (r !== null && !r.seen && open) {
            // Only while its messages are still new: unread in Discord, and not covered by a summary since.
            const mark = book.marks.get(channelId) ?? null;
            if (compareAcks(liveAck(channelId), r.mark) < 0 && (mark === null || compareIds(mark, r.mark) < 0)) {
                s.panel = true;
                return;
            }
        }
        states.delete(channelId);
    }

    function onChannelSelect(channelId: string): void {
        if (!validId(channelId)) return;
        try {
            if (current !== channelId) {
                current = channelId;
                for (const id of [...states.keys()]) if (id !== channelId && !onScreen(id)) leave(id);
                for (const id of [...failed.keys()]) if (id !== channelId && !onScreen(id)) failed.delete(id);
                const s = states.get(channelId);
                if (s?.away) returnTo(channelId);
                // State from a stray draw while the reader was not here (and not on screen elsewhere): a fresh visit.
                else if (s && !onScreen(channelId)) states.delete(channelId);
            }
            observe(channelId);
            report(channelId);
        } catch (e) {
            d.log(`the summary could not follow the channel switch: ${whyOf(e)}`);
        }
        changed();
    }

    function refresh(channelId: string): void {
        if (!validId(channelId) || (channelId !== current && !onScreen(channelId))) return;
        const moved = observe(channelId);
        report(channelId);
        if (moved) changed();
    }

    function markedRead(channelId: string): void {
        if (!states.has(channelId)) return;
        // Everything is read: the kept offer, the summary and a job on its way go.
        // Discord is read again at the next draw (after its store took the ack).
        states.delete(channelId);
        report(channelId);
        changed();
    }

    function forget(channelId: string): void {
        if (!validId(channelId)) return;
        states.delete(channelId);
        failed.delete(channelId);
        barSent.delete(channelId);
        if (book.marks.delete(channelId)) saveBook();
        changed();
    }

    /* ------------------------------------------------------- drawing -- */

    function view(channelId: unknown, place: SummaryPlace): BarView | null {
        try {
            if (!validId(channelId)) return null;
            if (observe(channelId)) changedSoon();
            const dec = placed(channelId);
            // On ✦ only while Discord's blue bar does not carry it.
            const out = dec.kind === null || (place === "chatbutton" && isMounted("bluebar", channelId)) ? null : textOf(dec.kind, place, dec.unread);
            if (out !== null && out.kind === "offer" && !barSent.has(channelId)) {
                barSent.add(channelId);
                d.event("sum_bar");
            }
            report(channelId);
            return out;
        } catch (e) {
            d.log(`the summary button was not shown: ${whyOf(e)}`);
            return null;
        }
    }

    function mount(channelId: string, place: MountPlace): () => void {
        try {
            if (!validId(channelId) || !Object.prototype.hasOwnProperty.call(mounted, place)) return () => { };
            const m = mounted[place];
            m.set(channelId, (m.get(channelId) ?? 0) + 1);
            report(channelId);
            changedSoon();
            let done = false;
            return () => {
                if (done) return;
                done = true;
                try {
                    const n = (m.get(channelId) ?? 1) - 1;
                    if (n > 0) m.set(channelId, n); else m.delete(channelId);
                    if (!onScreen(channelId) && channelId !== current) {
                        // Off screen and not selected: left (after this draw, so a remount in the same draw keeps it).
                        d.defer(() => {
                            const s = states.get(channelId);
                            if (s && !s.away && !onScreen(channelId) && channelId !== current) {
                                leave(channelId);
                                changed();
                            }
                        });
                    }
                    report(channelId);
                    changedSoon();
                } catch (e) {
                    d.log(`the summary could not note a place going: ${whyOf(e)}`);
                }
            };
        } catch (e) {
            d.log(`the summary could not note a place: ${whyOf(e)}`);
            return () => { };
        }
    }

    /** What the panel shows in `channelId`, wherever it is drawn. */
    function panelView(channelId: string): PanelView | null {
        const s = states.get(channelId);
        if (!s || !s.panel || s.away || d.off()) return null;
        if (s.job) return { kind: "loading", count: s.job.unread.count, more: s.job.unread.more };
        if (s.error !== null) return { kind: "error", text: s.error.text, retry: s.error.retry };
        const r = s.result;
        if (r) return { kind: "done", summary: r.summary, count: r.count, covered: r.covered, total: r.total, more: r.more, guildId: r.guildId, read: r.read, persons: r.persons, complete: r.complete };
        return null;
    }

    function panelShown(channelId: unknown, where: PanelWhere): boolean {
        try {
            return validId(channelId) && panelWhere(channelId) === where && panelView(channelId) !== null;
        } catch {
            return false;
        }
    }

    function panel(channelId: unknown, where: PanelWhere): PanelView | null {
        try {
            if (!validId(channelId) || panelWhere(channelId) !== where) return null;
            const v = panelView(channelId);
            const r = states.get(channelId)?.result;
            if (v?.kind === "done" && r && !r.seen) {
                // Drawn: the reader sees it, so its messages are done (never offered again).
                r.seen = true;
                // All of them, also when the model read only the latest (the panel says so): never the same summary twice.
                setMark(channelId, r.mark);
                changedSoon();
            }
            return v;
        } catch (e) {
            d.log(`the summary panel was not shown: ${whyOf(e)}`);
            return null;
        }
    }

    function close(channelId: string): void {
        try {
            const s = states.get(channelId);
            if (!s || (!s.panel && s.error === null)) return;
            s.panel = false;
            s.error = null;
            if (s.job) s.job.wanted = false;
            report(channelId);
        } catch (e) {
            d.log(`the summary panel could not close: ${whyOf(e)}`);
        }
        changed();
    }

    /* ------------------------------------------------------ pressing -- */

    /** The newest message id known in `channelId`: what a free tap lets go. */
    function newestOf(channelId: string, u: Unread | null): string | null {
        let best: string | null = u?.ackId ?? null;
        const take = (id: unknown) => { if (validId(id) && (best === null || compareIds(id, best) > 0)) best = id; };
        try { take(d.newestId(channelId)); } catch { /* the others */ }
        try { for (const id of d.loadedIds(channelId)) take(id); } catch { /* the others */ }
        return best;
    }

    async function press(channelId: string): Promise<void> {
        try {
            if (!validId(channelId)) return;
            const s = states.get(channelId);
            const dec = placed(channelId);
            if (dec.kind === "busy" && s?.job) {
                // The panel of a job on its way opens and closes.
                s.panel = !s.panel;
                s.job.wanted = s.panel;
                report(channelId);
                changed();
            } else if (dec.kind === "free") {
                d.event("sum_free_tap");
                // One tap lets these messages go: no offer again until 30 newer ones.
                setMark(channelId, newestOf(channelId, dec.unread));
                report(channelId);
                changed();
                d.openPlan();
            } else if (dec.kind === "offer" && dec.unread) {
                await start(channelId, dec.unread);
            } else if (dec.kind === "reopen" && s?.result) {
                s.panel = true;
                s.error = null;
                report(channelId);
                changed();
            }
        } catch (e) {
            d.log(`the summary press failed: ${whyOf(e)}`);
        }
    }

    async function retry(channelId: string): Promise<void> {
        try {
            const s = states.get(channelId);
            if (!s || s.job || !s.error?.retry || d.off() || !bookReady()) return;
            if (!d.paid()) { close(channelId); d.openPlan(); return; }
            const { offer } = offerOf(channelId);
            const unread = offer !== null && offer.count >= SUMMARY_MIN_UNREAD ? offer : afterMark(s.error.unread, markOf(channelId), () => d.loadedIds(channelId), s.live);
            if (unread === null) { close(channelId); return; }
            await start(channelId, unread);
        } catch (e) {
            d.log(`the summary retry failed: ${whyOf(e)}`);
        }
    }

    async function start(channelId: string, unread: Unread): Promise<void> {
        const s = stateOf(channelId);
        const job: Job = { unread, wanted: true };
        const gen = generation;
        s.job = job;
        s.panel = true;
        s.error = null;
        d.event("sum_click");
        report(channelId);
        changed();
        /** This job is still the channel's (no reset, no Mark As Read, no channel gone). */
        const alive = () => gen === generation && states.get(channelId) === s && s.job === job;
        const finish = (fn: () => void) => {
            if (!alive()) return;
            s.job = null;
            fn();
            if (s.away && !s.result) states.delete(channelId);
            report(channelId);
            changed();
        };
        /** A failure: shown in the panel only while the reader wants it and is here (never a popup). Nothing is done. */
        const fail = (text: string, retryable: boolean, hide = false) => finish(() => {
            const show = job.wanted && !s.away;
            s.error = show ? { text, retry: retryable, unread } : null;
            s.panel = show;
            if (hide) s.hidden = true;
        });
        let messages: RawMessage[];
        const fetched = { complete: false };
        try {
            const max = unread.ackId === null ? Math.min(SUMMARY_MAX_MESSAGES, Math.max(unread.count, SUMMARY_MIN_UNREAD)) : SUMMARY_MAX_MESSAGES;
            messages = await collectUnread(before => d.fetchPage(channelId, before), unread.ackId, max, fetched);
        } catch (e) {
            d.log(`the channel's messages could not be read for the summary: ${whyOf(e)}`);
            fail(SUMMARY_COPY.failed, true);
            return;
        }
        if (!alive()) return;
        const newest = messages.at(-1)?.id ?? null;
        // Nothing there any more (deleted): no offer this visit.
        if (newest === null) { fail(SUMMARY_COPY.nothing, false, true); return; }
        let body: ReturnType<typeof summaryBody>;
        try {
            let markup: MarkupResolvers | undefined;
            try { markup = d.markup?.(channelId); } catch (e) { d.log(`the mention names could not be read: ${whyOf(e)}`); }
            body = summaryBody(messages, d.lang(), d.nameOf ? m => d.nameOf!(m, unread.guildId) : undefined, markup);
        } catch (e) {
            d.log(`the summary request could not be built: ${whyOf(e)}`);
            fail(SUMMARY_COPY.failed, true);
            return;
        }
        if (body === null) {
            // Nothing in them a person wrote: these messages are done.
            setMark(channelId, newest);
            fail(SUMMARY_COPY.nothing, false);
            return;
        }
        let res: RelaySummaryResult;
        try {
            res = await d.send(body.json);
        } catch (e) {
            d.log(`the summary failed: ${whyOf(e)}`);
            fail(SUMMARY_COPY.failed, true);
            return;
        }
        if (!alive()) return;
        if (res.ok) {
            if (res.left === 0) {
                // The day's last summary: no offer anywhere until the next UTC day.
                const now = d.now();
                book.limitUntil = now + Math.min(nextUtcMidnight(now) - now, SUMMARY_LIMIT_MAX_MS);
                saveBook();
            }
            // What the model read: the relay says (the newest of those sent); an older relay: all sent.
            const read = Math.min(body.count, res.covered ?? body.count);
            if (read < body.total) d.log(`the summary covers the latest ${read} of ${body.total} messages; the earlier ones are left out`);
            const result: Result = {
                summary: res.summary, count: body.count, covered: messages.length, total: Math.max(unread.count, messages.length),
                persons: body.total, read, complete: fetched.complete,
                more: unread.more, mark: newest, guildId: unread.guildId ?? d.guildOf(channelId), seen: false
            };
            finish(() => {
                if (s.away) {
                    if (job.wanted) { s.result = result; s.openOnReturn = true; }
                    return;
                }
                s.result = result;
                s.error = null;
                s.panel = job.wanted;
            });
            return;
        }
        d.log(`the summary was refused: ${res.error}${res.status ? ` (HTTP ${res.status})` : ""}`);
        if (res.error === "off") {
            finish(() => { s.hidden = true; s.panel = false; s.error = null; });
            return;
        }
        if (res.error === "ai_required" || res.error === "not_linked") {
            // As a free tap: these messages are let go, and the plan panel opens (only where the reader is).
            setMark(channelId, newest);
            const here = !s.away;
            finish(() => { s.panel = false; s.error = null; });
            if (here) d.openPlan();
            return;
        }
        if (res.error === "summary_limit") {
            const now = d.now();
            const wait = typeof res.retryAfterMs === "number" && res.retryAfterMs > 0 ? res.retryAfterMs : nextUtcMidnight(now) - now;
            book.limitUntil = now + Math.min(wait, SUMMARY_LIMIT_MAX_MS);
            saveBook();
            // Said once, in the panel, while the reader is here (even after ✕ while it ran).
            finish(() => {
                const here = !s.away;
                s.error = here ? { text: SUMMARY_COPY.limit, retry: false, unread } : null;
                s.panel = here;
            });
            return;
        }
        fail(SUMMARY_COPY.failed, true);
    }

    return {
        onChannelSelect,
        refresh,
        markedRead,
        forget,
        view,
        mount,
        mountPanel: channelId => mount(channelId, "panel"),
        panel,
        panelShown,
        close,
        press,
        retry,
        subscribe(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
        reset() {
            generation++;
            states.clear();
            failed.clear();
            barSent.clear();
            for (const m of Object.values(mounted)) m.clear();
            current = null;
            book = emptyDoneBook();
            bookFor = undefined;
            ready = false;
            lastDiag = "";
            changed();
        }
    };
}
