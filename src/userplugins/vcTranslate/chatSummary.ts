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
 * THE OFFER COVERS THE MISSED MESSAGES (owner, 2026-12-21; replaces "the
 * offer follows Discord's bar" of 2026-12-19). The field defect: a chat had 60
 * unread; opening it, Discord acked it at once (the chat lands at the bottom,
 * window focused: shouldAutomaticallyAck), its count went to 0 and the offer
 * vanished before a word was read. So Discord's AUTOMATIC ack never reads
 * anything for the offer. The missed messages are the ones after the
 * reader's read point as it was BEFORE Discord acked the chat on open:
 *  1. Opening a chat: the read point and the count are taken in Subline's
 *     CHANNEL_SELECT listener. Proven pre-ack (Discord web bundle
 *     2026-12-21): the Flux dispatcher runs every store's handler, then the
 *     subscribers, in one dispatch; a dispatch asked for meanwhile waits in
 *     the queue, and change listeners (syncWith, React) run only after the
 *     queue is empty. ReadStateStore's own CHANNEL_SELECT handler acks only
 *     a re-select of the same chat, a forum or media channel (no messages)
 *     and an app channel (GUILD_APP). Every automatic ack of a newly opened
 *     chat comes in a LATER dispatch (UPDATE_CHANNEL_DIMENSIONS, TRY_ACK,
 *     ENABLE_AUTOMATIC_ACK, WINDOW_FOCUS, MESSAGE_CREATE, the sidebar's
 *     syncWith), after the listener read the count. A thread opened in the
 *     side panel: SIDEBAR_VIEW_CHANNEL is heard the same way (its ack runs at
 *     the change emit, after the subscribers).
 *     Worst case, an ack before any listener (an app, forum or media
 *     channel; a voice join, which acks in its own VOICE_CHANNEL_SELECT
 *     handler): a Flux interceptor (index.tsx summaryInterceptor), which
 *     Discord's dispatcher runs before every store handler, looks once
 *     (beforeDiscord), so the ack is seen as a move and the count before it
 *     is kept, also for a chat never heard of before. Without interceptors,
 *     every channel's last read point and count are kept while it is not
 *     open (Track, from every message and ack event). The chat being left
 *     gets one more look first (an ack at the last change emit is kept).
 *     A move found at the open of any other chat (text, voice, DM, thread:
 *     its CHANNEL_SELECT handler never acks) was not Discord's automatic ack
 *     here: it was read elsewhere and not heard (a full reconnect after
 *     sleep, CONNECTION_OPEN): it starts again from Discord's. The same for
 *     a move seen by a plain look (a message) in a chat not open here.
 *  2. Discord's automatic ack (open, focus, scroll, voice join): the count it
 *     ended is KEPT (Missed.kept); the offer stays. The offer counts the kept
 *     messages plus Discord's unread after its read point now.
 *  3. Read by hand, all three during the visit, in any order: the first
 *     missed message (or the read point's message right above it) stayed
 *     on screen (summaryUi's sight); Discord's read point reached the newest
 *     (its count went to 0); and the chat was away from its newest once
 *     (UPDATE_CHANNEL_DIMENSIONS not at the bottom, Discord's isAtBottom:
 *     the reader scrolled up, or the bar button or Discord's open jumped to
 *     the first unread). Then the offer goes. This keeps the old "34+ stays
 *     after reading" defect fixed. A chat that opens at the bottom with every
 *     missed message in view is not read until the reader scrolls; an older
 *     message on screen (a pin, a jump to a reply) never counts: the offer
 *     stays then (late, never gone unread).
 *  4. Summarize: the summary covers the reader's read point to the newest;
 *     seen, those messages are done (the DoneBook mark) and the kept count
 *     starts again from Discord's read point.
 *  5. Leaving after 3 or 4 and coming back with nothing new: no offer.
 *     Summarised messages are never offered again (marks, MarkBase).
 *  6. Leaving without reading: the kept count stays; messages that come
 *     meanwhile are Discord's unread after its read point, added to it.
 *  7. A restart: the kept counts are persisted with the DoneBook (bounded,
 *     SUMMARY_DONE_CAP), at once when the count changes, and within
 *     SUMMARY_MISSED_SAVE_MS when only Discord's read point moved (a trailing
 *     save: Discord may quit with the chat open). Back, Discord's read point is still the one kept:
 *     the count goes on. It moved (another device read the chat): it starts
 *     again from Discord's.
 * Other moves: Mark As Read and "mark server read" (BULK_ACK) are explicit:
 * the offer goes. Another device's ack (MESSAGE_ACK while the chat is not
 * open here, or any move seen in a chat not open here, see 1) is a read: it
 * starts again from Discord's. Mark unread or an
 * Undo (the read point moved BACK): Discord's count covers everything
 * again, it starts again from Discord's. The reader's own message: Discord
 * acks to it, an automatic ack like the others (they may write without
 * reading the backlog). Deleted messages lower Discord's count, and a kept
 * count by each one between the reader's read point and Discord's (lower,
 * never higher). An estimate is shown with "+".
 * The invariant: an offer may undercount, never counts a summarised message
 * (the mark logic below runs on the kept count as it ran on Discord's).
 *  - SUMMARY_MIN_UNREAD or more missed messages; fewer: nothing.
 *  - Discord's blue bar on screen: "✦ Summarize" inside it.
 *  - No bar on screen (Discord acked the chat, the patch did not apply, an
 *    activity panel hides the bar): a small number badge ON ✦ ("45+"),
 *    absolutely placed, no width added. Its click never reaches ✦. ✦ hidden
 *    by the reader: no badge. Its tooltip: "✦ Summarize N missed messages".
 *  - Every decision (snapshot, ack kept, reset and why, offer shown or
 *    hidden and why, first message seen, tap, result) goes to
 *    SummaryDeps.decision as a SummaryDecision: counts and closed words
 *    only, never text, names or ids.
 *  - After a mark (a summary seen, a free tap), new messages are Discord's
 *    count less the EXACT number of messages from its read point to the mark
 *    (MarkBase, countAfterMark): Discord opens a long unread chat at its
 *    oldest unread message, so the newest are often not loaded. The next
 *    summary covers only those. An offer may come late or not at all; it
 *    never counts a message already summarised (an estimate, "34+", or a 0
 *    from a reconnect is never a base).
 *  - A message the reader watches arrive is read: Discord acks it inside its
 *    own MESSAGE_CREATE, before any listener runs, so it is never counted
 *    (Discord's count before that ack did not have it either: nothing kept).
 *    One that came while the chat was not on screen (scrolled up, window in
 *    the background, idle) is unread in Discord and counts.
 *  - Free readers: the same offer; a tap opens the plan page and lets those
 *    messages go (no offer again until SUMMARY_MIN_UNREAD newer ones).
 *  - The relay's daily limit (summary_limit): said once in the panel, then no
 *    offer anywhere until the next UTC day. The answer that uses the last one
 *    (left: 0) starts that already, so no press is wasted on "More tomorrow".
 *
 * THE PANEL. Pressing opens it at once with the loading line (the button says
 * busy). It drops down INSIDE the chat under Discord's blue bar (a host
 * patched into the messages wrapper), or above the message box when that
 * host is missing. While it is open with a summary, no offer shows. It stays
 * open when Discord marks the chat read, until ✕. After ✕ a SEEN summary
 * reopens only from "✦ Summary" inside Discord's blue bar, never a dot on ✦;
 * once Discord's count reaches 0 with the panel closed it is over (a later
 * bar never carries it). A summary paid for and NOT seen yet (✕ while it
 * loaded) stays reachable: "✦ Summary" in the bar, else one dot on ✦, and
 * a new offer waits until it is seen. It is kept when the reader leaves and
 * shows again on return while its messages are still missed (the reader's
 * read point, not Discord's automatic one, is before it; never paid for
 * twice); it ends when opened, on Mark As Read, an account switch, or a
 * return after its messages were read. A seen summary: leaving or Mark As
 * Read, gone for good. Jump keeps it open (Discord centres the message; the
 * panel stays in the top half). An error shows in it with Try again;
 * nothing is done.
 * Over SUMMARY_MAX_MESSAGES (or a relay that read only the latest): the newest
 * are summarised, the panel says so, and all of them are done: no press ever
 * pays for the same summary twice. Messages that come while it loads are not in it.
 * The reader leaves while it loads: the answer is kept, and on return (only
 * while its messages are still new) it opens if the panel was open, else
 * shows as "✦ Summary" / the dot.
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
    bar: (n: number, more: boolean) => `✦ Summarize ${n}${more ? "+" : ""} missed messages`,
    /** The badge's tooltip for a reader without the AI plan. */
    freeTitle: (n: number, more: boolean) => `✦ Summarize ${n}${more ? "+" : ""} missed messages: on the AI plan`,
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
    /** The tooltip of "✦ Summary" in the bar (the only place it reopens from). */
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
    isEstimated?(channelId: string): boolean;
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
}

const idOrNull = (v: unknown): string | null => typeof v === "string" && ID_RE.test(v) ? v : null;
/** The most unread one channel is counted with (status.json's own limit): a larger number from Discord is not a real count. */
export const SUMMARY_COUNT_MAX = 1_000_000;
/**
 * Discord's count as a count. Not a number (undefined, NaN, a string: Discord
 * changed what getUnreadCount returns) throws, so the controller logs it and
 * status.json says "error", never a silent "no-unread".
 */
const countOf = (v: unknown): number => {
    if (typeof v !== "number" || Number.isNaN(v)) throw new TypeError(`getUnreadCount returned ${v === null ? "null" : typeof v === "number" ? "NaN" : typeof v}`);
    return v > 0 ? Math.min(Math.floor(v), SUMMARY_COUNT_MAX) : 0;
};

/**
 * What Discord says is unread in `channelId` NOW, or null when nothing is:
 * Discord's own count, the one its blue bar shows. A count of 0 is no bar, so
 * nothing (also while Discord's read point says unread: Discord draws no bar
 * then either). Throws when Discord's store does (the caller logs it).
 */
export function liveUnread(rs: ReadStateLike, channelId: string, guildId: string | null): Unread | null {
    const count = countOf(rs.getUnreadCount(channelId));
    if (count === 0) return null;
    const ackId = idOrNull(rs.ackMessageId(channelId));
    let top: string | null = null;
    try { top = idOrNull(rs.lastMessageId?.(channelId)); } catch { top = null; }
    const more = rs.isEstimated?.(channelId) === true;
    return { channelId, guildId, ackId, count, more, source: more ? "discord-estimated" : "discord", top, ...(more ? {} : { exact: true }) };
}

/* -------------------------------------------------------------- missed -- */

/** Discord's read state of one channel as one look, also when nothing is unread. */
export interface ReadLook {
    /** Discord's read point (ackMessageId), null when nothing was read or unknown. */
    ack: string | null;
    /** Discord's unread count after it (getUnreadCount), 0 when none. */
    count: number;
    /** The count is Discord's estimate. */
    more: boolean;
    /** Discord's newest message in the channel (lastMessageId), when known. */
    top: string | null;
}

/** One look at Discord's read state. Throws when Discord's store does, or its count is not a number (the caller logs it). */
export function readLook(rs: ReadStateLike, channelId: string): ReadLook {
    const count = countOf(rs.getUnreadCount(channelId));
    const ack = idOrNull(rs.ackMessageId(channelId));
    let top: string | null = null;
    try { top = idOrNull(rs.lastMessageId?.(channelId)); } catch { top = null; }
    let more = false;
    try { more = count > 0 && rs.isEstimated?.(channelId) === true; } catch { more = false; }
    return { ack, count, more, top };
}

/** Discord's look as the unread it shows (its bar), or null when it counts nothing: liveUnread's answer from a look. */
export function unreadOfLook(look: ReadLook, channelId: string, guildId: string | null): Unread | null {
    if (look.count === 0) return null;
    return { channelId, guildId, ackId: look.ack, count: look.count, more: look.more, source: look.more ? "discord-estimated" : "discord", top: look.top, ...(look.more ? {} : { exact: true }) };
}

/**
 * The missed messages of one channel (owner, 2026-12-21). `ack` is the
 * reader's read point: Discord's read point before Discord's automatic ack
 * of the chat. `kept` messages after it were counted unread by Discord before
 * an automatic ack moved Discord's read point on to `from`; `last` is
 * Discord's count after `from` at the last look. The missed count is
 * kept + last. Each message is in it at most once: `kept` grows only by what
 * Discord counted just before its read point passed it (advanceMissed), and
 * `last` is only what Discord counts after `from`.
 */
export interface Missed {
    ack: string | null;
    kept: number;
    from: string | null;
    last: number;
    /** `kept` holds an estimate. */
    keptMore: boolean;
    /** `last` is an estimate. */
    lastMore: boolean;
}

/**
 * How a look came: "auto" (a message, a scroll, focus, a draw, the open: a
 * move of Discord's read point forward is its automatic ack, whose count is
 * kept); "elsewhere" (another device acked a chat not open here, or an ack
 * Subline did not watch: a move forward is a read); "restored" (the first look
 * after a restart at a count read back from storage: a move is a read).
 */
export type LookKind = "auto" | "elsewhere" | "restored";

/** What a look did to the missed count (SummaryDecision `ack` / `reset`). */
export type MissedStep = "new" | "same" | "kept" | "moved-back" | "read-elsewhere" | "restored-moved";

/** Missed messages that start at Discord's look: nothing kept. */
export const missedFrom = (look: ReadLook): Missed => ({ ack: look.ack, kept: 0, from: look.ack, last: look.count, keptMore: false, lastMore: look.more });

/**
 * The missed count after one more look at Discord. Pure.
 *  - Discord's read point unchanged: its count now is `last` (new messages
 *    add, deleted ones take away).
 *  - Moved BACK (mark unread, an Undo, a server that never got the last ack):
 *    Discord counts everything after the earlier point, the kept ones too:
 *    start again from Discord's.
 *  - Moved FORWARD by an automatic ack ("auto"): what Discord counted after
 *    `from` and no longer counts is kept (never more than it counted: a few
 *    may be missed, none counted twice); `from` and `last` follow Discord.
 *  - Moved forward "elsewhere" or at the first look after a restart: a read;
 *    start again from Discord's.
 */
export function advanceMissed(m: Missed | undefined, look: ReadLook, kind: LookKind): { next: Missed; step: MissedStep; } {
    if (m === undefined) return { next: missedFrom(look), step: "new" };
    const c = compareAcks(look.ack, m.from);
    if (c === 0) return { next: { ...m, last: look.count, lastMore: look.more }, step: "same" };
    if (c < 0) return { next: missedFrom(look), step: "moved-back" };
    if (kind !== "auto") return { next: missedFrom(look), step: kind === "restored" ? "restored-moved" : "read-elsewhere" };
    const gone = Math.max(0, m.last - look.count);
    const kept = Math.min(m.kept + gone, SUMMARY_COUNT_MAX);
    return {
        // Nothing kept: the reader's read point is Discord's (also after a first look before Discord's read states were there).
        next: { ack: kept === 0 ? look.ack : m.ack, kept, from: look.ack, last: look.count, keptMore: m.keptMore || (gone > 0 && m.lastMore), lastMore: look.more },
        step: "kept"
    };
}

/** The missed messages as the unread the offer counts, or null when none. `top`: Discord's newest message. */
export function missedUnread(m: Missed, top: string | null, channelId: string, guildId: string | null): Unread | null {
    const count = Math.min(m.kept + m.last, SUMMARY_COUNT_MAX);
    if (count === 0) return null;
    const more = m.keptMore || m.lastMore;
    const source: CountSource = m.kept > 0 ? "kept" : more ? "discord-estimated" : "discord";
    return { channelId, guildId, ackId: m.ack, count, more, source, top, ...(m.kept === 0 && !more ? { exact: true } : {}) };
}

/**
 * Whether `messageId` on screen means the reader reached the FIRST missed
 * message (rule 3): it is the read point's message `ack` itself, or the
 * oldest message after `ack`, proven by the loaded window (no loaded message
 * between them, and the window holds `ack` or older, or starts the channel:
 * `atStart`). An older message (a jump to a reply, a pin) is not: the reader
 * went past the missed ones without reading them. Not provable: false (the
 * offer stays; late, never wrong).
 */
export function reachesFirstMissed(ack: string | null, messageId: string, loaded: readonly string[], atStart: boolean): boolean {
    if (!ID_RE.test(messageId)) return false;
    if (ack !== null && compareIds(messageId, ack) <= 0) return messageId === ack;
    const ids = loaded.filter(x => typeof x === "string" && ID_RE.test(x));
    if (ids.some(x => compareIds(x, messageId) < 0 && (ack === null || compareIds(x, ack) > 0))) return false;
    return (ack !== null && ids.some(x => compareIds(x, ack) <= 0)) || atStart;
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
    /** channel -> Discord's count and read point when its mark was set (MarkBase), when known. */
    bases: Map<string, MarkBase>;
    /**
     * channel -> its missed messages that a restart must not lose (rule 7):
     * only those with a kept count (nothing kept: Discord's own state is all
     * there is). The newest SUMMARY_DONE_CAP, the oldest first. `last` is not
     * stored: the first look after the restart reads it from Discord.
     */
    missed: Map<string, Missed>;
}

/**
 * The messages from Discord's read point `ack` to the mark, `count` of them,
 * NEVER fewer than there are (a base too low would offer summarised messages
 * again): the messages the summary's fetch saw when it reached the read point,
 * else Discord's own exact count then (it holds every message up to the mark,
 * and maybe a few newer ones: late, never wrong). An estimate or a 0 is never
 * a base (no base: the loaded window counts). While Discord's read point is
 * still `ack`, the messages after the mark are Discord's count now less
 * `count` (countAfterMark), whatever the loaded window holds: Discord opens a
 * long unread chat at its oldest unread message, so the newest ones are often
 * not loaded at all.
 */
export interface MarkBase { mark: string; ack: string | null; count: number; }

export const emptyDoneBook = (): DoneBook => ({ marks: new Map(), limitUntil: 0, bases: new Map(), missed: new Map() });

function trimDoneBook(b: DoneBook): void {
    while (b.marks.size > SUMMARY_DONE_CAP) {
        const oldest = b.marks.keys().next();
        if (oldest.done) break;
        b.marks.delete(oldest.value);
        b.bases.delete(oldest.value);
    }
    while (b.missed.size > SUMMARY_DONE_CAP) {
        const oldest = b.missed.keys().next();
        if (oldest.done) break;
        b.missed.delete(oldest.value);
    }
}

/** The book from storage. Anything malformed is left out (never throws): a corrupt entry costs that entry only. */
export function parseDoneBook(raw: unknown): DoneBook {
    const book = emptyDoneBook();
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return book;
    const o = raw as { marks?: unknown; limitUntil?: unknown; bases?: unknown; missed?: unknown; };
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
    if (Array.isArray(o.bases)) {
        for (const e of o.bases) {
            // Four fields; a five-field base (a test build's, maybe Discord's estimate) is not trusted.
            if (!Array.isArray(e) || e.length !== 4) continue;
            const [ch, mark, ack, count] = e as unknown[];
            // Only for the mark the book has: a base of an older mark says nothing.
            if (typeof ch !== "string" || typeof mark !== "string" || book.marks.get(ch) !== mark) continue;
            if (!(ack === null || (typeof ack === "string" && ID_RE.test(ack))) || !Number.isSafeInteger(count) || (count as number) <= 0) continue;
            book.bases.set(ch, { mark, ack: ack as string | null, count: Math.min(count as number, SUMMARY_COUNT_MAX) });
        }
    }
    if (Array.isArray(o.missed)) {
        const idOrNullOk = (v: unknown) => v === null || (typeof v === "string" && ID_RE.test(v));
        for (const e of o.missed) {
            if (!Array.isArray(e) || e.length !== 5) continue;
            const [ch, ack, kept, from, more] = e as unknown[];
            if (typeof ch !== "string" || !ID_RE.test(ch) || !idOrNullOk(ack) || !idOrNullOk(from)) continue;
            if (!Number.isSafeInteger(kept) || (kept as number) <= 0 || (more !== 0 && more !== 1)) continue;
            // The read point never after Discord's read point it was kept at.
            if (compareAcks(ack as string | null, from as string | null) > 0) continue;
            book.missed.delete(ch);
            book.missed.set(ch, { ack: ack as string | null, kept: Math.min(kept as number, SUMMARY_COUNT_MAX), from: from as string | null, last: 0, keptMore: more === 1, lastMore: false });
        }
    }
    trimDoneBook(book);
    if (typeof o.limitUntil === "number" && Number.isFinite(o.limitUntil) && o.limitUntil > 0) book.limitUntil = o.limitUntil;
    return book;
}

/** The book as stored: plain JSON, the oldest mark first. */
export function serializeDoneBook(b: DoneBook): {
    v: 1; marks: Array<[string, string]>; limitUntil?: number; bases?: Array<[string, string, string | null, number]>;
    missed?: Array<[string, string | null, number, string | null, 0 | 1]>;
} {
    const bases = [...b.bases].filter(([ch, x]) => b.marks.get(ch) === x.mark).map(([ch, x]): [string, string, string | null, number] => [ch, x.mark, x.ack, x.count]);
    const missed = [...b.missed].filter(([, m]) => m.kept > 0).map(([ch, m]): [string, string | null, number, string | null, 0 | 1] => [ch, m.ack, m.kept, m.from, m.keptMore ? 1 : 0]);
    return { v: 1, marks: [...b.marks], ...(b.limitUntil > 0 ? { limitUntil: b.limitUntil } : {}), ...(bases.length > 0 ? { bases } : {}), ...(missed.length > 0 ? { missed } : {}) };
}

/** The next midnight, UTC (the relay's day). */
export function nextUtcMidnight(now: number): number {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/**
 * What Discord has unread AFTER the reader's mark (the newest message a
 * summary covered, or the newest a free tap let go), as one live look.
 * `unread` is what the count is for (Discord's look, or the one a failed
 * press was for), `live` what Discord has unread NOW (null: nothing; left
 * out: `unread` is Discord's own).
 *  - `unread` starts at or after the mark: `unread` as it is.
 *  - Else it counts from the LATER of the mark and Discord's last read
 *    message: Discord's last read message at or past the mark, Discord's own
 *    unread after it (a message the reader watched arrive is read, never
 *    counted); before the mark, the loaded messages after the mark (all
 *    unread in Discord), never more than Discord counts. Nothing unread in
 *    Discord (its bar is gone): nothing.
 * Null when none are.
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
    if (newer.length === 0) return null;
    const count = live.more ? newer.length : Math.min(newer.length, live.count);
    return { channelId: unread.channelId, guildId: unread.guildId, ackId: mark, count, more: !covers, source: "after-summary", ...(live.top ? { top: live.top } : {}), ...(exact ? { exact: true } : {}) };
}

/** Messages in (from, to] in the loaded window, only when it holds both ends (from or older, to or newer); else null. Never throws. */
function loadedBetween(from: string | null, to: string, loadedIds: () => readonly string[]): number | null {
    try {
        const ids = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id));
        if (!ids.some(id => compareIds(id, to) >= 0)) return null;
        if (from !== null && !ids.some(id => compareIds(id, from) <= 0)) return null;
        return ids.filter(id => (from === null || compareIds(id, from) > 0) && compareIds(id, to) <= 0).length;
    } catch {
        return null;
    }
}

/**
 * The messages after a mark, from DISCORD'S OWN COUNT (owner, 2026-12-19:
 * the loaded window sits at the oldest unread message, so counting loaded
 * messages missed new ones and the offer never came).
 *  - Discord's read point at or past the mark: Discord's count as it is.
 *  - Discord's read point still where it was at the mark (`base.ack`):
 *    Discord's count less `base.count` (never below 0: deleted ones).
 *  - Discord's count an estimate: it may be high as well as low, so never
 *    more than the loaded messages after the mark (all unread in Discord,
 *    so certainly new), shown with "+"; nothing held from it. Usually that
 *    is nothing until Discord's count is exact: late, never wrong.
 *  - It moved, still before the mark (mark unread, another device): Discord's
 *    count less the messages up to the mark, when the loaded window holds
 *    that range; else `held` (the last value worked out), never more than
 *    Discord's count; else undefined (not known: the caller falls back to the
 *    loaded messages after the mark, a lower bound).
 * `known` is the value worked out (to hold), null when it was not.
 */
export function countAfterMark(live: Unread | null, base: MarkBase, loadedIds: () => readonly string[], held: number | null): { unread: Unread | null | undefined; known: number | null; } {
    if (live === null) return { unread: null, known: null };
    if (compareAcks(live.ackId, base.mark) >= 0) return { unread: live, known: null };
    let n: number | null = null;
    let known: number | null = null;
    if (compareAcks(live.ackId, base.ack) === 0) n = known = Math.max(0, live.count - base.count);
    else {
        const upToMark = loadedBetween(live.ackId, base.mark, loadedIds);
        if (upToMark !== null) n = known = Math.max(0, live.count - upToMark);
        else if (held !== null) n = Math.min(held, live.count);
    }
    if (n === null) return { unread: undefined, known: null };
    if (live.more) {
        // An estimate proves nothing: only the loaded messages after the mark are certainly new.
        let proven = 0;
        try { proven = loadedIds().filter(id => typeof id === "string" && ID_RE.test(id) && compareIds(id, base.mark) > 0).length; } catch { proven = 0; }
        n = Math.min(n, proven);
        known = null;
    }
    const count = Math.min(n, live.count);
    const more = live.more;
    const unread: Unread | null = count === 0 ? null : { channelId: live.channelId, guildId: live.guildId, ackId: base.mark, count, more, source: "after-summary", ...(live.top ? { top: live.top } : {}), ...(more ? {} : { exact: true }) };
    return { unread, known };
}

/** The later of two marks. */
const laterMark = (a: string | null | undefined, b: string | null | undefined): string | null =>
    a == null ? b ?? null : b == null ? a : compareIds(a, b) >= 0 ? a : b;

/* ------------------------------------------------------------ controller -- */

export type SummaryEvent = "sum_bar" | "sum_click" | "sum_free_tap";

/** Why the missed count started again from Discord's (SummaryDecision `reset`). */
export type SummaryResetWhy =
    | "moved-back" | "read-elsewhere" | "restored-moved"
    | "marked-read" | "read-by-hand" | "summary-seen" | "free-tap" | "nothing-to-summarize" | "plan-required";

/** How a press ended (SummaryDecision `result`). */
export type SummaryOutcome =
    | "summary" | "fetch-failed" | "nothing" | "build-failed" | "send-failed"
    | "off" | "ai_required" | "not_linked" | "summary_limit" | "refused";

/**
 * One offer decision with its reason, for the reporting pipeline (owner,
 * 2026-12-21: every decision recordable). Counts, closed words and the chat's
 * kind only: never message text, names or ids.
 *  - snapshot: the reader opened a chat; the missed count then, where it came
 *    from ("discord": Discord's own pre-ack count; "memory": a count kept
 *    while the chat was not open; "kept": an earlier visit's; "restored":
 *    read back after a restart), and whether Discord had acked before
 *    Subline looked (the worst case).
 *  - ack-kept: Discord's automatic ack ended `added` counted messages; they
 *    are kept (`kept` in all).
 *  - reset: the missed count started again from Discord's, and why;
 *    `dropped`: the count it had.
 *  - first-seen / bottom-seen: the reader saw the first missed message /
 *    Discord's read point reached the newest (both: read by hand).
 *  - offer: what status.json says (shown or hidden, where, why).
 *  - tap: a press on the button, and what it was.
 *  - result: how the press ended.
 */
export type SummaryDecision =
    | { event: "snapshot"; kind: ChannelKind; count: number; estimated: boolean; source: "discord" | "memory" | "kept" | "restored"; ackedBefore: boolean; }
    | { event: "ack-kept"; kind: ChannelKind; kept: number; added: number; estimated: boolean; }
    | { event: "reset"; kind: ChannelKind; why: SummaryResetWhy; dropped: number; }
    | { event: "first-seen" | "bottom-seen"; kind: ChannelKind; count: number; }
    | { event: "offer"; diag: SummaryDiag; }
    | { event: "tap"; kind: ChannelKind; button: BarView["kind"]; count: number; estimated: boolean; }
    | { event: "result"; kind: ChannelKind; outcome: SummaryOutcome; count: number; covered: number; complete: boolean; };

/**
 * One summary decision as a decision-log entry (decisionLog.ts track): kind
 * "summary.<event>" in camel case (the log's kind allows no hyphen), fields
 * the record's primitives; an "offer" adds its diag's primitives.
 */
export function summaryDecisionEntry(rec: SummaryDecision): { kind: string; fields: Record<string, string | number | boolean | null>; } {
    const fields: Record<string, string | number | boolean | null> = {};
    const add = (src: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(src)) {
            if (k !== "event" && (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")) fields[k] = v;
        }
    };
    add(rec as unknown as Record<string, unknown>);
    if (rec.event === "offer") add(rec.diag as unknown as Record<string, unknown>);
    return { kind: `summary.${rec.event.replace(/-(.)/g, (_, x: string) => x.toUpperCase())}`, fields };
}

/** Channels whose read point and count are remembered while they are not open (the worst case of rule 1), the least recent dropped first. */
export const SUMMARY_TRACK_CAP = 2000;
/** A kept count whose only change is Discord's read point moving on is saved at most this often (each watched message moves it). */
export const SUMMARY_MISSED_SAVE_MS = 5_000;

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
    /** Every offer decision with its reason (SummaryDecision): the seam the reporting pipeline wires. Never message text, names or ids. */
    decision?(rec: SummaryDecision): void;
    /** Whether Discord's loaded window for the channel starts at the channel's first message (MessageStore hasMoreBefore false). */
    loadedFromStart?(channelId: string): boolean;
    /** Runs `fn` after `ms` (the trailing save of a kept count, rule 7). Absent: every change is saved at once. */
    later?(fn: () => void, ms: number): unknown;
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
    /** Discord's count and read point when its messages were fetched (null: Discord could not be read then). */
    base: MarkBase | null;
    /** Drawn in an open panel at least once: its messages are done. */
    seen: boolean;
}

interface ChannelState {
    /** What Discord has unread now (its last look; null: nothing, so no bar). */
    live: Unread | null;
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
    /**
     * Read Discord again for `channelId` (a new message, focus back). In a
     * chat not open here a forward move of Discord's read point is a read
     * ("elsewhere", the default: another device, a reconnect) unless the event
     * is one of Discord's automatic acks ("auto": a voice join, a side panel or
     * inline view). Never throws.
     */
    refresh(channelId: string, how?: "auto" | "elsewhere"): void;
    /**
     * Whether a message of `channelId` coming on screen matters now (the
     * chat is open with missed messages): summaryUi watches messages only
     * then. Never throws.
     */
    watching(channelId: unknown): boolean;
    /** A message of `channelId` stayed on screen (rule 3: the first missed one, or the read point's message, counts). Never throws. */
    sighted(channelId: unknown, messageId: unknown): void;
    /**
     * The open chat `channelId` is away from its newest message (Discord's
     * DimensionStore not at the bottom: the reader scrolled up, or a jump to
     * the first unread). Rule 3 needs it once per visit. Never throws.
     */
    leftBottom(channelId: unknown): void;
    /**
     * Discord is about to handle an action that may ack `channelId` in its
     * own store handler (CHANNEL_SELECT, VOICE_CHANNEL_SELECT), heard by a
     * Flux interceptor BEFORE any store: one look now, so that ack is seen as
     * a move and its count kept (rule 1's worst case). `selecting`: the
     * action is the CHANNEL_SELECT that opens it. Never throws.
     */
    beforeDiscord(channelId: unknown, selecting?: boolean): void;
    /**
     * Messages of `channelId` were deleted (MESSAGE_DELETE, MESSAGE_DELETE_BULK):
     * each one between the reader's read point and Discord's lowers the kept
     * count by one (it may have been a watched one: lower, never higher),
     * then Discord is read again (its count drops by itself). Never throws.
     */
    deleted(channelId: unknown, messageIds: unknown): void;
    /** Discord's Mark As Read (a manual ack of everything) in `channelId`: the panel and the summary go. */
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
        && (a.top ?? null) === (b.top ?? null) && (a.exact === true) === (b.exact === true));
const validId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
const isThenable = (v: unknown): v is PromiseLike<unknown> => v !== null && typeof v === "object" && typeof (v as { then?: unknown; }).then === "function";

type Decision = { kind: BarView["kind"] | null; reason: SummaryReason; unread: Unread | null; };

export function createSummaryController(d: SummaryDeps): SummaryController {
    const states = new Map<string, ChannelState>();
    const mounted: Record<MountPlace, Map<string, number>> = { bluebar: new Map(), chatbutton: new Map(), panel: new Map(), spark: new Map() };
    const subs = new Set<() => void>();
    const barSent = new Set<string>();
    /** Per channel, the last count after the mark worked out (countAfterMark), held while it cannot be worked out. */
    const held = new Map<string, { mark: string; value: number; }>();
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
    /**
     * Per channel, the missed messages (Missed) with Discord's newest message
     * at the last look; `restored`: read back from storage, not looked at
     * since (its first look treats a moved read point as a read); `readNext`:
     * an explicit read just now (Mark As Read) that Discord's store may not
     * have taken yet, so the next look's move forward is that read, never an
     * automatic ack to keep (one look only). Every
     * channel Subline hears about, the least recent dropped first
     * (SUMMARY_TRACK_CAP): the memory for an ack before any listener.
     */
    const tracks = new Map<string, { m: Missed; top: string | null; restored: boolean; readNext?: boolean; }>();
    /** Per open chat, this visit: the first missed message seen, Discord's read point at the newest, the chat away from its newest once (all three: read by hand). */
    const visits = new Map<string, { first: boolean; bottom: boolean; moved: boolean; }>();
    /** When a kept count was last saved for a moved read point only (SUMMARY_MISSED_SAVE_MS). */
    let missedSavedAt = 0;
    /** The generation a trailing save of the kept counts is waiting for (-1: none). */
    let missedSaveFor = -1;
    /** Where the count of the chat being opened came from, taken by beforeDiscord before its look (the snapshot record). */
    let preSelect: { channelId: string; source: "discord" | "memory" | "kept" | "restored"; } | null = null;
    /** The snapshot record's source for `channelId` now. */
    const sourceOf = (channelId: string) => {
        const t = tracks.get(channelId);
        return t === undefined ? "discord" as const : t.restored ? "restored" as const : t.m.kept > 0 ? "kept" as const : "memory" as const;
    };
    /** The last look's step (advance), for the snapshot's decision record. */
    let lastStep: { channelId: string; step: MissedStep; } | null = null;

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

    const kindOf = (channelId: string): ChannelKind => { try { return d.kindOf(channelId); } catch { return "other"; } };
    /** One decision to the pipeline's seam. Never throws. */
    function decided(rec: SummaryDecision): void {
        if (!d.decision) return;
        try { d.decision(rec); } catch (e) { d.log(`the summary decision could not be noted: ${whyOf(e)}`); }
    }

    function stateOf(channelId: string): ChannelState {
        let s = states.get(channelId);
        if (!s) states.set(channelId, s = { live: null, job: null, result: null, panel: false, error: null, hidden: false, away: false, openOnReturn: false });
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
                // A waiting save of the last account's kept counts is written first (its book is still the one loaded).
                if (missedSaveFor === generation) { missedSaveFor = -1; saveBook(); }
                generation++;
                states.clear();
                failed.clear();
                barSent.clear();
                held.clear();
                tracks.clear();
                visits.clear();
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
            restoreMissed();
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

    /** Everything up to `id` in `channelId` is done (never moves back). `base`: Discord's count and read point then. */
    function setMark(channelId: string, id: string | null | undefined, base: MarkBase | null): void {
        if (!validId(id) || !bookReady()) return;
        const had = book.marks.get(channelId);
        if (had !== undefined && compareIds(had, id) >= 0) return;
        book.marks.delete(channelId);
        book.marks.set(channelId, id);
        if (base !== null && base.mark === id) book.bases.set(channelId, base);
        else book.bases.delete(channelId);
        trimDoneBook(book);
        saveBook();
    }

    const limited = (): boolean => {
        const left = book.limitUntil - d.now();
        return left > 0 && left <= SUMMARY_LIMIT_MAX_MS;
    };

    /* -------------------------------------------------------- missed -- */

    /** The kept counts read back from storage join the ones looked at meanwhile (rule 7). */
    function restoreMissed(): void {
        for (const [ch, m] of book.missed) {
            const e = tracks.get(ch);
            if (e === undefined || (e.m.ack === null && e.m.from === null && e.m.kept === 0 && e.m.last === 0)) {
                // Never looked at, or looked at before Discord's read states were there (no read point, 0): the stored count.
                tracks.set(ch, { m, top: e?.top ?? null, restored: true });
            } else if (compareAcks(e.m.ack, m.from) === 0) {
                // Looked at already (the chat open at start, a message meanwhile), from Discord's read point kept at: the count goes on.
                const next: Missed = { ack: m.ack, kept: Math.min(m.kept + e.m.kept, SUMMARY_COUNT_MAX), from: e.m.from, last: e.m.last, keptMore: m.keptMore || e.m.keptMore, lastMore: e.m.lastMore };
                tracks.set(ch, { m: next, top: e.top, restored: false });
                book.missed.set(ch, { ...next, last: 0, lastMore: false });
            } else {
                // Discord's read point moved while Discord was closed (another device read it): Discord's own.
                book.missed.delete(ch);
                decided({ event: "reset", kind: kindOf(ch), why: "restored-moved", dropped: m.kept });
            }
        }
        trimTracks();
    }

    function trimTracks(): void {
        if (tracks.size <= SUMMARY_TRACK_CAP) return;
        // The least recent first; one with a kept count only when nothing else is left to drop (the book keeps it across a restart anyway).
        for (const [ch, e] of tracks) {
            if (tracks.size <= SUMMARY_TRACK_CAP) return;
            if (e.m.kept === 0 && ch !== current && !onScreen(ch)) tracks.delete(ch);
        }
        for (const ch of tracks.keys()) {
            if (tracks.size <= SUMMARY_TRACK_CAP) return;
            if (ch !== current && !onScreen(ch)) tracks.delete(ch);
        }
    }

    /** The book's copy of a channel's kept count follows it; saved when it changed (a moved read point alone: at most every SUMMARY_MISSED_SAVE_MS, or `now`). */
    function persistMissed(channelId: string, m: Missed | null, now = false): void {
        if (!ready || !validId(bookFor)) return;
        const old = book.missed.get(channelId);
        if (m === null || m.kept === 0) {
            if (old !== undefined) { book.missed.delete(channelId); saveBook(); }
            return;
        }
        const same = old !== undefined && old.ack === m.ack && old.kept === m.kept && old.keptMore === m.keptMore;
        if (same && old.from === m.from) return;
        book.missed.delete(channelId);
        book.missed.set(channelId, { ...m, last: 0, lastMore: false });
        trimDoneBook(book);
        const t = d.now();
        if (same && !now && d.later && t - missedSavedAt < SUMMARY_MISSED_SAVE_MS && t >= missedSavedAt) {
            // Saved a moment ago: once more when the time is up (Discord may quit before any leave).
            if (missedSaveFor === generation) return;
            const gen = missedSaveFor = generation;
            try {
                d.later(() => {
                    if (missedSaveFor !== gen || gen !== generation) return;
                    missedSaveFor = -1;
                    missedSavedAt = d.now();
                    saveBook();
                }, SUMMARY_MISSED_SAVE_MS - (t - missedSavedAt));
                return;
            } catch (e) {
                missedSaveFor = -1;
                d.log(`the summary could not wait to save: ${whyOf(e)}`);
            }
        }
        missedSaveFor = -1;
        missedSavedAt = t;
        saveBook();
    }

    /** One look at Discord for `channelId` moves its missed count on (advanceMissed). True when the count the offer sees changed. */
    function advance(channelId: string, look: ReadLook, kind: LookKind): boolean {
        const e = tracks.get(channelId);
        const { next, step } = advanceMissed(e?.m, look, e?.restored ? "restored" : e?.readNext ? "elsewhere" : kind);
        tracks.delete(channelId);
        tracks.set(channelId, { m: next, top: look.top, restored: false });
        trimTracks();
        lastStep = { channelId, step };
        if (step === "kept" && e && next.kept > e.m.kept) {
            decided({ event: "ack-kept", kind: kindOf(channelId), kept: next.kept, added: next.kept - e.m.kept, estimated: next.keptMore });
        } else if ((step === "moved-back" || step === "read-elsewhere" || step === "restored-moved") && e && e.m.kept > 0) {
            decided({ event: "reset", kind: kindOf(channelId), why: step, dropped: e.m.kept });
        }
        persistMissed(channelId, next);
        const was = e ? e.m.kept + e.m.last : -1;
        return was !== next.kept + next.last || e?.m.ack !== next.ack || e?.m.keptMore !== next.keptMore || e?.m.lastMore !== next.lastMore || e?.top !== look.top;
    }

    /** The missed messages of `channelId` as the unread the offer counts (before any mark), or null. */
    function effOf(channelId: string): Unread | null {
        const e = tracks.get(channelId);
        if (!e) return null;
        let guild: string | null = null;
        try { guild = d.guildOf(channelId); } catch { guild = null; }
        return missedUnread(e.m, e.top, channelId, guild);
    }

    /** The reader's read point in `channelId` (rule 1), else Discord's now. */
    const readerAck = (channelId: string): string | null => {
        const e = tracks.get(channelId);
        return e ? e.m.ack : liveAck(channelId);
    };

    /** The missed count starts again from Discord's (an explicit read, a summary seen, a free tap). */
    function resetTrack(channelId: string, why: SummaryResetWhy): void {
        const e = tracks.get(channelId);
        const dropped = e ? e.m.kept + e.m.last : 0;
        if (e === undefined && why === "marked-read" && !states.has(channelId)) {
            // Never looked at ("mark server read" lists every channel): nothing to reset, the next look starts fresh.
            visits.delete(channelId);
            persistMissed(channelId, null);
            return;
        }
        let look: ReadLook | null = null;
        try {
            const rs = d.readState();
            if (rs) look = readLook(rs, channelId);
        } catch (err) {
            d.log(`the unread state could not be read for a reset: ${whyOf(err)}`);
        }
        if (look !== null) {
            tracks.delete(channelId);
            tracks.set(channelId, { m: missedFrom(look), top: look.top, restored: false, readNext: why === "marked-read" });
        } else {
            tracks.delete(channelId);
        }
        visits.delete(channelId);
        persistMissed(channelId, null);
        if (dropped > 0 || why === "marked-read") decided({ event: "reset", kind: kindOf(channelId), why, dropped });
    }

    const visitOf = (channelId: string) => {
        let v = visits.get(channelId);
        if (!v) visits.set(channelId, v = { first: false, bottom: false, moved: false });
        return v;
    };

    /**
     * Rule 3: the first missed message seen, Discord at the newest, and the
     * chat away from its newest at least once, this visit: read by hand. True
     * when it was. The last one: a chat that opens at the bottom with every
     * missed message in view (compact mode, a tall screen) is not read until
     * the reader scrolls; one opened at the first unread (Discord's bar
     * button, a thread) is away from the newest by itself.
     */
    function checkRead(channelId: string): boolean {
        const v = visits.get(channelId);
        if (!v?.first || !v.bottom || !v.moved) return false;
        const u = effOf(channelId);
        if (u === null) return false;
        resetTrack(channelId, "read-by-hand");
        return true;
    }

    /** A channel not open here: its missed count follows Discord (the memory for an ack before any listener). Quiet: never logs per message. */
    function note(channelId: string, kind: LookKind): void {
        bookReady();
        try {
            const rs = d.readState();
            if (rs) advance(channelId, readLook(rs, channelId), kind);
        } catch { /* the open chat's look logs Discord's failures */ }
    }

    /* ------------------------------------------------------- discord -- */

    /** Read Discord for `channelId` (open or on screen). `kind`: how a move of its read point came. True when it changed. */
    function observe(channelId: string, kind: LookKind = "auto"): boolean {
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
        let look: ReadLook;
        try {
            look = readLook(rs, channelId);
            live = unreadOfLook(look, channelId, d.guildOf(channelId));
        } catch (e) {
            d.log(`the unread state could not be read: ${whyOf(e)}`);
            failed.set(channelId, { reason: "error", error: errorClass(e) });
            return false;
        }
        const wasFailed = failed.delete(channelId);
        // The chat is open here: a move of Discord's read point is its automatic ack (rule 2).
        let moved = advance(channelId, look, kind);
        if (look.count === 0) {
            // Discord's read point at the newest (its count 0) while the chat is open: the bottom was reached (rule 3).
            const v = visitOf(channelId);
            if (!v.bottom) {
                v.bottom = true;
                const u = effOf(channelId);
                if (u !== null) decided({ event: "bottom-seen", kind: kindOf(channelId), count: u.count });
            }
            if (checkRead(channelId)) moved = true;
        }
        const s = states.get(channelId);
        // Discord read the chat (its bar is gone) with a SEEN summary closed: its "✦ Summary" ends; a later bar never carries it.
        if (live === null && s && endSeen(channelId, s)) return true;
        if (!wasFailed && sameUnread(s?.live ?? null, live)) return moved;
        // Nothing unread and nothing open: no state. An open panel, a job or a summary keep theirs.
        if (live === null && s && idle(s)) states.delete(channelId);
        else if (live !== null || s) stateOf(channelId).live = live;
        return true;
    }

    /** A seen summary, closed, while Discord counts nothing: it goes (and the state with it when nothing else is left). True when it went. */
    function endSeen(channelId: string, s: ChannelState): boolean {
        if (!s.result?.seen || s.panel || s.job) return false;
        s.result = null;
        s.live = null;
        if (idle(s) && states.get(channelId) === s) states.delete(channelId);
        return true;
    }

    /**
     * The base of a mark at `mark` (MarkBase), or null (the loaded messages
     * count then). `fetch`: what the summary's fetch saw, from `from` (the
     * read point it fetched from, or an earlier mark) to the mark, `seen`
     * messages, `complete` when it reached `from`. Exact from the fetch when it
     * reached Discord's read point (or an earlier mark whose base starts
     * there); else Discord's own count, only when exact and above 0.
     */
    function baseNow(channelId: string, mark: string | null | undefined, fetch?: { from: string | null; seen: number; complete: boolean; }): MarkBase | null {
        if (!validId(mark)) return null;
        try {
            const rs = d.readState();
            if (!rs) return null;
            // A fresh look: the count the offer runs on (the reader's read point and the missed count, rule 1), as after the fetch.
            advance(channelId, readLook(rs, channelId), "auto");
            const ack = readerAck(channelId);
            if (fetch?.complete && fetch.seen > 0) {
                if (compareAcks(fetch.from, ack) === 0) return { mark, ack, count: Math.min(fetch.seen, SUMMARY_COUNT_MAX) };
                const b = fetch.from === null ? null : baseOf(channelId, fetch.from);
                if (b !== null && compareAcks(b.ack, ack) === 0) return { mark, ack, count: Math.min(b.count + fetch.seen, SUMMARY_COUNT_MAX) };
            }
            const u = effOf(channelId);
            return u !== null && !u.more ? { mark, ack, count: u.count } : null;
        } catch (e) {
            d.log(`the unread state could not be read for the summary mark: ${whyOf(e)}`);
            return null;
        }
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
    /** The base of the mark that counts (markOf), or null. */
    const baseOf = (channelId: string, mark: string): MarkBase | null => {
        const r = states.get(channelId)?.result;
        if (r && r.mark === mark && r.base) return r.base;
        const b = book.bases.get(channelId);
        return b && b.mark === mark ? b : null;
    };

    /** What is new for the reader in `channelId`: Discord's unread now (`raw`), after their mark (`offer`). */
    /**
     * What is new for the reader in `channelId`: Discord's unread now (`raw`,
     * its bar), the missed messages (`missed`: the reader's read point and the
     * kept count, rule 1), and those after their mark (`offer`). The mark
     * logic runs on the missed count exactly as it ran on Discord's: the
     * bases are taken on it (baseNow), so a summarised message is never in
     * the offer.
     */
    function offerOf(channelId: string): { raw: Unread | null; missed: Unread | null; offer: Unread | null; } {
        const raw = states.get(channelId)?.live ?? null;
        const missed = tracks.has(channelId) ? effOf(channelId) : raw;
        try {
            const mark = markOf(channelId);
            if (mark === null) return { raw, missed, offer: missed };
            const loaded = () => d.loadedIds(channelId);
            const base = baseOf(channelId, mark);
            if (base !== null) {
                const h = held.get(channelId);
                const { unread, known } = countAfterMark(missed, base, loaded, h && h.mark === mark ? h.value : null);
                if (known !== null) held.set(channelId, { mark, value: known });
                if (unread !== undefined) return { raw, missed, offer: unread };
            }
            // No base (a mark from before 0.2.17's bases, or Discord unreadable then): the loaded messages after the mark, a lower bound.
            return { raw, missed, offer: afterMark(missed, mark, loaded) };
        } catch (e) {
            d.log(`the messages after the summary could not be counted: ${whyOf(e)}`);
            failed.set(channelId, { reason: "error", error: errorClass(e) });
            return { raw, missed, offer: null };
        }
    }

    /* -------------------------------------------------------- screen -- */

    const onScreen = (channelId: string) =>
        (mounted.bluebar.get(channelId) ?? 0) + (mounted.chatbutton.get(channelId) ?? 0) + (mounted.panel.get(channelId) ?? 0) + (mounted.spark.get(channelId) ?? 0) > 0;
    const isMounted = (place: MountPlace, channelId: string) => (mounted[place].get(channelId) ?? 0) > 0;
    /** Where the panel of `channelId` is drawn now: at the top while the host is there, else above the message box. */
    const panelWhere = (channelId: string): PanelWhere => isMounted("panel", channelId) ? "top" : "popout";
    /** A summary of this visit the reader has not seen yet. */
    const unseen = (channelId: string): boolean => { const r = states.get(channelId)?.result; return r != null && !r.seen; };
    const sparkHidden = (): boolean => { try { return d.sparkHidden?.() === true; } catch { return false; } };

    /** What the button is in `channelId` now, and why. The caller guards. */
    function decide(channelId: string): Decision {
        const s = states.get(channelId);
        if (d.off()) return { kind: null, reason: "off-switch", unread: s?.live ?? null };
        if (s?.job) return { kind: "busy", reason: "shown", unread: s.job.unread };
        if (s?.panel && (s.result || s.error)) return { kind: null, reason: "panel-open", unread: s.live };
        // Discord could not be read: nothing (and status.json says why).
        const f = failed.get(channelId);
        if (f) return { kind: null, reason: f.reason, unread: s?.live ?? null };
        if (!bookReady()) return { kind: null, reason: "starting", unread: s?.live ?? null };
        const { raw, missed, offer } = offerOf(channelId);
        // Counting after the mark failed just now: nothing.
        const g = failed.get(channelId);
        if (g) return { kind: null, reason: g.reason, unread: null };
        if (s?.hidden) return { kind: null, reason: "dismissed", unread: offer };
        // A summary paid for and not seen yet comes first: a new offer only once it is seen (a press never replaces it).
        if (s?.result && !s.result.seen) return { kind: "reopen", reason: "reopen", unread: offer };
        // "✦ Summary" again: a seen summary only inside Discord's bar while it is there.
        const reopen = s?.result && raw !== null ? "reopen" as const : null;
        if (offer !== null && offer.count >= SUMMARY_MIN_UNREAD) {
            if (!d.paid()) return { kind: "free", reason: "shown", unread: offer };
            if (limited()) return { kind: reopen, reason: "limit", unread: offer };
            return { kind: "offer", reason: "shown", unread: offer };
        }
        if (reopen) return { kind: reopen, reason: "reopen", unread: offer };
        if (missed === null) return { kind: null, reason: "no-unread", unread: null };
        return { kind: null, reason: missed.count >= SUMMARY_MIN_UNREAD ? "summarized" : "below-30", unread: offer };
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
        if (!d.diag && !d.decision) return;
        try {
            const dec = placed(channelId);
            let where: SummaryDiag["placed"] = "none";
            let why: SummaryReason = dec.reason;
            if (dec.kind !== null) {
                if (isMounted("bluebar", channelId)) {
                    where = "bluebar";
                } else if (dec.kind === "reopen") {
                    // A seen summary only inside Discord's bar; one not seen yet as a dot on ✦.
                    where = !unseen(channelId) || !isMounted("chatbutton", channelId) ? "none" : "chatbutton";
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
            d.diag?.(diag);
            decided({ event: "offer", diag });
        } catch (e) {
            d.log(`the summary's status could not be noted: ${whyOf(e)}`);
        }
    }

    /* -------------------------------------------------------- visits -- */

    /** The reader left `channelId` (another is selected, nothing of it is on screen). */
    function leave(channelId: string): void {
        const s = states.get(channelId);
        failed.delete(channelId);
        // A new visit next time (rule 3 is per visit); the kept count stays (rule 6), saved now with its latest read point (rule 7).
        visits.delete(channelId);
        const t = tracks.get(channelId);
        if (t) persistMissed(channelId, t.m, true);
        if (!s) return;
        // A summary paid for and not seen yet is kept (no mark yet: dropped, the same messages would be paid for again).
        // On return, while its messages are still new: open if the reader wanted it open, else "✦ Summary" / the dot.
        const unseenPaid = s.result !== null && !s.result.seen;
        const wanted = unseenPaid && (s.panel || s.openOnReturn);
        s.live = null;
        s.error = null;
        s.hidden = false;
        s.panel = false;
        if (s.job) {
            // The answer still lands; job.wanted says whether it opens on return.
            s.result = null;
            s.away = true;
            return;
        }
        if (unseenPaid) {
            s.away = true;
            s.openOnReturn = wanted;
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
        if (r !== null && !r.seen) {
            // Only while its messages are still missed (the reader's read point before them, rule 1), and not covered by a summary since.
            const mark = book.marks.get(channelId) ?? null;
            if (compareAcks(readerAck(channelId), r.mark) < 0 && (mark === null || compareIds(mark, r.mark) < 0)) {
                s.panel = open;
                return;
            }
        }
        states.delete(channelId);
    }

    function onChannelSelect(channelId: string): void {
        if (!validId(channelId)) return;
        try {
            if (current !== channelId) {
                // The chat left: its last automatic ack (one at the change emit after the last look) is kept first.
                if (current !== null && !onScreen(current)) note(current, "auto");
                current = channelId;
                for (const id of [...states.keys()]) if (id !== channelId && !onScreen(id)) leave(id);
                for (const id of [...failed.keys()]) if (id !== channelId && !onScreen(id)) failed.delete(id);
                for (const id of [...visits.keys()]) if (id !== channelId && !onScreen(id)) visits.delete(id);
                const s = states.get(channelId);
                if (s?.away) returnTo(channelId);
                // State from a stray draw while the reader was not here (and not on screen elsewhere): a fresh visit.
                else if (s && !onScreen(channelId)) states.delete(channelId);
                if (!onScreen(channelId)) visits.delete(channelId);
                // THE SNAPSHOT (rule 1): this listener runs after every store's CHANNEL_SELECT handler and before any later
                // dispatch, so Discord's read point and count are still the ones from before its automatic ack of the chat.
                bookReady(); // the stored counts first (an account switch clears the last one before this look)
                const source = preSelect?.channelId === channelId ? preSelect.source : sourceOf(channelId);
                preSelect = null;
                lastStep = null;
                // Discord's CHANNEL_SELECT handler acks only a forum or media channel or an app channel ("other"): a move
                // there is its automatic ack, kept (rule 1's worst case). In any other chat the move happened while it was
                // not open and not heard (a reconnect): another device read it.
                observe(channelId, kindOf(channelId) === "other" ? "auto" : "elsewhere");
                const step = lastStep as { channelId: string; step: MissedStep; } | null;
                const u = effOf(channelId);
                decided({
                    event: "snapshot", kind: kindOf(channelId), count: u?.count ?? 0, estimated: u?.more ?? false, source,
                    ackedBefore: step !== null && step.channelId === channelId && step.step === "kept"
                });
            } else {
                observe(channelId);
            }
            report(channelId);
        } catch (e) {
            d.log(`the summary could not follow the channel switch: ${whyOf(e)}`);
        }
        changed();
    }

    function refresh(channelId: string, how?: "auto" | "elsewhere"): void {
        if (!validId(channelId)) return;
        if (channelId !== current && !onScreen(channelId)) {
            // Not open here: only its missed count follows Discord (the memory of rule 1's worst case). A move is a read
            // unless the event is Discord's automatic ack (a chat not open here has no other: a reconnect is not heard).
            note(channelId, how === "auto" ? "auto" : "elsewhere");
            return;
        }
        const moved = observe(channelId);
        report(channelId);
        if (moved) changed();
    }

    function markedRead(channelId: string): void {
        if (!validId(channelId)) return;
        // Explicit: the reader read everything (Mark As Read, "mark server read"): the missed messages go.
        const had = (effOf(channelId)?.count ?? 0) > 0;
        resetTrack(channelId, "marked-read");
        if (!states.has(channelId)) {
            if (had) { report(channelId); changed(); }
            return;
        }
        // Everything is read: the summary and a job on its way go.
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
        held.delete(channelId);
        tracks.delete(channelId);
        visits.delete(channelId);
        book.bases.delete(channelId);
        const hadMissed = book.missed.delete(channelId);
        if (book.marks.delete(channelId) || hadMissed) saveBook();
        changed();
    }

    /* ------------------------------------------------------- drawing -- */

    function view(channelId: unknown, place: SummaryPlace): BarView | null {
        try {
            if (!validId(channelId)) return null;
            if (observe(channelId)) changedSoon();
            const dec = placed(channelId);
            // On ✦ only while Discord's blue bar does not carry it. A seen summary reopens only inside the bar (never a dot);
            // one not seen yet (paid for, closed while it loaded) shows one dot on ✦.
            const out = dec.kind === null || (place === "chatbutton" && (isMounted("bluebar", channelId) || (dec.kind === "reopen" && !unseen(channelId)))) ? null : textOf(dec.kind, place, dec.unread);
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
                setMark(channelId, r.mark, r.base);
                // Rule 4: they are done; the missed count starts again from Discord's (the mark keeps them out of any offer).
                resetTrack(channelId, "summary-seen");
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
            // Closed after Discord read the chat: a seen summary ends here.
            if (s.live === null) endSeen(channelId, s);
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
            // Discord's count now, not the last draw's: a press acts on what is true now.
            observe(channelId);
            const s = states.get(channelId);
            const dec = placed(channelId);
            if (dec.kind !== null) decided({ event: "tap", kind: kindOf(channelId), button: dec.kind, count: dec.unread?.count ?? 0, estimated: dec.unread?.more ?? false });
            if (dec.kind === "busy" && s?.job) {
                // The panel of a job on its way opens and closes.
                s.panel = !s.panel;
                s.job.wanted = s.panel;
                report(channelId);
                changed();
            } else if (dec.kind === "free") {
                d.event("sum_free_tap");
                // One tap lets these messages go: no offer again until 30 newer ones.
                const upTo = newestOf(channelId, dec.unread);
                setMark(channelId, upTo, baseNow(channelId, upTo));
                resetTrack(channelId, "free-tap");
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
            const unread = offer !== null && offer.count >= SUMMARY_MIN_UNREAD ? offer : afterMark(s.error.unread, markOf(channelId), () => d.loadedIds(channelId), tracks.has(channelId) ? effOf(channelId) : s.live);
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
        /** How it ended, for the pipeline (SummaryDecision result). */
        const ended = (outcome: SummaryOutcome, count = 0, covered = 0, complete = false) =>
            decided({ event: "result", kind: kindOf(channelId), outcome, count, covered, complete });
        let messages: RawMessage[];
        const fetched = { complete: false };
        try {
            const max = unread.ackId === null ? Math.min(SUMMARY_MAX_MESSAGES, Math.max(unread.count, SUMMARY_MIN_UNREAD)) : SUMMARY_MAX_MESSAGES;
            messages = await collectUnread(before => d.fetchPage(channelId, before), unread.ackId, max, fetched);
        } catch (e) {
            d.log(`the channel's messages could not be read for the summary: ${whyOf(e)}`);
            ended("fetch-failed");
            fail(SUMMARY_COPY.failed, true);
            return;
        }
        if (!alive()) return;
        const newest = messages.at(-1)?.id ?? null;
        // Nothing there any more (deleted): no offer this visit.
        if (newest === null) { ended("nothing", 0, 0, fetched.complete); fail(SUMMARY_COPY.nothing, false, true); return; }
        // The messages from Discord's read point to the mark: what comes later counts toward the next summary.
        const base = baseNow(channelId, newest, { from: unread.ackId, seen: messages.length, complete: fetched.complete });
        let body: ReturnType<typeof summaryBody>;
        try {
            let markup: MarkupResolvers | undefined;
            try { markup = d.markup?.(channelId); } catch (e) { d.log(`the mention names could not be read: ${whyOf(e)}`); }
            body = summaryBody(messages, d.lang(), d.nameOf ? m => d.nameOf!(m, unread.guildId) : undefined, markup);
        } catch (e) {
            d.log(`the summary request could not be built: ${whyOf(e)}`);
            ended("build-failed", 0, messages.length, fetched.complete);
            fail(SUMMARY_COPY.failed, true);
            return;
        }
        if (body === null) {
            // Nothing in them a person wrote: these messages are done.
            setMark(channelId, newest, base);
            resetTrack(channelId, "nothing-to-summarize");
            ended("nothing", 0, messages.length, fetched.complete);
            fail(SUMMARY_COPY.nothing, false);
            return;
        }
        let res: RelaySummaryResult;
        try {
            res = await d.send(body.json);
        } catch (e) {
            d.log(`the summary failed: ${whyOf(e)}`);
            ended("send-failed", body.count, messages.length, fetched.complete);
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
            ended("summary", body.count, messages.length, fetched.complete);
            const result: Result = {
                summary: res.summary, count: body.count, covered: messages.length, total: Math.max(unread.count, messages.length),
                persons: body.total, read, complete: fetched.complete,
                more: unread.more, mark: newest, guildId: unread.guildId ?? d.guildOf(channelId), base, seen: false
            };
            finish(() => {
                if (s.away) {
                    // Paid for: kept for the return also when the panel was closed (it shows as "✦ Summary" / the dot then).
                    s.result = result;
                    s.openOnReturn = job.wanted;
                    return;
                }
                s.result = result;
                s.error = null;
                s.panel = job.wanted;
            });
            return;
        }
        d.log(`the summary was refused: ${res.error}${res.status ? ` (HTTP ${res.status})` : ""}`);
        const known = ["off", "ai_required", "not_linked", "summary_limit"] as const;
        ended((known as readonly string[]).includes(res.error) ? res.error as SummaryOutcome : "refused", body.count, messages.length, fetched.complete);
        if (res.error === "off") {
            finish(() => { s.hidden = true; s.panel = false; s.error = null; });
            return;
        }
        if (res.error === "ai_required" || res.error === "not_linked") {
            // As a free tap: these messages are let go, and the plan panel opens (only where the reader is).
            setMark(channelId, newest, base);
            resetTrack(channelId, "plan-required");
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

    /* ---------------------------------------------------- read by hand -- */

    function watching(channelId: unknown): boolean {
        try {
            if (!validId(channelId) || (channelId !== current && !onScreen(channelId)) || d.off()) return false;
            return (effOf(channelId)?.count ?? 0) > 0;
        } catch {
            return false;
        }
    }

    function sighted(channelId: unknown, messageId: unknown): void {
        try {
            if (!validId(channelId) || !validId(messageId) || !watching(channelId)) return;
            const e = tracks.get(channelId);
            const v = visitOf(channelId);
            if (!e || v.first) return;
            let atStart = false;
            try { atStart = d.loadedFromStart?.(channelId) === true; } catch { atStart = false; }
            let loaded: string[] = [];
            try { loaded = d.loadedIds(channelId); } catch { loaded = []; }
            // The first missed message the offer counts: after the reader's read point, and after their mark (summarised ones are done).
            if (!reachesFirstMissed(laterMark(e.m.ack, markOf(channelId)), messageId, loaded, atStart)) return;
            v.first = true;
            decided({ event: "first-seen", kind: kindOf(channelId), count: effOf(channelId)?.count ?? 0 });
            if (checkRead(channelId)) {
                report(channelId);
                changed();
            }
        } catch (e) {
            d.log(`the summary could not note a message on screen: ${whyOf(e)}`);
        }
    }

    function leftBottom(channelId: unknown): void {
        try {
            if (!validId(channelId) || (channelId !== current && !onScreen(channelId))) return;
            const v = visitOf(channelId);
            if (v.moved) return;
            v.moved = true;
            if (checkRead(channelId)) {
                report(channelId);
                changed();
            }
        } catch (e) {
            d.log(`the summary could not note a scroll: ${whyOf(e)}`);
        }
    }

    function beforeDiscord(channelId: unknown, selecting = false): void {
        try {
            if (!validId(channelId)) return;
            bookReady();
            // The snapshot record says where the count came from as it was before this look.
            preSelect = selecting ? { channelId, source: sourceOf(channelId) } : null;
            // Not open here: a move found now came before Discord's handler, unheard (another device). Open: its automatic ack.
            note(channelId, channelId === current || onScreen(channelId) ? "auto" : "elsewhere");
        } catch { /* never in Discord's way */ }
    }

    function deleted(channelId: unknown, messageIds: unknown): void {
        try {
            if (!validId(channelId)) return;
            const e = tracks.get(channelId);
            if (e && e.m.kept > 0 && Array.isArray(messageIds)) {
                let gone = 0;
                for (const id of messageIds) {
                    if (validId(id) && compareAcks(id, e.m.ack) > 0 && compareAcks(id, e.m.from) <= 0) gone++;
                }
                if (gone > 0) {
                    e.m = { ...e.m, kept: Math.max(0, e.m.kept - gone) };
                    persistMissed(channelId, e.m);
                }
            }
        } catch (err) {
            d.log(`the summary could not note deleted messages: ${whyOf(err)}`);
        }
        refresh(channelId as string);
    }

    return {
        onChannelSelect,
        refresh,
        watching,
        sighted,
        leftBottom,
        beforeDiscord,
        deleted,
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
            if (missedSaveFor === generation) { missedSaveFor = -1; saveBook(); }
            generation++;
            states.clear();
            failed.clear();
            barSent.clear();
            held.clear();
            tracks.clear();
            visits.clear();
            lastStep = null;
            preSelect = null;
            missedSavedAt = 0;
            missedSaveFor = -1;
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
