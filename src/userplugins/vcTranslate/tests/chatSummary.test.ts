import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    advanceMissed, afterMark, channelKind, collectUnread, compareIds, createSummaryController, emptyDoneBook, isPaidState, jumpPath, liveUnread, type LookKind, messageText,
    missedUnread, nextUtcMidnight, parseDoneBook, type RawMessage, reachesFirstMissed, serializeDoneBook, SUMMARY_COPY, SUMMARY_DONE_CAP, SUMMARY_LIMIT_MAX_MS, SUMMARY_MAX_MESSAGES, SUMMARY_MISSED_SAVE_MS,
    SUMMARY_MIN_UNREAD, SUMMARY_PAGE, SUMMARY_SEND_BYTES, summaryBody, type SummaryDecision, type SummaryDeps, type SummaryDiag, type Unread,
    MIDDLE_MARK, SUMMARY_SEND_CHARS, SUMMARY_SEND_TEXT, summaryCovers
} from "../chatSummary";
import { leastCpuMs } from "./cpu";
import { type ChatSummary, fetchRelaySummary, FUNNEL_EVENTS, RELAY_SUMMARY_URL, summaryFrom } from "../engines/relay";
import { sanitizeBeacon, sanitizeSummaryDiag, SUMMARY_DIAG_REASONS, SUMMARY_DIAG_SOURCES } from "../statusShape";
import { FEATURE_IDS } from "../surfaces/features";
import {
    jumpTo, mountSummarySpark, panelMaxHeight, resetSummarySight, setSummaryUi, SUMMARY_CSS, SUMMARY_SIGHT_DWELL_MS, SummaryBlueBar, SummaryChip, summaryChipShown, SummaryPanelHost, SummaryPopout,
    summaryPopoutShown, SummarySight, topUnderBar
} from "../summaryUi";
import { __resetWebpackCommon, navigations, openedModals, React as StubReact } from "./stubs/webpack-common";

/**
 * CHAT SUMMARY (0.2.15), the plugin's half: when the offer shows and where,
 * what it sends, what happens with each answer, what is DONE (never offered
 * again), and what status.json says. The relay's half is
 * relay/test/summary.test.ts.
 *
 * The owner's approved rules (2026-12-04) are numbered ROW 1 to ROW 21 below;
 * every row has its own test, named after it. The extra worst cases follow.
 */

const CH = "200", OTHER = "300", THREAD = "201", GUILD = "100", ME = "9";
const NOW = Date.UTC(2026, 11, 4, 12);
const id = (n: number) => String(1_000_000 + n);
const raw = (n: number, extra: Partial<RawMessage> = {}): RawMessage => ({ id: id(n), type: 0, content: `text ${n}`, author: { id: "u" + (n % 3), username: `user${n % 3}` }, ...extra });
const SUMMARY: ChatSummary = { gist: "The raid is on Saturday.", topics: [{ name: "Raid", text: "8 pm Saturday.", people: ["user1"], start: id(5) }, { name: "Loot", text: "Split evenly.", people: [], start: id(60) }] };

/**
 * Discord with `total` messages in the channel, the reader having read up to
 * `ackN` (null: nothing read). `count` is Discord's own unread count (the one
 * its blue bar shows); the store is live: change `state` and Discord changed.
 * The loaded window is the newest `window` messages (live), unless `loaded`
 * fixes it.
 */
function discord(o: { total?: number; ackN?: number | null; count?: number; estimated?: boolean; loaded?: number[]; window?: number; } = {}) {
    const total = o.total ?? 80;
    const all = Array.from({ length: total }, (_, i) => raw(i));
    const state = {
        ackN: o.ackN === undefined ? 39 as number | null : o.ackN,
        count: o.count as number | undefined,
        estimated: o.estimated ?? false,
        tracked: false,
        window: o.window ?? 50
    };
    const unreadCount = () => state.count ?? (state.ackN === null ? all.length : all.length - 1 - state.ackN);
    const fetchPage = vi.fn(async (_ch: string, before: string | undefined) => {
        const older = all.filter(m => before === undefined || compareIds(m.id, before) < 0);
        return older.slice(-SUMMARY_PAGE).reverse(); // Discord answers newest first
    });
    const rs = {
        ackMessageId: vi.fn((_ch: string) => state.ackN === null ? null : id(state.ackN)),
        getUnreadCount: vi.fn((_ch: string) => unreadCount()),
        hasUnread: vi.fn((_ch: string) => unreadCount() > 0),
        isEstimated: vi.fn((_ch: string) => state.estimated),
        getTrackedAckMessageId: vi.fn((_ch: string) => state.ackN === null ? null : id(state.ackN)),
        hasTrackedUnread: vi.fn((_ch: string) => state.tracked),
        lastMessageId: vi.fn((_ch: string) => all.at(-1)?.id ?? null)
    };
    const fixed = o.loaded ? o.loaded.filter(n => n >= 0 && n < total).map(id) : null;
    /** The ids Discord has loaded now. */
    const loadedNow = () => fixed ?? all.slice(-state.window).map(m => m.id);
    const loaded = loadedNow();
    /** Discord marks the channel read (the reader reached the bottom). */
    const ackAll = () => { state.ackN = all.length - 1; state.count = undefined; };
    /** `n` new messages arrive. */
    const arrive = (n: number) => { for (let i = 0; i < n; i++) all.push(raw(all.length)); };
    /** The newest `n` messages are deleted. */
    const remove = (n: number) => { all.splice(all.length - n, n); };
    return { all, fetchPage, rs, loaded, loadedNow, state, ackAll, arrive, remove, unreadCount };
}

function deps(over: Partial<SummaryDeps> = {}, d = discord()) {
    const diags: SummaryDiag[] = [];
    const clock = { now: NOW };
    const saved: { data: any; } = { data: undefined };
    const base = {
        readState: vi.fn(() => d.rs),
        loadedIds: vi.fn((_ch: string) => d.loadedNow()),
        newestId: vi.fn((_ch: string) => d.all.at(-1)?.id ?? null),
        guildOf: vi.fn((_ch: string) => GUILD as string | null),
        kindOf: vi.fn(() => "text" as const),
        fetchPage: d.fetchPage,
        lang: vi.fn(() => "de"),
        paid: vi.fn(() => true),
        off: vi.fn(() => false),
        sparkHidden: vi.fn(() => false),
        patchApplied: vi.fn((): boolean | null => true),
        send: vi.fn(async (_json: string) => ({ ok: true as const, summary: SUMMARY, left: 4 }) as any),
        event: vi.fn(),
        openPlan: vi.fn(),
        log: vi.fn(),
        defer: vi.fn((fn: () => void) => { fn(); }),
        diag: vi.fn((x: SummaryDiag) => { diags.push(x); }),
        account: vi.fn((): string | null => ME),
        loadBook: vi.fn((_a: string): unknown => undefined),
        saveBook: vi.fn((_a: string, data: unknown) => { saved.data = JSON.parse(JSON.stringify(data)); }),
        now: vi.fn(() => clock.now)
    };
    const out = { ...base, ...over } as typeof base;
    return Object.assign(out, { diags, discord: d, clock, saved });
}

/** A controller with the reader in CH (40 unread by default). */
function setup(o: Parameters<typeof discord>[0] = {}, over: Partial<SummaryDeps> = {}) {
    const d = discord(o);
    const dp = deps(over, d);
    const c = createSummaryController(dp);
    c.onChannelSelect(CH);
    return { d, dp, c };
}

const lastDiag = (d: { diags: SummaryDiag[]; }) => d.diags.at(-1);
/** The panel as drawn (drawing it is seeing it), wherever it is. */
const open = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.panel(ch, "popout") ?? c.panel(ch, "top");
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
/** A send that answers when the test says. */
function slowSend() {
    let answer!: (v: any) => void;
    const send = vi.fn(() => new Promise<any>(r => { answer = r; }));
    return { send, answer: (v: any) => answer(v) };
}
const sentIds = (dp: { send: { mock: { calls: any[][]; }; }; }, call = 0) => JSON.parse(dp.send.mock.calls[call]![0]).messages.map((m: any) => m.id) as string[];
/**
 * The reader reads the missed messages by hand (rule 3, 2026-12-21): Discord's
 * read point reaches the newest (its automatic ack) and a message at or before
 * the first missed one comes on screen (the oldest message is always before it).
 */
/** The reader scrolls up (Discord loads older messages as he goes, back to his read point), each message on screen in turn, newest first. */
function scrollUp(c: ReturnType<typeof createSummaryController>, d: ReturnType<typeof discord>, ch = CH) {
    d.state.window = d.all.length;
    c.leftBottom(ch);
    for (const m of [...d.loadedNow()].reverse()) c.sighted(ch, m);
}
function readByHand(t: { c: ReturnType<typeof createSummaryController>; d: ReturnType<typeof discord>; }, ch = CH) {
    t.d.ackAll();
    t.c.refresh(ch);
    scrollUp(t.c, t.d, ch);
}

beforeEach(() => { __resetWebpackCommon(); });
afterEach(() => { setSummaryUi(null); vi.restoreAllMocks(); });

describe("Discord's unread state, read when needed (liveUnread, afterMark)", () => {
    it("Discord's own count (the blue bar's), with + when Discord estimates it", () => {
        const d = discord({ total: 300, ackN: 100, count: 175, estimated: true });
        expect(liveUnread(d.rs, CH, GUILD)).toEqual({ channelId: CH, guildId: GUILD, ackId: id(100), count: 175, more: true, source: "discord-estimated", top: id(299) });
        d.state.estimated = false;
        expect(liveUnread(d.rs, CH, GUILD)!.source).toBe("discord");
    });

    it("no count from Discord is no bar, so nothing: also while Discord's read point says unread (2026-12-19: the offer follows Discord's bar)", () => {
        const d = discord({ total: 200, ackN: 99, count: 0, loaded: Array.from({ length: 50 }, (_, i) => 150 + i) });
        d.rs.hasUnread.mockReturnValue(true);
        d.state.tracked = true;
        expect(liveUnread(d.rs, CH, null)).toBeNull();
    });

    it("nothing unread: null; a store that throws throws (the controller logs it)", () => {
        const d = discord({ total: 80, ackN: 79 });
        expect(liveUnread(d.rs, CH, null)).toBeNull();
        d.rs.getUnreadCount.mockImplementation(() => { throw new TypeError("renamed"); });
        expect(() => liveUnread(d.rs, CH, null)).toThrow("renamed");
    });


    it("AFTER THE MARK: only loaded messages newer than the last summarised one count; exact when the mark is loaded, + when not", () => {
        const u: Unread = { channelId: CH, guildId: GUILD, ackId: id(39), count: 70, more: false, source: "discord" };
        const window = (from: number, to: number) => () => Array.from({ length: to - from + 1 }, (_, i) => id(from + i));
        // Mark at #79, loaded #60..#109: 30 newer, exact.
        expect(afterMark(u, id(79), window(60, 109))).toEqual({ ...u, ackId: id(79), count: 30, more: false, source: "after-summary" });
        // Loaded #90..#109 only: 20 at least.
        expect(afterMark(u, id(79), window(90, 109))).toMatchObject({ count: 20, more: true });
        // Nothing newer: null. No mark, or Discord's read mark is later: Discord's as it is.
        expect(afterMark(u, id(79), window(30, 79))).toBeNull();
        expect(afterMark(u, null, window(60, 109))).toBe(u);
        expect(afterMark({ ...u, ackId: id(90) }, id(79), window(60, 109))?.ackId).toBe(id(90));
        // Never more than Discord's exact count.
        expect(afterMark({ ...u, count: 12 }, id(79), window(60, 109))?.count).toBe(12);
        // Nothing read at all (ackId null) is before any mark.
        expect(afterMark({ ...u, ackId: null }, id(79), window(60, 109))?.count).toBe(30);
    });

    it("channel kinds: text, voice (its chat), DM, group DM, thread and forum post", () => {
        expect([0, 5, 2, 13, 1, 3, 10, 11, 12, 15, undefined].map(channelKind)).toEqual(["text", "text", "voice", "voice", "dm", "group", "thread", "thread", "thread", "other", "other"]);
    });
});

describe("the done book (persisted: summarised up to, per channel; the daily limit)", () => {
    it("round trip; the newest 500 channels kept, the oldest mark dropped first; a later mark never goes back", () => {
        const b = emptyDoneBook();
        for (let i = 0; i < SUMMARY_DONE_CAP + 20; i++) b.marks.set(String(5000 + i), id(i));
        b.limitUntil = NOW;
        const back = parseDoneBook(JSON.parse(JSON.stringify(serializeDoneBook(b))));
        expect(back.marks.size).toBe(SUMMARY_DONE_CAP);
        expect(back.marks.has("5000")).toBe(false);
        expect(back.marks.get(String(5000 + SUMMARY_DONE_CAP + 19))).toBe(id(SUMMARY_DONE_CAP + 19));
        expect(back.limitUntil).toBe(NOW);
        // Two entries for one channel: the later id.
        expect(parseDoneBook({ marks: [[CH, id(9)], [CH, id(3)]] }).marks.get(CH)).toBe(id(9));
    });

    it("CORRUPT OR MISSING DATA: whatever is stored, it never throws; bad entries are left out, good ones kept", () => {
        for (const junk of [undefined, null, 5, "x", [], {}, { marks: "x" }, { marks: [1, [CH], [CH, 5], ["x", id(1)], [CH, "1e9"], [CH, id(1), 3]] }, { limitUntil: "soon" }, { limitUntil: Number.NaN }, { limitUntil: -5 }]) {
            const b = parseDoneBook(junk);
            expect(b.marks.size).toBe(0);
            expect(b.limitUntil).toBe(0);
        }
        expect(parseDoneBook({ marks: [["junk"], [CH, id(4)]] }).marks.get(CH)).toBe(id(4));
    });

    it("the next UTC midnight (the relay's day)", () => {
        expect(nextUtcMidnight(Date.UTC(2026, 11, 4, 23, 59))).toBe(Date.UTC(2026, 11, 5));
        expect(nextUtcMidnight(Date.UTC(2026, 11, 31, 0, 0))).toBe(Date.UTC(2027, 0, 1));
    });
});

describe("THE APPROVED ROWS", () => {
    it("ROW 1: under 30 new messages: nothing anywhere, and status.json says below-30", () => {
        const { c, dp } = setup({ total: 69, ackN: 39 });
        expect(c.view(CH, "bluebar")).toBeNull();
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ unread: 29, reason: "below-30", placed: "none" });
    });

    it("ROW 2: 30+ new and Discord's blue bar on screen: \"✦ Summarize\" inside the bar, nothing on ✦", () => {
        const { c, dp } = setup({ total: 70, ackN: 39 });
        c.mount(CH, "bluebar");
        expect(c.view(CH, "bluebar")).toEqual({ kind: "offer", text: "✦ Summarize", title: "✦ Summarize 30 missed messages" });
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ placed: "bluebar", reason: "shown", unread: 30 });
    });

    it("ROW 3: 30+ new and no blue bar: a number badge on ✦ (45, 45+), the full words as its tooltip", () => {
        const { c, dp } = setup({ total: 85, ackN: 39 });
        c.mount(CH, "chatbutton");
        expect(c.view(CH, "chatbutton")).toEqual({ kind: "offer", text: "45", title: "✦ Summarize 45 missed messages" });
        expect(lastDiag(dp)).toMatchObject({ placed: "chatbutton", reason: "bluebar-absent" });
        const est = setup({ total: 300, ackN: 10, count: 45, estimated: true });
        expect(est.c.view(CH, "chatbutton")?.text).toBe("45+");
        // The badge is at most 4 characters: it never grows past 999+.
        expect(SUMMARY_COPY.chip(12_345, false)).toBe("999+");
        expect(SUMMARY_COPY.chip(999, true)).toBe("999+");
        expect(SUMMARY_COPY.chip(999, false)).toBe("999");
    });

    it("ROW 4 (2026-12-21): Discord marks the chat read on open (its bar goes): the offer STAYS on ✦ for the missed 40; read by hand, it goes", async () => {
        const a = setup();
        expect(a.c.view(CH, "chatbutton")?.text).toBe("40");
        a.d.ackAll();
        a.c.refresh(CH);
        for (let i = 0; i < 3; i++) expect(a.c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "40", title: SUMMARY_COPY.bar(40, false) });
        expect(lastDiag(a.dp)).toMatchObject({ unread: 40, source: "kept", reason: "no-place" });
        scrollUp(a.c, a.d);
        for (let i = 0; i < 3; i++) expect(a.c.view(CH, "chatbutton")).toBeNull();
        expect(a.c.view(CH, "bluebar")).toBeNull();
        expect(lastDiag(a.dp)).toMatchObject({ unread: 0, source: "none", reason: "no-unread" });
        await a.c.press(CH);
        expect(a.dp.send).not.toHaveBeenCalled();
    });

    it("ROW 5: a press opens the panel at once with the loading line; the badge shows …, the bar button its busy words", async () => {
        const s = slowSend();
        const { c, dp } = setup({}, { send: s.send });
        const p = c.press(CH);
        expect(open(c)).toEqual({ kind: "loading", count: 40, more: false });
        expect(c.view(CH, "chatbutton")).toEqual({ kind: "busy", text: "…", title: SUMMARY_COPY.busy });
        expect(c.view(CH, "bluebar")).toEqual({ kind: "busy", text: SUMMARY_COPY.busy, title: SUMMARY_COPY.busy });
        await tick();
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        expect(dp.send).toHaveBeenCalledTimes(1);
        expect(dp.event.mock.calls.map(x => x[0])).toContain("sum_click");
    });

    it("ROW 6: the summary shown (panel open): the new-messages offer disappears from the bar and from ✦", async () => {
        const { c, dp } = setup();
        await c.press(CH);
        expect(open(c)?.kind).toBe("done");
        expect(c.view(CH, "bluebar")).toBeNull();
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "panel-open" });
    });

    it("ROW 7: ✕ closes it; \"✦ Summary\" inside Discord's bar reopens it (no second request) while that bar is there; never a dot on ✦ (2026-12-19)", async () => {
        const { c, d, dp } = setup();
        await c.press(CH);
        open(c);
        c.close(CH);
        expect(open(c)).toBeNull();
        expect(c.view(CH, "bluebar")).toEqual({ kind: "reopen", text: "✦ Summary", title: SUMMARY_COPY.reopen });
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "reopen", placed: "none" });
        await c.press(CH);
        expect(open(c)?.kind).toBe("done");
        expect(dp.send).toHaveBeenCalledTimes(1);
        c.close(CH);
        c.close(CH); // twice is once
        // Discord reads the chat (its bar goes): no "✦ Summary" anywhere, no dot.
        d.ackAll();
        c.refresh(CH);
        expect([c.view(CH, "bluebar"), c.view(CH, "chatbutton")]).toEqual([null, null]);

        // Leaving: gone for good.
        const l = setup();
        await l.c.press(CH);
        open(l.c);
        l.c.close(CH);
        l.c.onChannelSelect(OTHER);
        l.c.onChannelSelect(CH);
        expect([l.c.view(CH, "bluebar"), l.c.view(CH, "chatbutton")]).toEqual([null, null]);
        expect(open(l.c)).toBeNull();

        // Mark As Read: gone for good.
        const m = setup();
        await m.c.press(CH);
        open(m.c);
        m.c.close(CH);
        m.d.ackAll();
        m.c.markedRead(CH);
        expect(m.c.view(CH, "bluebar")).toBeNull();
        expect(m.dp.send).toHaveBeenCalledTimes(1);
    });

    it("ROW 8: after a summary, new messages count from the LAST SUMMARISED one; the offer returns at 30, replaces \"✦ Summary\" in the bar, and covers only those", async () => {
        const { c, d, dp } = setup();
        await c.press(CH);
        open(c);
        c.close(CH);
        // Discord still says the old 40 are unread (its read mark did not move), plus 29 new.
        d.arrive(29);
        expect(d.unreadCount()).toBe(69);
        expect([c.view(CH, "bluebar")?.kind, c.view(CH, "chatbutton")]).toEqual(["reopen", null]);
        d.arrive(1);
        expect(c.view(CH, "chatbutton")).toEqual({ kind: "offer", text: "30", title: SUMMARY_COPY.bar(30, false) });
        await c.press(CH);
        expect(sentIds(dp, 1)).toEqual(Array.from({ length: 30 }, (_, i) => id(80 + i)));
        expect(d.fetchPage.mock.calls.at(-1)).toEqual([CH, undefined]);
    });

    it("ROW 9: leaving and coming back (Discord still says unread), and restarting Discord: the summarised messages are never offered again", async () => {
        const { c, d, dp } = setup();
        await c.press(CH);
        open(c);
        expect(dp.saved.data).toEqual({ v: 1, marks: [[CH, id(79)]], bases: [[CH, id(79), id(39), 40]] });
        c.onChannelSelect(OTHER);
        c.onChannelSelect(CH);
        expect(d.unreadCount()).toBe(40);
        expect(c.view(CH, "bluebar")).toBeNull();
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "summarized" });

        // Restart: a new controller reads the stored book.
        const dp2 = deps({ loadBook: vi.fn(() => Promise.resolve(dp.saved.data)) }, d);
        const c2 = createSummaryController(dp2);
        c2.onChannelSelect(CH);
        // Until the book is read: nothing (never offer what may be done).
        expect(c2.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp2)).toMatchObject({ reason: "starting" });
        await tick();
        expect(c2.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp2)).toMatchObject({ reason: "summarized" });
        d.arrive(30);
        expect(c2.view(CH, "chatbutton")?.text).toBe("30");
        expect(dp2.loadBook).toHaveBeenCalledWith(ME);

        // A book that cannot be read: empty, logged, offers work.
        const dp3 = deps({ loadBook: vi.fn(() => Promise.reject(new Error("IndexedDB gone"))) }, discord());
        const c3 = createSummaryController(dp3);
        c3.onChannelSelect(CH);
        await tick();
        expect(c3.view(CH, "chatbutton")?.text).toBe("40");
        expect(dp3.log.mock.calls.join(" ")).toContain("IndexedDB gone");
        // A book that throws at once: the same.
        const dp4 = deps({ loadBook: vi.fn(() => { throw new Error("sync"); }) }, discord());
        expect(createSummaryController(dp4).view(CH, "chatbutton")?.text).toBe("40");
        // A save that fails is logged, nothing breaks.
        const dp5 = deps({ saveBook: vi.fn(() => Promise.reject(new Error("quota"))) }, discord());
        const c5 = createSummaryController(dp5);
        c5.onChannelSelect(CH);
        await c5.press(CH);
        expect(open(c5)?.kind).toBe("done");
        await tick();
        expect(dp5.log.mock.calls.join(" ")).toContain("quota");
    });

    it("ROW 10 (2026-12-21): the reader reads them by hand (bottom reached, first missed one seen): the offer goes at once, and nothing next visit", async () => {
        const t = setup();
        const { c } = t;
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
        readByHand(t);
        expect([c.view(CH, "bluebar"), c.view(CH, "chatbutton")]).toEqual([null, null]);
        c.onChannelSelect(OTHER);
        c.onChannelSelect(CH);
        expect([c.view(CH, "bluebar"), c.view(CH, "chatbutton")]).toEqual([null, null]);
    });

    it("ROW 11: over 400 new: the newest 400 are summarised, the panel says \"the latest 400 of N\", and all of them are done", async () => {
        const { c, d, dp } = setup({ total: 1000, ackN: 10, count: 989 });
        expect(c.view(CH, "chatbutton")?.text).toBe("989");
        await c.press(CH);
        const sent = sentIds(dp);
        expect(sent).toHaveLength(SUMMARY_MAX_MESSAGES);
        expect(sent[0]).toBe(id(600));
        expect(sent.at(-1)).toBe(id(999));
        expect(d.fetchPage.mock.calls.length).toBeLessThanOrEqual(5);
        expect(open(c)).toMatchObject({ kind: "done", covered: 400, total: 989, more: false });
        expect(SUMMARY_COPY.covers(400, 989, false)).toBe("The latest 400 of 989 new messages; the earlier ones are not in this summary");
        // All 989 are done: back later, Discord still says 989, nothing is offered.
        c.onChannelSelect(OTHER);
        c.onChannelSelect(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(dp.saved.data.marks).toEqual([[CH, id(999)]]);
    });

    it("ROW 12: messages that arrive while it loads are not in it; they count toward the next one", async () => {
        const s = slowSend();
        const { c, d, dp } = setup({}, { send: s.send });
        const p = c.press(CH);
        await tick();
        d.arrive(35);
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        expect(sentIds(dp)).toHaveLength(40);
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
        s.send.mockImplementation(async () => ({ ok: true, summary: SUMMARY }));
        await c.press(CH);
        expect(sentIds(dp, 1)).toEqual(Array.from({ length: 35 }, (_, i) => id(80 + i)));
    });

    it("ROW 13: the reader leaves while it loads: the answer is kept and opens on return only while its messages are still new", async () => {
        // Still unread on return: it opens (and is then seen).
        const s = slowSend();
        const { c, dp } = setup({}, { send: s.send });
        const p = c.press(CH);
        await tick();
        c.onChannelSelect(OTHER);
        expect(open(c)).toBeNull();
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        expect(open(c, OTHER)).toBeNull();
        expect(dp.saved.data).toBeUndefined(); // not seen yet: nothing done
        c.onChannelSelect(CH);
        expect(open(c)?.kind).toBe("done");
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);

        // Read elsewhere meanwhile (another device: MESSAGE_ACK passed it): dropped, nothing offered.
        const s2 = slowSend();
        const b = setup({}, { send: s2.send });
        const p2 = b.c.press(CH);
        await tick();
        b.c.onChannelSelect(OTHER);
        s2.answer({ ok: true, summary: SUMMARY });
        await p2;
        b.d.ackAll();
        b.c.refresh(CH, "elsewhere");
        b.c.onChannelSelect(CH);
        expect(open(b.c)).toBeNull();
        expect(b.c.view(CH, "chatbutton")).toBeNull();

        // Still loading when the reader is back: the loading panel again.
        const s3 = slowSend();
        const e = setup({}, { send: s3.send });
        const p3 = e.c.press(CH);
        await tick();
        e.c.onChannelSelect(OTHER);
        e.c.onChannelSelect(CH);
        expect(open(e.c)?.kind).toBe("loading");
        s3.answer({ ok: true, summary: SUMMARY });
        await p3;
        expect(open(e.c)?.kind).toBe("done");

        // Closed (✕) while it loaded, then left: paid for, so kept (C4); back, "✦ Summary" / the dot, never the same offer again.
        const s4 = slowSend();
        const f = setup({}, { send: s4.send });
        const p4 = f.c.press(CH);
        await tick();
        f.c.close(CH);
        f.c.onChannelSelect(OTHER);
        s4.answer({ ok: true, summary: SUMMARY });
        await p4;
        f.c.onChannelSelect(CH);
        expect(open(f.c)).toBeNull();
        expect(f.c.view(CH, "chatbutton")).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        await f.c.press(CH);
        expect(open(f.c)?.kind).toBe("done");
        expect(s4.send).toHaveBeenCalledTimes(1);
    });

    it("ROW 14: a network or relay failure: the panel says so with Try again; nothing is done; Try again sends again", async () => {
        const send = vi.fn(async () => ({ ok: false as const, error: "network" as const }) as any);
        const { c, dp } = setup({}, { send });
        await c.press(CH);
        expect(open(c)).toEqual({ kind: "error", text: SUMMARY_COPY.failed, retry: true });
        expect(dp.saved.data).toBeUndefined();
        send.mockResolvedValueOnce({ ok: true, summary: SUMMARY });
        await c.retry(CH);
        expect(send).toHaveBeenCalledTimes(2);
        expect(open(c)?.kind).toBe("done");
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);

        // Discord's history cannot be read (access lost, 403): the same, the cause logged, no request.
        const h = setup({}, { fetchPage: vi.fn(async () => { throw new Error("HTTP 403"); }) });
        await h.c.press(CH);
        expect(open(h.c)).toEqual({ kind: "error", text: SUMMARY_COPY.failed, retry: true });
        expect(h.dp.log.mock.calls.join(" ")).toContain("HTTP 403");
        expect(h.dp.send).not.toHaveBeenCalled();
        // ✕ on the error: the offer is back.
        h.c.close(CH);
        expect(h.c.view(CH, "chatbutton")?.kind).toBe("offer");

        // A summary the relay answered with nothing in it is "unavailable": the same.
        const u = setup({}, { send: vi.fn(async () => ({ ok: false as const, error: "unavailable" as const, status: 502 }) as any) });
        await u.c.press(CH);
        expect(open(u.c)).toMatchObject({ kind: "error", retry: true });
        expect(u.dp.saved.data).toBeUndefined();
    });

    it("ROW 15: the daily limit: said once in the panel, then no offer anywhere until the next UTC day (kept across a restart)", async () => {
        const send = vi.fn(async () => ({ ok: false as const, error: "summary_limit" as const, status: 429, retryAfterMs: 3_600_000 }) as any);
        const { c, d, dp } = setup({}, { send });
        await c.press(CH);
        expect(open(c)).toEqual({ kind: "error", text: SUMMARY_COPY.limit, retry: false });
        c.close(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(c.view(CH, "bluebar")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "limit" });
        // Another chat with 40 unread: nothing either.
        c.onChannelSelect(OTHER);
        expect(c.view(OTHER, "bluebar")).toBeNull();
        expect(dp.saved.data.limitUntil).toBe(NOW + 3_600_000);
        // A restart within the hour: still nothing.
        const dp2 = deps({ loadBook: vi.fn(() => dp.saved.data) }, d);
        const c2 = createSummaryController(dp2);
        c2.onChannelSelect(CH);
        expect(c2.view(CH, "chatbutton")).toBeNull();
        // The next day: offers again.
        dp2.clock.now = NOW + 3_600_001;
        expect(c2.view(CH, "chatbutton")?.kind).toBe("offer");
        // No time in the answer: until the next UTC midnight. A stored time far ahead (corrupt) is ignored.
        const n = setup({}, { send: vi.fn(async () => ({ ok: false as const, error: "summary_limit" as const, status: 429 }) as any) });
        await n.c.press(CH);
        expect(n.dp.saved.data.limitUntil).toBe(nextUtcMidnight(NOW));
        const far = deps({ loadBook: vi.fn(() => ({ marks: [], limitUntil: NOW + SUMMARY_LIMIT_MAX_MS + 1 })) }, discord());
        expect(createSummaryController(far).view(CH, "chatbutton")?.kind).toBe("offer");
    });

    it("ROW 15b: the day's last summary (left: 0) is shown, then no offer anywhere until the next UTC day: no press wasted on 'More tomorrow'", async () => {
        const { c, d, dp } = setup({}, { send: vi.fn(async () => ({ ok: true as const, summary: SUMMARY, left: 0 }) as any) });
        await c.press(CH);
        expect(open(c)).toMatchObject({ kind: "done" });
        expect(dp.saved.data.limitUntil).toBe(nextUtcMidnight(NOW));
        // Closed, it opens again (it is the reader's), but nothing new is offered.
        c.close(CH);
        expect(c.view(CH, "chatbutton")?.kind).not.toBe("offer");
        c.onChannelSelect(OTHER);
        expect(c.view(OTHER, "chatbutton")).toBeNull();
        expect(c.view(OTHER, "bluebar")).toBeNull();
        expect(dp.send).toHaveBeenCalledTimes(1);
        // After a restart the same day: still nothing. The next UTC day: offers again.
        const dp2 = deps({ loadBook: vi.fn(() => dp.saved.data) }, discord());
        const c2 = createSummaryController(dp2);
        c2.onChannelSelect(OTHER);
        expect(c2.view(OTHER, "chatbutton")).toBeNull();
        dp2.clock.now = nextUtcMidnight(NOW) + 1;
        expect(c2.view(OTHER, "chatbutton")?.kind).toBe("offer");
        void d;
    });

    it.each([
        ["1 left", { left: 1 }],
        ["no count in the answer (an older relay)", {}]
    ])("ROW 15c: %s: offers stay", async (_n, extra) => {
        const { c, dp } = setup({}, { send: vi.fn(async () => ({ ok: true as const, summary: SUMMARY, ...extra }) as any) });
        await c.press(CH);
        expect(dp.saved.data?.limitUntil ?? 0).toBe(0);
        c.onChannelSelect(OTHER);
        expect(c.view(OTHER, "chatbutton")?.kind).toBe("offer");
    });

    it("ROW 16: the reader's own messages never count (Discord's count has none: sending marks the chat read; the loaded fallback leaves them out too)", async () => {
        // Before and after a mark the count is Discord's own. A mark with no base (an older book) counts the loaded
        // messages after it; index.tsx leaves the reader's own out of loadedIds (tests/chatSummaryIndex.test.ts).
        const d = discord({ window: 200 });
        const skip = new Set<string>();
        const dp = deps({ loadedIds: vi.fn(() => d.loadedNow().filter(x => !skip.has(x))), loadBook: vi.fn(() => ({ marks: [[CH, id(79)]] })) }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        d.arrive(31);
        skip.add(id(85));
        skip.add(id(86)); // two of the 31 were the reader's
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ unread: 29, source: "after-summary" });
        skip.clear();
        expect(c.view(CH, "chatbutton")?.text).toBe("31");
    });

    it("ROW 17: ✦ hidden by the reader and no host at the top: no offer anywhere (the panel could open nowhere); with the host, the bar offers", () => {
        const { c, dp } = setup({}, { sparkHidden: vi.fn(() => true) });
        c.mount(CH, "bluebar");
        expect(c.view(CH, "bluebar")).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "no-panel-place" });
        c.mountPanel(CH);
        expect(c.view(CH, "bluebar")?.kind).toBe("offer");
        // (With ✦ hidden Vencord does not draw ✦ at all, so there is no badge: ChatButtons.tsx filters hidden buttons.)
    });

    it("ROW 18: the off switch, logged out, and the plugin stopped: nothing", async () => {
        const off = setup({}, { off: vi.fn(() => true) });
        expect(off.c.view(CH, "bluebar")).toBeNull();
        expect(off.c.view(CH, "chatbutton")).toBeNull();
        expect(lastDiag(off.dp)).toMatchObject({ reason: "off-switch" });
        await off.c.press(CH);
        expect(off.dp.send).not.toHaveBeenCalled();
        // The switch flips while the panel is open: it goes at once.
        const live = setup();
        await live.c.press(CH);
        live.dp.off.mockReturnValue(true);
        expect(open(live.c)).toBeNull();
        expect(live.c.view(CH, "chatbutton")).toBeNull();
        // The relay says the feature is off: no offer this visit.
        const relayOff = setup({}, { send: vi.fn(async () => ({ ok: false as const, error: "off" as const, status: 503 }) as any) });
        await relayOff.c.press(CH);
        expect(relayOff.c.view(CH, "bluebar")).toBeNull();
        expect(lastDiag(relayOff.dp)).toMatchObject({ reason: "dismissed" });
        // Logged out (no account): nothing, and the book is never read.
        const out = setup({}, { account: vi.fn(() => null) });
        expect(out.c.view(CH, "chatbutton")).toBeNull();
        expect(out.dp.loadBook).not.toHaveBeenCalled();
        // The plugin stopped: the screen draws nothing.
        setSummaryUi(null);
        const chip: any = SummaryChip({ channelId: CH });
        expect(chip.type(chip.props)).toBeNull();
        expect(summaryChipShown(CH)).toBe(false);
    });

    it("ROW 19: the same chat in two windows: one state; both draw the same; ✕ in one closes both; the chat is not left while a window shows it", async () => {
        const { c } = setup();
        const host1 = c.mountPanel(CH), host2 = c.mountPanel(CH);
        await c.press(CH);
        expect(c.panel(CH, "top")).toEqual(c.panel(CH, "top"));
        expect(c.panel(CH, "top")?.kind).toBe("done");
        c.close(CH);
        expect(c.panel(CH, "top")).toBeNull();
        await c.press(CH); // reopen
        // The main window switches away; the other window still shows the chat: not left.
        c.onChannelSelect(OTHER);
        expect(c.panel(CH, "top")?.kind).toBe("done");
        host1();
        expect(c.panel(CH, "top")?.kind).toBe("done");
        // The last window closes: left (the summary is gone for good).
        host2();
        expect(c.panel(CH, "popout")).toBeNull();
        c.onChannelSelect(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
    });

    it("ROW 20: Jump keeps the panel open (topic 1, then topic 2); Discord's own select of the same chat changes nothing", async () => {
        const { c } = setup();
        const ui = createSummaryControllerUi(c);
        c.mountPanel(CH);
        await c.press(CH);
        const host = ui.expand(SummaryPanelHost({ channelId: CH }));
        const jumps = ui.all(host).filter((n: any) => n.type === "button" && n.props?.className === "subline-sum-jump");
        expect(jumps).toHaveLength(2);
        jumps[0].props.onClick();
        c.onChannelSelect(CH); // Discord's CHANNEL_SELECT for the jump (same chat, a message id)
        expect(c.panel(CH, "top")?.kind).toBe("done");
        jumps[1].props.onClick();
        expect(navigations).toEqual([`/channels/${GUILD}/${CH}/${id(5)}`, `/channels/${GUILD}/${CH}/${id(60)}`]);
        expect(c.panel(CH, "top")?.kind).toBe("done");
    });

    it("ROW 20 (where): the panel stays in the top half, where Discord's jump puts no message", () => {
        // Discord (build 2026-12-03, its message list's scrollToMessage, "middle"): the message's
        // top lands at half the chat height minus half the message height, plus 8 px.
        // The panel ends 32 px above the middle: a message up to about 80 px high is below it.
        expect(panelMaxHeight(38)).toBe("max(96px, calc(50% - 70px))");
        expect(panelMaxHeight(8)).toBe("max(96px, calc(50% - 40px))");
        expect(panelMaxHeight(Number.NaN)).toBe("max(96px, calc(50% - 32px))");
        const chatH = 600, top = 38, msgH = 80;
        const panelBottom = top + (chatH / 2 - (top + 32));
        const messageTop = chatH / 2 - msgH / 2 + 8;
        expect(panelBottom).toBeLessThanOrEqual(messageTop);
        // Above the message box (no host): at most half the window minus the message box.
        expect(SUMMARY_CSS).toContain(".subline-sum-pop{width:min(480px,90vw);max-height:max(96px,min(45vh,calc(50vh - 120px)))}");
        expect(SUMMARY_CSS).toContain("max-height:max(96px,calc(50% - 72px))");
    });

    it("ROW 21: free readers: the same offer; a tap opens the plan page and lets those messages go until 30 newer ones", async () => {
        const { c, d, dp } = setup({}, { paid: vi.fn(() => false) });
        expect(c.view(CH, "bluebar")).toEqual({ kind: "free", text: SUMMARY_COPY.free, title: SUMMARY_COPY.freeTitle(40, false) });
        expect(c.view(CH, "chatbutton")).toEqual({ kind: "free", text: "40", title: SUMMARY_COPY.freeTitle(40, false) });
        await c.press(CH);
        expect(dp.openPlan).toHaveBeenCalledTimes(1);
        expect(dp.event.mock.calls.map(x => x[0])).toEqual(["sum_free_tap"]);
        expect(dp.send).not.toHaveBeenCalled();
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);
        // Back later: no nag. 29 newer: none. 30 newer: the offer again.
        c.onChannelSelect(OTHER);
        c.onChannelSelect(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
        d.arrive(29);
        expect(c.view(CH, "chatbutton")).toBeNull();
        d.arrive(1);
        expect(c.view(CH, "chatbutton")?.text).toBe("30");
        // A paid reader whose plan the relay no longer finds: the same as a tap (plan page, let go).
        const lapsed = setup({}, { send: vi.fn(async () => ({ ok: false as const, error: "ai_required" as const, status: 402 }) as any) });
        await lapsed.c.press(CH);
        expect(lapsed.dp.openPlan).toHaveBeenCalledTimes(1);
        expect(open(lapsed.c)).toBeNull();
        expect(lapsed.c.view(CH, "chatbutton")).toBeNull();
    });
});

/** The summaryUi tree helpers, for tests outside the "on screen" block. */
function createSummaryControllerUi(c: ReturnType<typeof createSummaryController>) {
    setSummaryUi({ controller: c, log: () => { } });
    const expand = (node: any): any => {
        if (Array.isArray(node)) return node.map(expand);
        if (!node || typeof node !== "object") return node;
        if (typeof node.type === "function") return expand(node.type({ ...node.props, children: node.children }));
        return { ...node, children: expand(node.children ?? []) };
    };
    const all = (node: any, out: any[] = []): any[] => {
        if (Array.isArray(node)) { for (const n of node) all(n, out); return out; }
        if (!node || typeof node !== "object") return out;
        out.push(node);
        all(node.children ?? [], out);
        return out;
    };
    return { expand, all };
}

describe("THE OTHER WORST CASES", () => {
    it("switching channels fast while a summary loads: the state stays one per chat, the answer opens only back in its chat", async () => {
        const s = slowSend();
        const { c } = setup({}, { send: s.send });
        const p = c.press(CH);
        await tick();
        for (const ch of [OTHER, "301", CH, OTHER, "302"]) c.onChannelSelect(ch);
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        for (const ch of [OTHER, "301", "302"]) expect(open(c, ch)).toBeNull();
        expect(open(c)).toBeNull();
        c.onChannelSelect(CH);
        expect(open(c)?.kind).toBe("done");
    });

    it("the chat deleted (or no access any more): its state and its mark go", async () => {
        const { c, dp } = setup();
        await c.press(CH);
        open(c);
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);
        c.forget(CH);
        expect(open(c)).toBeNull();
        expect(dp.saved.data.marks).toEqual([]);
        c.forget("not-an-id");
    });

    it("threads and forum posts: the same rules; a thread in the side panel is not left while it is on screen", async () => {
        const dp = deps({ kindOf: vi.fn(() => "thread" as const) });
        const c = createSummaryController(dp);
        c.onChannelSelect(CH); // the parent channel is selected
        const spark = c.mount(THREAD, "spark");
        expect(c.view(THREAD, "chatbutton")?.text).toBe("40");
        expect(lastDiag(dp)?.kind).toBe("thread");
        await c.press(THREAD);
        open(c, THREAD);
        c.close(THREAD);
        expect(c.view(THREAD, "bluebar")?.kind).toBe("reopen");
        c.onChannelSelect(OTHER);
        expect(c.view(THREAD, "bluebar")?.kind).toBe("reopen"); // on screen: not left
        spark(); // the side panel closes: left, the summary is gone
        expect(c.view(THREAD, "bluebar")).toBeNull();
        // A channel neither selected nor on screen: its events only keep its read point and count (rule 1's worst case), nothing drawn or noted.
        const diags = dp.diags.length;
        c.refresh("999");
        expect(dp.diags.length).toBe(diags);
    });

    it("DMs and group DMs: no guild, the jump goes to @me", async () => {
        const dp = deps({ guildOf: vi.fn(() => null), kindOf: vi.fn(() => "dm" as const) });
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        await c.press(CH);
        expect(open(c)).toMatchObject({ kind: "done", guildId: null });
        expect(jumpPath(null, CH, id(5))).toBe(`/channels/@me/${CH}/${id(5)}`);
        expect(lastDiag(dp)?.kind).toBe("dm");
    });

    it("Discord's read mark moves BACK (Mark as Unread) after a summary: still only what is after the summary", async () => {
        const { c, d } = setup();
        await c.press(CH);
        open(c);
        c.close(CH);
        d.state.ackN = 5; // marked unread from #6: Discord now says 74 unread
        expect([c.view(CH, "bluebar")?.kind, c.view(CH, "chatbutton")]).toEqual(["reopen", null]);
        // Without a summary, Discord's count as it is.
        const n = setup();
        n.d.state.ackN = 5;
        expect(n.c.view(CH, "chatbutton")?.text).toBe("74");
    });

    it("messages deleted after the mark: Discord's exact count is trusted (round 4), as in a channel never summarised; under 30 no offer", async () => {
        const { c, d, dp } = setup();
        await c.press(CH);
        open(c);
        c.close(CH);
        d.arrive(35);
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
        d.remove(10);
        // 25 real ones left: under 30, no offer; a never-summarised channel shows the same.
        expect([c.view(CH, "bluebar")?.kind, c.view(CH, "chatbutton")]).toEqual(["reopen", null]);
        const never = setup({ ackN: 79 });
        never.d.arrive(35);
        expect(never.c.view(CH, "chatbutton")?.text).toBe("35");
        never.d.remove(10);
        expect(never.c.view(CH, "chatbutton")).toBeNull();
        // A press now is a reopen of the summary: nothing new is sent.
        await c.press(CH); await Promise.resolve();
        expect(dp.send).toHaveBeenCalledTimes(1);
        // Everything unread deleted before the press: nothing to read, no offer this visit.
        const e = setup({}, { fetchPage: vi.fn(async () => []) });
        await e.c.press(CH);
        expect(open(e.c)).toEqual({ kind: "error", text: SUMMARY_COPY.nothing, retry: false });
        e.c.close(CH);
        expect(e.c.view(CH, "chatbutton")).toBeNull();
        // Only Discord's own notes (joins, pins): nothing a person wrote; they are done.
        const notes = setup({}, { fetchPage: vi.fn(async (_c: string, before?: string) => before ? [] : Array.from({ length: 40 }, (_, i) => raw(40 + i, { type: 7 }))) });
        await notes.c.press(CH);
        expect(open(notes.c)).toEqual({ kind: "error", text: SUMMARY_COPY.nothing, retry: false });
        expect(notes.dp.send).not.toHaveBeenCalled();
        expect(notes.dp.saved.data.marks).toEqual([[CH, id(79)]]);
    });

    it("Mark As Read while it loads: the answer is dropped (never opens, nothing done)", async () => {
        const s = slowSend();
        const { c, d, dp } = setup({}, { send: s.send });
        const p = c.press(CH);
        await tick();
        d.ackAll();
        c.markedRead(CH);
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        expect(open(c)).toBeNull();
        expect(c.view(CH, "bluebar")).toBeNull();
        expect(dp.saved.data).toBeUndefined();
    });

    it("the plugin restarts with a request on its way: the old answer is dropped, nothing is done", async () => {
        const s = slowSend();
        const { c, dp } = setup({}, { send: s.send });
        const p = c.press(CH);
        await tick();
        c.reset();
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        expect(open(c)).toBeNull();
        expect(dp.saved.data).toBeUndefined();
    });

    it("the reader switches Discord accounts: the other account's book, read fresh", async () => {
        let acct = ME;
        const books: Record<string, unknown> = { [ME]: { marks: [[CH, id(79)]] }, "77": undefined };
        const { c } = setup({}, { account: vi.fn(() => acct), loadBook: vi.fn((a: string) => books[a]) });
        expect(c.view(CH, "chatbutton")).toBeNull(); // summarised under account 9
        acct = "77";
        expect(c.view(CH, "chatbutton")?.text).toBe("40"); // not under account 77
    });

    it("a second press while it loads sends nothing (it closes the panel; a third opens it again)", async () => {
        const s = slowSend();
        const { c, dp } = setup({}, { send: s.send });
        const first = c.press(CH);
        await tick();
        await c.press(CH);
        expect(open(c)).toBeNull();
        await c.press(CH);
        expect(open(c)?.kind).toBe("loading");
        s.answer({ ok: true, summary: SUMMARY });
        await first;
        expect(dp.send).toHaveBeenCalledTimes(1);
        expect(open(c)?.kind).toBe("done");
    });

    it("a closed panel's answer: \"✦ Summary\" in the bar and one dot on ✦ (not seen, so not done); opening it makes it done", async () => {
        const s = slowSend();
        const { c, dp } = setup({}, { send: s.send });
        const p = c.press(CH);
        await tick();
        c.close(CH);
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        expect(c.view(CH, "bluebar")?.kind).toBe("reopen");
        expect(c.view(CH, "chatbutton")).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        expect(dp.saved.data).toBeUndefined();
        await c.press(CH);
        expect(open(c)?.kind).toBe("done");
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);
    });

    it("the daily limit with a summary open earlier: \"✦ Summary\" in the bar still reopens it", async () => {
        const send = vi.fn(async () => ({ ok: true as const, summary: SUMMARY }) as any);
        const { c, d, dp } = setup({}, { send });
        await c.press(CH);
        open(c);
        c.close(CH);
        d.arrive(30);
        send.mockResolvedValueOnce({ ok: false, error: "summary_limit", status: 429, retryAfterMs: 1000 });
        await c.press(CH);
        expect(open(c)).toMatchObject({ kind: "error", text: SUMMARY_COPY.limit });
        c.close(CH);
        expect([c.view(CH, "bluebar")?.kind, c.view(CH, "chatbutton")]).toEqual(["reopen", null]);
        expect(lastDiag(dp)).toMatchObject({ reason: "limit" });
    });

    it("FAILURE SHOWS NOTHING: a store that throws, is missing, nothing unread, counting that throws", () => {
        const throwing = deps({ readState: vi.fn(() => { throw new Error("gone"); }) });
        const c1 = createSummaryController(throwing);
        expect(c1.view(CH, "bluebar")).toBeNull();
        expect(throwing.log).toHaveBeenCalled();
        const d = discord();
        d.rs.getUnreadCount.mockImplementation(() => { throw new TypeError("renamed"); });
        expect(createSummaryController(deps({}, d)).view(CH, "bluebar")).toBeNull();
        expect(createSummaryController(deps({ readState: vi.fn(() => undefined) })).view(CH, "bluebar")).toBeNull();
        expect(createSummaryController(deps({}, discord({ total: 40, ackN: 39 }))).view(CH, "bluebar")).toBeNull();
        const loadedThrows = discord({ count: 0 });
        loadedThrows.rs.hasUnread.mockReturnValue(true);
        expect(createSummaryController(deps({ loadedIds: vi.fn(() => { throw new Error("MessageStore changed"); }) }, loadedThrows)).view(CH, "bluebar")).toBeNull();
        // After a summary, counting after it throws: nothing, logged. (A mark with no base, from an older book: the loaded messages count.)
        const after = deps({ loadBook: vi.fn(() => ({ marks: [[CH, id(70)]] })) }, discord());
        const c2 = createSummaryController(after);
        c2.onChannelSelect(CH);
        return Promise.resolve().then(() => {
            after.loadedIds.mockImplementation(() => { throw new Error("MessageStore changed"); });
            expect(c2.view(CH, "chatbutton")).toBeNull();
            expect(lastDiag(after)).toMatchObject({ reason: "error", error: "Error" });
        });
    });

    it("sum_bar once per channel, however often it redraws; a redraw asked for while drawing waits for the draw", () => {
        const dp = deps();
        const c = createSummaryController(dp);
        for (let i = 0; i < 5; i++) { c.view(CH, "bluebar"); c.view(CH, "chatbutton"); }
        expect(dp.event.mock.calls.map(x => x[0])).toEqual(["sum_bar"]);
        const later: Array<() => void> = [];
        const dq = deps({ defer: vi.fn((fn: () => void) => { later.push(fn); }) });
        const c2 = createSummaryController(dq);
        const heard = vi.fn();
        c2.subscribe(heard);
        c2.view(CH, "bluebar");
        expect(heard).not.toHaveBeenCalled();
        later.forEach(fn => fn());
        expect(heard).toHaveBeenCalledTimes(1);
    });
});

describe("where the button goes, and status.json", () => {
    it("inside Discord's blue bar while that bar is on screen; on ✦ only when it is not; the patch not applied says so", () => {
        const dp = deps();
        const c = createSummaryController(dp);
        const unmount = c.mount(CH, "bluebar");
        expect(c.view(CH, "bluebar")).not.toBeNull();
        expect(c.view(CH, "chatbutton")).toBeNull();
        unmount();
        unmount();
        expect(c.view(CH, "chatbutton")).not.toBeNull();
        const np = deps({ patchApplied: vi.fn(() => false) });
        const c2 = createSummaryController(np);
        c2.mount(CH, "chatbutton");
        expect(c2.view(CH, "chatbutton")).not.toBeNull();
        expect(lastDiag(np)).toMatchObject({ placed: "chatbutton", reason: "patch-not-applied" });
        const dp3 = deps();
        createSummaryController(dp3).view(CH, "chatbutton");
        expect(lastDiag(dp3)).toMatchObject({ placed: "none", reason: "no-place" });
    });

    it("says why there is no button, by closed words only; written only when it changes", () => {
        const none = deps({}, discord({ total: 40, ackN: 39 }));
        createSummaryController(none).view(CH, "bluebar");
        expect(lastDiag(none)).toEqual({ kind: "text", unread: 0, source: "none", placed: "none", reason: "no-unread", plan: "paid", panel: "closed" });
        const noStore = deps({ readState: vi.fn(() => null) });
        createSummaryController(noStore).view(CH, "bluebar");
        expect(lastDiag(noStore)).toMatchObject({ reason: "no-read-state" });
        const d = discord();
        d.rs.getUnreadCount.mockImplementation(() => { throw new TypeError("secret channel name in the message"); });
        const err = deps({}, d);
        createSummaryController(err).view(CH, "bluebar");
        expect(lastDiag(err)).toMatchObject({ reason: "error", error: "TypeError" });
        expect(JSON.stringify(err.diags)).not.toContain("secret");
        const free = deps({ paid: vi.fn(() => false) });
        createSummaryController(free).view(CH, "bluebar");
        expect(lastDiag(free)).toMatchObject({ plan: "free", reason: "no-place" });
        const once = deps();
        const c = createSummaryController(once);
        for (let i = 0; i < 10; i++) c.view(CH, "bluebar");
        expect(once.diag).toHaveBeenCalledTimes(1);
    });

    it("the new reasons and source are closed words the file keeps", () => {
        for (const r of ["summarized", "limit", "reopen", "starting", "panel-open", "no-panel-place"]) expect(SUMMARY_DIAG_REASONS as readonly string[]).toContain(r);
        expect(SUMMARY_DIAG_SOURCES as readonly string[]).toContain("after-summary");
        const ok = { kind: "voice", unread: 31, source: "after-summary", placed: "chatbutton", reason: "reopen", plan: "paid", panel: "closed" };
        expect(sanitizeSummaryDiag(ok)).toEqual(ok);
        const base = { kind: "voice", unread: 139, source: "discord", placed: "bluebar", reason: "shown", plan: "paid", at: "2026-12-03T12:00:00.000Z" };
        expect(sanitizeSummaryDiag({ ...base, error: "TypeError: #general is gone" })).toEqual(base);
        expect(sanitizeSummaryDiag({ ...base, channel: "general", text: "hi" })).toEqual(base);
        for (const bad of [{ ...base, kind: "general" }, { ...base, reason: "error: x" }, { ...base, unread: -1 }, { ...base, unread: 1.5 }, { ...base, plan: "x" }, null, [], "x"]) {
            expect(sanitizeSummaryDiag(bad)).toBeNull();
        }
        const beacon = { product: "subline", loadedAt: "2026-12-03T12:00:00.000Z", summary: base };
        expect(sanitizeBeacon(beacon)!.summary).toEqual(base);
        expect("summary" in sanitizeBeacon({ ...beacon, summary: { kind: "x" } })!).toBe(false);
    });
});

describe("what is sent", () => {
    it("pages back from the newest to the last read message, oldest first; at most 400 (the newest) in at most 5 pages", async () => {
        const d = discord({ total: 250, ackN: 99 });
        const got = await collectUnread(b => d.fetchPage(CH, b), id(99));
        expect(got.map(m => m.id)).toEqual(Array.from({ length: 150 }, (_, i) => id(100 + i)));
        expect(d.fetchPage).toHaveBeenCalledTimes(2);
        const big = discord({ total: 1000, ackN: 10 });
        const many = await collectUnread(b => big.fetchPage(CH, b), id(10));
        expect(many).toHaveLength(SUMMARY_MAX_MESSAGES);
        expect(many[0]!.id).toBe(id(600));
        expect(big.fetchPage.mock.calls.length).toBeLessThanOrEqual(5);
    });

    it("the text: a person's message, an embed's text when there is none, attachments named; Discord's own notes left out", () => {
        expect(messageText(raw(1))).toBe("text 1");
        expect(messageText(raw(1, { content: "", embeds: [{ title: "Patch notes", description: "v2 is out" }] }))).toBe("Patch notes: v2 is out");
        expect(messageText(raw(1, { content: "look", attachments: [{}, {}] }))).toBe("look [2 attachments]");
        expect(messageText(raw(1, { type: 7, content: "joined" }))).toBe("");
        // Longer than Discord's longest message: shortened from the middle, its start and end kept.
        const long = messageText(raw(1, { content: "START " + "x".repeat(5000) + " END" }));
        expect([...long].length).toBeLessThanOrEqual(SUMMARY_SEND_TEXT);
        expect(long.startsWith("START")).toBe(true);
        expect(long.endsWith("END")).toBe(true);
        expect(messageText(raw(1, { content: "y".repeat(3000) }))).toBe("y".repeat(3000));
    });

    describe("mentions become names, never the number (owner screenshot 2026-12-06: <@302103675755692032> in a summary)", () => {
        const U = "302103675755692032";
        const stores = { user: (i: string) => i === U ? "Nour" : undefined, channel: (i: string) => i === "55" ? "general" : undefined, role: (i: string) => i === "66" ? "Mods" : undefined };
        const carried = { mentions: [{ id: U, username: "nour_x", global_name: "Nour G" }] };
        it.each([
            ["<@id>, the store knows the name", raw(1, { content: `how do you stay awake <@${U}>` }), stores, "how do you stay awake @Nour"],
            ["<@!id> (old nickname form)", raw(1, { content: `hi <@!${U}>` }), stores, "hi @Nour"],
            ["the store does not know: the name the message carries", raw(1, { content: `hi <@${U}>`, ...carried }), undefined, "hi @Nour G"],
            ["the store throws: the name the message carries", raw(1, { content: `hi <@${U}>`, ...carried }), { ...stores, user: () => { throw new Error("x"); } }, "hi @Nour G"],
            ["the store gives a blank name: the name the message carries", raw(1, { content: `hi <@${U}>`, ...carried }), { ...stores, user: () => "  " }, "hi @Nour G"],
            ["carried as ids only (MessageStore form) and unknown: a neutral word", raw(1, { content: `hi <@${U}>`, mentions: [U] }), undefined, "hi @user"],
            ["nobody knows: a neutral word", raw(1, { content: `hi <@${U}>` }), undefined, "hi @user"],
            ["a role", raw(1, { content: "ping <@&66> and <@&67>" }), stores, "ping @Mods and @role"],
            ["a channel", raw(1, { content: "see <#55> or <#56>" }), stores, "see #general or #channel"],
            ["a custom emoji", raw(1, { content: "nice <:blob:123> <a:dance:456>" }), stores, "nice :blob: :dance:"],
            ["@everyone and plain text untouched", raw(1, { content: "@everyone 2 < 3 > 1" }), stores, "@everyone 2 < 3 > 1"],
            ["inside an embed", raw(1, { content: "", embeds: [{ title: "Note", description: `by <@${U}>` }] }), stores, "Note: by @Nour"]
        ] as const)("%s", (_n, m, mk, want) => {
            const got = messageText(m as RawMessage, mk as any);
            expect(got).toBe(want);
            expect(got).not.toMatch(/\d{17,20}/);
        });

        it("the controller sends names: Discord's stores via markup, the summary still built when markup throws", async () => {
            for (const markup of [() => stores, () => { throw new Error("stores not ready"); }]) {
                const { c, d, dp } = setup({}, { markup: markup as any });
                Object.assign(d.all[79]!, { content: `morning <@${U}>`, ...carried });
                await c.press(CH);
                const sent = JSON.stringify(JSON.parse(dp.send.mock.calls[0]![0]).messages);
                expect(sent).not.toContain(U);
                expect(sent).toContain("morning @Nour");
            }
        });
    });

    it("the body: the reader's language, names (server nickname first), empty ones out, within the size limit", () => {
        const body = summaryBody([raw(1), raw(2, { content: "" }), raw(3)], "ja", m => m.author?.id === "u1" ? "Nick One" : null)!;
        expect(JSON.parse(body.json)).toEqual({ lang: "ja", messages: [{ id: id(1), a: "Nick One", t: "text 1" }, { id: id(3), a: "user0", t: "text 3" }] });
        const big = summaryBody(Array.from({ length: 400 }, (_, i) => raw(i, { content: "語".repeat(600) })), "en")!;
        expect(new TextEncoder().encode(big.json).length).toBeLessThanOrEqual(SUMMARY_SEND_BYTES);
        expect(summaryBody([raw(1, { content: "" })], "en")).toBeNull();
    });
});

describe("WHAT THE MODEL READS (owner, 2026-12-18: never mark a message done that was not summarised; never drop a message's end)", () => {
    const enc = new TextEncoder();
    const sent = (b: { json: string; }) => JSON.parse(b.json).messages as Array<{ id: string; t: string; }>;
    const textChars = (b: { json: string; }) => sent(b).reduce((n, m) => n + m.t.length, 0);

    it("S1 the audit's case: 300 messages of ~400 characters: all 300 are sent, within the relay's limits, each with its start and end", () => {
        const b = summaryBody(Array.from({ length: 300 }, (_, i) => raw(i, { content: `message ${i} ` + "palabra ".repeat(50) + `fin${i}` })), "en")!;
        expect(b.count).toBe(300);
        expect(b.total).toBe(300);
        expect(textChars(b)).toBeLessThanOrEqual(SUMMARY_SEND_CHARS);
        expect(enc.encode(b.json).length).toBeLessThanOrEqual(SUMMARY_SEND_BYTES);
        sent(b).forEach((m, i) => { expect(m.t.startsWith(`message ${i} `)).toBe(true); expect(m.t.endsWith(`fin${i}`)).toBe(true); });
    });

    it("S2 the audit's case: the decision at the end of a 2,000-character message is sent", () => {
        const long = "start " + "detalle ".repeat(240) + "DECISION: we meet friday at 6";
        const b = summaryBody([raw(1, { content: long }), ...Array.from({ length: 29 }, (_, i) => raw(i + 2, { content: "ok" }))], "en")!;
        expect(sent(b)[0]!.t).toContain("DECISION: we meet friday at 6");
    });

    it("S3 400 messages of 4,000 CJK characters (3 bytes each): all 400 sent, under the bytes limit, ends kept", () => {
        const b = summaryBody(Array.from({ length: 400 }, (_, i) => raw(i, { content: "語".repeat(3990) + `終${i}` })), "en")!;
        expect(b.count).toBe(400);
        expect(enc.encode(b.json).length).toBeLessThanOrEqual(SUMMARY_SEND_BYTES);
        expect(textChars(b)).toBeLessThanOrEqual(SUMMARY_SEND_CHARS);
        sent(b).forEach((m, i) => expect(m.t.endsWith(`終${i}`)).toBe(true));
    });

    it("S4 visible characters: a shortened text never splits a flag, a skin-toned emoji or a letter with its mark", () => {
        for (const unit of ["\u{1F1EE}\u{1F1F3}", "\u{1F44D}\u{1F3FD}", "e\u0301"]) {
            const t = messageText(raw(1, { content: unit.repeat(5000) }));
            expect([...t].filter(c => /\p{Regional_Indicator}/u.test(c)).length % 2).toBe(0);
            expect(/(^|[^\u{1F44D}])\u{1F3FD}/u.test(t.replace(MIDDLE_MARK, ""))).toBe(false);
            expect(/(^|[^e])\u0301/u.test(t)).toBe(false);
        }
    });

    it("S5 the pathological case (400 messages of 11-unit family emoji): all 400 are sent, each shortened to whole emoji (the floor counts UTF-16 units)", () => {
        const fam = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
        const msgs = Array.from({ length: 400 }, (_, i) => raw(i, { content: fam.repeat(4000) }));
        // The renderer must not stall: CPU, least of 2 (tests/cpu.ts), about 0.3 s here.
        const { ms, out } = leastCpuMs(() => summaryBody(msgs, "en")!, 2);
        expect(ms).toBeLessThan(4000);
        const b = out;
        expect(b.total).toBe(400);
        expect(b.count).toBe(400);
        expect(textChars(b)).toBeLessThanOrEqual(SUMMARY_SEND_CHARS);
        expect(sent(b)[0]!.id).toBe(id(0));
        expect(sent(b).at(-1)!.id).toBe(id(399));
        // Whole emoji on both sides of the mark: every piece is the family, never a part of it.
        for (const m of sent(b)) expect(m.t.split(MIDDLE_MARK).join("").split(fam).join("")).toBe("");
    });

    it("S6 the relay read fewer than were sent (an older relay dropped the oldest): seen, ALL are done (never the same summary twice), the panel says which", async () => {
        const { c, dp } = setup({}, { send: vi.fn(async () => ({ ok: true as const, summary: SUMMARY, left: 4, covered: 25 })) });
        await c.press(CH);
        const v = open(c) as any;
        expect(v.kind).toBe("done");
        expect(summaryCovers(v)).toBe(SUMMARY_COPY.covers(25, 40, false));
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);
        c.close(CH);
        // No offer of the same 40 again: pressing reopens the same summary, no second request.
        expect([c.view(CH, "bluebar")?.kind, c.view(CH, "chatbutton")]).toEqual(["reopen", null]);
        await c.press(CH);
        expect(dp.send).toHaveBeenCalledTimes(1);
    });

    it("S7 the relay read every message: seen, they are done (no offer again), no partial line", async () => {
        const { c, dp } = setup({}, { send: vi.fn(async () => ({ ok: true as const, summary: SUMMARY, left: 4, covered: 40 })) });
        await c.press(CH);
        const v = open(c) as any;
        expect(summaryCovers(v)).toBeNull();
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);
    });

    it("S8 the answer's fields are capped by visible character, never inside a flag (engines/relay.ts summaryFrom)", () => {
        const flags = "\u{1F1EE}\u{1F1F3}".repeat(300);
        const s = summaryFrom({ gist: flags, topics: [{ name: flags, text: flags, people: [], start: null }] })!;
        for (const x of [s.gist, s.topics[0]!.name, s.topics[0]!.text]) expect([...x].filter(c => /\p{Regional_Indicator}/u.test(c)).length % 2).toBe(0);
    });
});

describe("the relay call (engines/relay.ts)", () => {
    const answer = (status: number, body: unknown) => vi.fn(async () => ({ ok: status < 300, status, json: async () => body })) as any;

    it("posts to /v1/summary with the relay headers and reads the summary strictly", async () => {
        const f = answer(200, { ok: true, gist: "g", topics: [{ name: "n", text: "t", people: ["a", 3], start: "123" }, { name: "", text: "x" }], left: 2 });
        const r = await fetchRelaySummary("slp_code", "free_" + "a".repeat(32), "{}", f);
        expect(r).toEqual({ ok: true, summary: { gist: "g", topics: [{ name: "n", text: "t", people: ["a"], start: "123" }] }, left: 2 });
        expect(f.mock.calls[0][0]).toBe(RELAY_SUMMARY_URL);
        expect(f.mock.calls[0][1].method).toBe("POST");
    });

    it("maps every refusal to a short word; an EMPTY summary is unavailable", async () => {
        const cases: Array<[number, unknown, string]> = [
            [402, { error: "ai_required" }, "ai_required"], [429, { error: "summary_limit", retryAfterMs: 5 }, "summary_limit"],
            [503, { error: "off" }, "off"], [413, { error: "too_many" }, "rejected"], [502, { error: "upstream" }, "unavailable"],
            [200, { ok: true, gist: "g", topics: [] }, "unavailable"], [200, { ok: true, gist: "", topics: [{ name: "n", text: "t" }] }, "unavailable"],
            [200, { ok: true, gist: "g", topics: [{ name: " ", text: "" }] }, "unavailable"]
        ];
        for (const [status, body, word] of cases) expect(((await fetchRelaySummary("c", "i", "{}", answer(status, body))) as any).error).toBe(word);
        expect(await fetchRelaySummary("c", "i", "{}", vi.fn(async () => { throw new Error("offline"); }) as any)).toEqual({ ok: false, error: "network" });
        expect(summaryFrom({ gist: "g", topics: [{ name: "n", text: "t", start: "not-an-id" }] })!.topics[0]!.start).toBeNull();
    });

    it("the steps and the off switch are known to the plugin", () => {
        for (const e of ["sum_bar", "sum_click", "sum_free_tap"]) expect(FUNNEL_EVENTS as readonly string[]).toContain(e);
        expect(FUNNEL_EVENTS as readonly string[]).not.toContain("sum_copy");
        expect(FEATURE_IDS as readonly string[]).toContain("chat-summary");
    });
});

describe("on screen (summaryUi.tsx)", () => {
    const ui = () => createSummaryControllerUi(createSummaryController(deps()));
    const textOf = (all: (n: any) => any[], node: any): string => all(node).filter(n => n.type !== "style")
        .flatMap(n => (n.children ?? []).filter((x: unknown) => typeof x === "string" || typeof x === "number")).join("");
    const cssRule = (sel: string) => SUMMARY_CSS.split("}").find(r => r.trim().startsWith(sel + "{")) ?? "";

    it("the blue bar's button is a real button; a press goes to the controller and never to Discord's bar", () => {
        const c = createSummaryController(deps());
        const { expand } = createSummaryControllerUi(c);
        const el = expand(SummaryBlueBar({ channelId: CH }));
        expect(el.type).toBe("button");
        expect(el.props["data-subline-summary"]).toBe("bluebar");
        expect(el.props.title).toBe(SUMMARY_COPY.bar(40, false));
        const press = vi.spyOn(c, "press").mockResolvedValue(undefined);
        const stop = vi.fn();
        el.props.onClick({ stopPropagation: stop });
        expect(stop).toHaveBeenCalled();
        expect(press).toHaveBeenCalledWith(CH);
    });

    it("ROW 3 / KEYBOARD: the badge on ✦ is a focusable span (never a button in a button); click, mousedown, Enter and Space never reach ✦", () => {
        const c = createSummaryController(deps());
        const { expand, all } = createSummaryControllerUi(c);
        const chip = expand(SummaryChip({ channelId: CH }));
        expect(chip.type).toBe("span");
        expect(all(chip).some((n: any) => n.type === "button")).toBe(false);
        expect(chip.props.role).toBe("button");
        expect(chip.props.tabIndex).toBe(0);
        expect(chip.props.className).toBe("subline-sum-chip");
        expect(chip.props.title).toBe(SUMMARY_COPY.bar(40, false));
        expect(chip.props["aria-label"]).toBe(SUMMARY_COPY.bar(40, false));
        expect(textOf(all, chip)).toBe("40");
        const press = vi.spyOn(c, "press").mockResolvedValue(undefined);
        const ev = () => ({ stopPropagation: vi.fn(), preventDefault: vi.fn() });
        const click = ev();
        chip.props.onClick(click);
        expect(click.stopPropagation).toHaveBeenCalled();
        const down = ev();
        chip.props.onMouseDown(down);
        expect(down.stopPropagation).toHaveBeenCalled();
        for (const key of ["Enter", " "]) {
            const k = { key, ...ev() };
            chip.props.onKeyDown(k);
            expect(k.preventDefault).toHaveBeenCalled();
            expect(k.stopPropagation).toHaveBeenCalled();
            const up = { key, ...ev() };
            chip.props.onKeyUp(up);
            expect(up.stopPropagation).toHaveBeenCalled();
            const kp = { key, ...ev() };
            chip.props.onKeyPress(kp);
            expect(kp.stopPropagation).toHaveBeenCalled();
        }
        expect(press).toHaveBeenCalledTimes(3); // click, Enter, Space
        // A held key repeats: one press. Other keys pass through untouched (Tab moves focus on).
        chip.props.onKeyDown({ key: "Enter", repeat: true, ...ev() });
        const tab = { key: "Tab", ...ev() };
        chip.props.onKeyDown(tab);
        expect(tab.stopPropagation).not.toHaveBeenCalled();
        expect(press).toHaveBeenCalledTimes(3);
        expect(summaryChipShown(CH)).toBe(true);
        c.mount(CH, "bluebar");
        expect(summaryChipShown(CH)).toBe(false);
    });

    it("the badge takes no room from typing, at any width; right-to-left safe; no motion", () => {
        const chip = cssRule(".subline-sum-chip");
        expect(chip).toContain("position:absolute");
        expect(chip).toContain("inset-inline-start:calc(100% - 7px)");
        expect(chip).not.toMatch(/(^|[;{])left:/);
        expect(chip).toContain("white-space:nowrap");
        expect(chip).toContain("color:#fff");
        expect(chip).toContain("background:var(--brand-500,#5865f2)");
        // The dot for a summary not seen yet: 8 px, no text.
        expect(cssRule('.subline-sum-chip[data-kind="reopen"]')).toContain("width:8px");
        // Reduced motion: nothing here moves.
        expect(SUMMARY_CSS).not.toMatch(/animation|transition/);
        // Keyboard focus is visible.
        expect(cssRule(".subline-sum-chip:focus-visible")).toContain("outline");
    });

    it("ROW 7: a closed summary draws nothing on ✦; \"✦ Summary\" in Discord's bar, its tooltip says it opens the summary again", async () => {
        const c = createSummaryController(deps());
        const { expand, all } = createSummaryControllerUi(c);
        c.onChannelSelect(CH);
        await c.press(CH);
        open(c);
        c.close(CH);
        const chip: any = SummaryChip({ channelId: CH });
        expect(chip.type(chip.props)).toBeNull();
        expect(summaryChipShown(CH)).toBe(false);
        const bar = expand(SummaryBlueBar({ channelId: CH }));
        expect(textOf(all, bar)).toBe("✦ Summary");
        expect(bar.props.title).toBe("✦ Open the summary again");
    });

    it("the host at the top of the chat: nothing while closed; the headline, every topic, who, Jump and ✕ when open", async () => {
        const c = createSummaryController(deps());
        const { expand, all } = createSummaryControllerUi(c);
        c.onChannelSelect(CH);
        c.mountPanel(CH);
        expect(expand(SummaryPanelHost({ channelId: CH }))).toBeNull();
        await c.press(CH);
        const host = expand(SummaryPanelHost({ channelId: CH }));
        expect(host.props["data-subline-summary-panel"]).toBe("top");
        const text = textOf(all, host);
        for (const t of ["✦ The raid is on Saturday.", "Raid:", "8 pm Saturday.", "user1"]) expect(text).toContain(t);
        expect(text).not.toContain("The latest");
        all(host).find((n: any) => n.type === "button" && n.props?.className === "subline-sum-x").props.onClick();
        expect(c.panel(CH, "top")).toBeNull();
        expect(jumpTo(null, CH, "9")).toBe(true);
    });

    it("ROW 11 on screen: over 400, the panel says which part it covers", async () => {
        const d = discord({ total: 1000, ackN: 10, count: 989, estimated: true });
        const c = createSummaryController(deps({}, d));
        const { expand, all } = createSummaryControllerUi(c);
        c.onChannelSelect(CH);
        c.mountPanel(CH);
        await c.press(CH);
        expect(textOf(all, expand(SummaryPanelHost({ channelId: CH })))).toContain("The latest 400 of 989+ new messages");
    });

    it("ROW 14 on screen: loading, then the error with Try again (a press goes to the controller's retry)", async () => {
        const s = slowSend();
        const c = createSummaryController(deps({ send: s.send }));
        const { expand, all } = createSummaryControllerUi(c);
        c.onChannelSelect(CH);
        c.mountPanel(CH);
        const p = c.press(CH);
        expect(textOf(all, expand(SummaryPanelHost({ channelId: CH })))).toContain(SUMMARY_COPY.loading(40, false));
        await tick();
        s.answer({ ok: false, error: "unavailable", status: 502 });
        await p;
        const err = expand(SummaryPanelHost({ channelId: CH }));
        expect(textOf(all, err)).toContain(SUMMARY_COPY.failed);
        expect(all(err).some((n: any) => n.props?.role === "alert")).toBe(true);
        const retry = vi.spyOn(c, "retry").mockResolvedValue(undefined);
        all(err).find((n: any) => n.props?.className === "subline-sum-retry").props.onClick();
        expect(retry).toHaveBeenCalledWith(CH);
        // The limit has no Try again.
        const lim = createSummaryController(deps({ send: vi.fn(async () => ({ ok: false as const, error: "summary_limit" as const, status: 429 }) as any) }));
        const u2 = createSummaryControllerUi(lim);
        lim.onChannelSelect(CH);
        lim.mountPanel(CH);
        await lim.press(CH);
        const limTree = u2.expand(SummaryPanelHost({ channelId: CH }));
        expect(textOf(u2.all, limTree)).toContain(SUMMARY_COPY.limit);
        expect(u2.all(limTree).some((n: any) => n.props?.className === "subline-sum-retry")).toBe(false);
    });

    it("FALLBACK: no host at the top (the patch did not apply): the same panel above the message box, not a window; asking where never marks it seen", async () => {
        const dp = deps();
        const c = createSummaryController(dp);
        const { expand, all } = createSummaryControllerUi(c);
        c.onChannelSelect(CH);
        await c.press(CH);
        expect(summaryPopoutShown(CH)).toBe(true);
        expect(dp.saved.data).toBeUndefined(); // asked, not drawn
        const pop = expand(SummaryPopout({ channelId: CH }));
        expect(pop.props["data-subline-summary-panel"]).toBe("popout");
        expect(textOf(all, pop)).toContain("✦ The raid is on Saturday.");
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]); // drawn: seen, done
        expect(openedModals).toHaveLength(0);
        const off = c.mountPanel(CH);
        expect(summaryPopoutShown(CH)).toBe(false);
        expect(expand(SummaryPopout({ channelId: CH }))).toBeNull();
        off();
    });

    it("placed under Discord's blue bar while it is there, at the top once it is gone; ✦ on screen noted for the panel", () => {
        expect(topUnderBar({ previousElementSibling: { offsetTop: 0, offsetHeight: 32 } as any })).toBe(38);
        expect(topUnderBar({ previousElementSibling: null })).toBe(8);
        expect(topUnderBar(null)).toBe(8);
        const c = createSummaryController(deps());
        createSummaryControllerUi(c);
        const mount = vi.spyOn(c, "mount");
        const undo = mountSummarySpark(CH);
        expect(mount).toHaveBeenCalledWith(CH, "spark");
        undo();
        expect(mountSummarySpark(undefined)).toBeTypeOf("function");
        setSummaryUi(null);
        expect(mountSummarySpark(CH)).toBeTypeOf("function");
    });

    it("the panel uses Discord's colours and a thin scrollbar; buttons are readable", () => {
        void ui;
        expect(cssRule(".subline-sum-panel")).toContain("var(--background-surface-higher,var(--background-floating");
        expect(cssRule(".subline-sum-body")).toContain("scrollbar-width:thin");
        expect(cssRule(".subline-sum-bar")).toContain("color:#fff");
        expect(cssRule(".subline-sum-top")).toContain("position:absolute");
        expect(cssRule(".subline-sum-top")).toContain("z-index:3");
    });

    it("\"Copy as image\" is gone; only a subscription or AI for good is paid", () => {
        const dir = join(__dirname, "..");
        expect(existsSync(join(dir, "summaryRender.ts"))).toBe(false);
        expect(readFileSync(join(dir, "summaryUi.tsx"), "utf8")).not.toMatch(/Copy as image|copyPng|openGuardedModal|Modal/);
        expect(["subscribed", "buyer"].map(isPaidState)).toEqual([true, true]);
        expect(["on", "not_started", "ended", "off", "pending", undefined].map(isPaidState)).toEqual([false, false, false, false, false, false]);
        expect(SUMMARY_MIN_UNREAD).toBe(30);
    });
});

describe("THE 999+ BADGE (owner, 2026-12-18: a voice chat showed 999+; status.json said 999999 kept)", () => {
    // Since 2026-12-19 nothing is kept: the count is Discord's own at every draw, so it cannot run away.
    const badge = (c: ReturnType<typeof createSummaryController>) => c.view(CH, "chatbutton")?.text;

    it("RUNAWAY (the owner's voice chat): Discord marks it read on open, 3 new stay unread: the missed 40 plus Discord's 3, however often it is drawn (2026-12-21)", () => {
        const { d, dp, c } = setup();
        d.ackAll();
        c.refresh(CH);
        d.arrive(3);
        for (let i = 0; i < 50; i++) expect(badge(c)).toBe("43");
        for (let i = 0; i < 10; i++) c.refresh(CH);
        expect(lastDiag(dp)).toMatchObject({ unread: 43, source: "kept" });
        // Read by hand: Discord's 3 only (under 30, no badge), however often it is drawn.
        scrollUp(c, d);
        for (let i = 0; i < 50; i++) expect(badge(c)).toBeUndefined();
        expect(lastDiag(dp)).toMatchObject({ unread: 3, source: "discord", reason: "below-30" });
    });

    it("WC1 10,000 draws and refreshes with no new message: the count never moves", () => {
        const { d, dp, c } = setup();
        d.arrive(3);
        for (let i = 0; i < 10_000; i++) { c.view(CH, "chatbutton"); c.refresh(CH); }
        expect(badge(c)).toBe("43");
        expect(dp.diags.every(x => x.unread <= 43)).toBe(true);
    });

    it("WC2 a flood of 5,000 unread: 999+ on ✦, status.json says Discord's exact 5,040; Discord reads them: nothing", () => {
        const { d, dp, c } = setup();
        d.arrive(5000);
        for (let i = 0; i < 100; i++) expect(badge(c)).toBe("999+");
        expect(lastDiag(dp)).toMatchObject({ unread: 5040, source: "discord" });
        readByHand({ c, d });
        d.arrive(10);
        for (let i = 0; i < 100; i++) badge(c);
        expect(lastDiag(dp)).toMatchObject({ unread: 10, reason: "below-30" });
    });

    it("WC3 channel switch (also while a summary loads) and back: a fresh count from Discord, never the old one plus more", async () => {
        const s = slowSend();
        const { d, dp, c } = setup({}, { send: s.send });
        d.arrive(3);
        expect(badge(c)).toBe("43");
        const p = c.press(CH);
        await tick();
        c.onChannelSelect(OTHER);
        for (let i = 0; i < 50; i++) c.view(OTHER, "chatbutton");
        c.onChannelSelect(CH);
        s.answer({ ok: true, summary: SUMMARY });
        await p;
        for (let i = 0; i < 50; i++) c.view(CH, "chatbutton");
        expect(dp.diags.filter(x => x.unread > 43)).toEqual([]);
    });

    it("WC4 Discord itself saying something absurd: never more than the status limit, never NaN", () => {
        const dd = discord();
        dd.rs.getUnreadCount.mockImplementation(() => 1e300);
        expect(liveUnread(dd.rs, CH, null)!.count).toBe(1_000_000);
        for (const v of [-1, 0, -Infinity]) {
            dd.rs.getUnreadCount.mockImplementation(() => v as any);
            expect(liveUnread(dd.rs, CH, null)).toBeNull();
        }
        // Not a number: Discord changed what it returns; an error (logged, status.json "error"), never a silent "no-unread".
        for (const v of [NaN, undefined, null, "12", {}]) {
            dd.rs.getUnreadCount.mockImplementation(() => v as any);
            expect(() => liveUnread(dd.rs, CH, null)).toThrow(TypeError);
        }
    });

    it("WC5 restart: nothing of the count is stored (the done book keeps marks and the limit day only), so a new start counts from Discord", () => {
        const { d, dp, c } = setup();
        d.ackAll();
        c.refresh(CH);
        d.arrive(3);
        badge(c);
        // The only thing stored has no count in it.
        expect(JSON.stringify(dp.saved.data ?? {})).not.toMatch(/count|unread|split/);
        expect(parseDoneBook({ v: 1, marks: [[CH, id(5)]], count: 999999, kept: { count: 999999 } })).toEqual(parseDoneBook({ v: 1, marks: [[CH, id(5)]] }));
        // Restarted: Discord says 3 unread, so no offer.
        const c2 = createSummaryController(deps({}, d));
        c2.onChannelSelect(CH);
        expect(c2.view(CH, "chatbutton")).toBeNull();
    });

    it("WC6 the Discord account changes mid-visit, the clock jumps a day back and forward: Discord's own count each time, never a runaway", () => {
        let acct: string | null = ME;
        const { d, dp, c } = setup({}, { account: vi.fn(() => acct) });
        d.arrive(3);
        expect(badge(c)).toBe("43");
        acct = "8";
        for (let i = 0; i < 20; i++) c.view(CH, "chatbutton");
        acct = ME;
        dp.clock.now = NOW - 86_400_000;
        for (let i = 0; i < 20; i++) c.view(CH, "chatbutton");
        dp.clock.now = NOW + 86_400_000 * 3;
        expect(badge(c)).toBe("43");
        expect(dp.diags.every(x => x.unread <= 43)).toBe(true);
    });

    it("WC7 messages deleted: the count goes down with them, never up", () => {
        const { d, c } = setup();
        d.arrive(3);
        expect(badge(c)).toBe("43");
        d.remove(2);
        for (let i = 0; i < 20; i++) expect(badge(c)).toBe("41");
    });

    it("WC8 Discord's estimated counts: shown with +", () => {
        const { d, c } = setup({ estimated: true });
        expect(badge(c)).toBe("40+");
        d.arrive(3);
        for (let i = 0; i < 50; i++) expect(badge(c)).toBe("43+");
    });

    it("WC9 Discord's store throws, then works again: no badge while it throws, the same count after", () => {
        const { d, c } = setup();
        d.arrive(3);
        expect(badge(c)).toBe("43");
        const real = d.rs.getUnreadCount.getMockImplementation()!;
        d.rs.getUnreadCount.mockImplementation(() => { throw new TypeError("renamed"); });
        for (let i = 0; i < 20; i++) expect(badge(c)).toBeUndefined();
        d.rs.getUnreadCount.mockImplementation(real);
        for (let i = 0; i < 20; i++) expect(badge(c)).toBe("43");
    });
});

/**
 * THE OFFER FOLLOWS DISCORD'S BAR (owner, 2026-12-19). The offer lives exactly
 * as long as Discord's own "N new messages" bar: Discord draws it while
 * ReadStateStore.getUnreadCount > 0 and removes it when it acks the chat
 * (Mark As Read, or the automatic ack: window focused, chat at the bottom).
 * In the fake Discord below, d.ackAll() is that ack.
 *
 * | row | case                                                               | test |
 * | 1   | the reader reads the new messages himself (Discord's bar goes)     | B1   |
 * | 2   | Mark As Read, however Discord reports the ack                      | B2   |
 * | 3   | opens with 34 unread, reads nothing: 34+ (while Discord's bar is)  | B3   |
 * | 4   | reads the summary and closes it: no dot; "✦ Summary" only in bar   | B4   |
 * | 5   | 30+ new arrive while away: a new offer for the new ones only       | B5   |
 * | 6   | new messages arrive while he watches: no badge, no dot             | B6   |
 * | 7   | leaves and comes back: cleared                                     | B7   |
 * Worst cases: X1 reconnect 0 once, X2 account switch, X3 deleted unread,
 * X4 bar host missing, X5 thread in the side panel, X6 window in the
 * background, X7 Undo / mark unread, X8 panel open while Discord marks read.
 */
describe("FOLLOWS DISCORD'S BAR (owner, 2026-12-19), as amended by THE MISSED MESSAGES (2026-12-21: Discord's automatic ack no longer reads)", () => {
    const chip = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "chatbutton");
    const bar = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "bluebar");
    async function seenAndClosed(o: Parameters<typeof setup>[0] = {}, over: Partial<SummaryDeps> = {}) {
        const t = setup({ window: 500, ...o }, over);
        await t.c.press(CH);
        expect(open(t.c)?.kind).toBe("done");
        t.c.close(CH);
        return t;
    }

    it("B1 the reader reads the 34 new messages himself (Discord acks, he scrolls up to the first): the badge goes", () => {
        const { c, d, dp } = setup({ total: 74, ackN: 39, count: 34, estimated: true });
        expect(chip(c)?.text).toBe("34+");
        d.ackAll();
        c.refresh(CH);
        // Discord's ack alone reads nothing (2026-12-21): the estimate is kept, still with +.
        expect(chip(c)?.text).toBe("34+");
        c.leftBottom(CH); c.sighted(CH, id(39)); // he scrolls up to his read point
        expect([bar(c), chip(c)]).toEqual([null, null]);
        expect(lastDiag(dp)).toMatchObject({ unread: 0, reason: "no-unread" });
    });

    it("B2 Mark As Read: the badge goes, also when Discord's ack does not look like Mark As Read to the plugin", () => {
        const a = setup();
        a.d.ackAll();
        a.c.markedRead(CH);
        expect([bar(a.c), chip(a.c)]).toEqual([null, null]);
        // An ack the plugin hears as a plain one in the open chat is Discord's automatic ack (2026-12-21): the missed 40 stay.
        const b = setup();
        b.d.ackAll();
        b.c.refresh(CH);
        expect(chip(b.c)?.text).toBe("40");
        // "Mark server read" (BULK_ACK) reaches the controller as Mark As Read: gone.
        b.c.markedRead(CH);
        expect([bar(b.c), chip(b.c)]).toEqual([null, null]);
    });

    it("B3 opens a channel with 34 unread and reads nothing: 34+ in Discord's bar; Discord acks and removes its bar: 34+ on ✦ (2026-12-21)", () => {
        const { c, d } = setup({ total: 74, ackN: 39, count: 34, estimated: true });
        const unbar = c.mount(CH, "bluebar");
        for (let i = 0; i < 20; i++) { c.refresh(CH); expect(bar(c)).toMatchObject({ kind: "offer", text: SUMMARY_COPY.barShort, title: SUMMARY_COPY.bar(34, true) }); }
        expect(chip(c)).toBeNull();
        d.ackAll();
        unbar();
        c.refresh(CH);
        for (let i = 0; i < 20; i++) expect(chip(c)).toMatchObject({ kind: "offer", text: "34+", title: SUMMARY_COPY.bar(34, true) });
    });

    it("B4 he reads the summary and closes it: no dot on ✦; \"✦ Summary\" only inside Discord's bar, while that bar is there", async () => {
        const { c, d } = await seenAndClosed();
        expect(chip(c)).toBeNull();
        expect(bar(c)).toEqual({ kind: "reopen", text: SUMMARY_COPY.open, title: SUMMARY_COPY.reopen });
        d.ackAll();
        c.refresh(CH);
        expect([bar(c), chip(c)]).toEqual([null, null]);
    });

    it("B5 35 new arrive while he is away (unread in Discord): a new offer for those 35 only; when he reads them it goes", async () => {
        const { c, d, dp } = await seenAndClosed();
        d.arrive(35);
        c.refresh(CH);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "35" });
        await c.press(CH);
        expect(sentIds(dp, 1)).toEqual(Array.from({ length: 35 }, (_, i) => id(80 + i)));
        c.close(CH);
        // A second visit's 35, read by hand this time: gone.
        const t = await seenAndClosed();
        t.d.arrive(35);
        t.c.refresh(CH);
        expect(chip(t.c)?.text).toBe("35");
        readByHand(t);
        expect([bar(t.c), chip(t.c)]).toEqual([null, null]);
    });

    it("B6 100 new messages arrive while he watches (Discord reads each): no badge, no dot, no old summary offer", async () => {
        const { c, d, dp } = await seenAndClosed();
        d.ackAll();
        c.refresh(CH);
        for (let i = 0; i < 100; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect([bar(c), chip(c)]).toEqual([null, null]);
        await c.press(CH);
        expect(dp.send).toHaveBeenCalledTimes(1);
        // Never summarised: the missed 40 only (2026-12-21), never one of the 100 he watched arrive.
        const n = setup();
        n.d.ackAll();
        n.c.refresh(CH);
        for (let i = 0; i < 100; i++) { n.d.arrive(1); n.d.ackAll(); n.c.refresh(CH); }
        expect(chip(n.c)?.text).toBe("40");
        scrollUp(n.c, n.d);
        expect([bar(n.c), chip(n.c)]).toEqual([null, null]);
    });

    it("B7 he leaves and comes back: cleared (the summary and its \"✦ Summary\" go; nothing of a read count stays)", async () => {
        const { c, d } = await seenAndClosed();
        d.ackAll();
        c.refresh(CH);
        expect(chip(c)).toBeNull();
        c.onChannelSelect(OTHER);
        d.arrive(10);
        c.onChannelSelect(CH);
        expect([bar(c), chip(c)]).toEqual([null, null]);
        expect(open(c)).toBeNull();
    });

    it("X1 a reconnect reports 0 unread once: no bar during it, the same offer after; a SEEN summary's \"✦ Summary\" ends at that 0 (A4, rule 4's trade-off); never a dot", async () => {
        const { c, d } = setup();
        expect(chip(c)?.text).toBe("40");
        d.state.count = 0;
        c.refresh(CH);
        expect([bar(c), chip(c)]).toEqual([null, null]);
        d.state.count = undefined;
        c.refresh(CH);
        expect(chip(c)?.text).toBe("40");
        // With a SEEN summary closed: Discord's count reached 0, so its "✦ Summary" is over; the bar that comes back never carries it.
        const s = await seenAndClosed();
        s.d.state.count = 0;
        s.c.refresh(CH);
        expect([bar(s.c), chip(s.c)]).toEqual([null, null]);
        s.d.state.count = undefined;
        s.c.refresh(CH);
        expect([bar(s.c), chip(s.c)]).toEqual([null, null]);
    });

    it("X2 an account switch: nothing of the last account stays; each account sees Discord's own count", () => {
        let acct: string | null = ME;
        const { c, d } = setup({}, { account: vi.fn(() => acct) });
        expect(chip(c)?.text).toBe("40");
        readByHand({ c, d });
        expect(chip(c)).toBeNull();
        acct = "77";
        d.state.ackN = 39;
        c.refresh(CH);
        expect(chip(c)?.text).toBe("40");
        d.ackAll();
        acct = ME;
        c.refresh(CH);
        expect([bar(c), chip(c)]).toEqual([null, null]);
    });

    it("X3 unread messages deleted: the count follows Discord's, down and up", () => {
        const { c, d } = setup();
        expect(chip(c)?.text).toBe("40");
        d.remove(15); // 15 of the unread deleted: Discord's 25, under 30
        expect(chip(c)).toBeNull();
        d.arrive(10);
        expect(chip(c)?.text).toBe("35");
        // Discord's read point moved on 20 (an automatic ack, 2026-12-21): those 20 are kept, Discord's 15 after it.
        d.state.ackN = 59;
        c.refresh(CH);
        expect(chip(c)?.text).toBe("35");
        d.remove(10); // the newest 10 deleted (after Discord's read point): Discord's 5, the kept 20 untouched
        expect(chip(c)).toBeNull();
        d.arrive(10);
        expect(chip(c)?.text).toBe("35");
    });

    it("X4 the bar host missing (the patch not applied): the badge on ✦ while Discord counts; a closed summary shows nothing anywhere", async () => {
        const { c, d, dp } = await seenAndClosed({}, { patchApplied: vi.fn(() => false) });
        c.mount(CH, "chatbutton");
        expect(chip(c)).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "reopen", placed: "none" });
        d.arrive(30);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "30" });
        expect(lastDiag(dp)).toMatchObject({ reason: "patch-not-applied", placed: "chatbutton" });
        d.ackAll();
        c.refresh(CH);
        // Discord's automatic ack reads nothing (2026-12-21): still 30 on ✦; read by hand: gone.
        expect(chip(c)).toMatchObject({ kind: "offer", text: "30" });
        c.leftBottom(CH); c.sighted(CH, id(79));
        expect(chip(c)).toBeNull();
    });

    it("X5 a thread in the side panel (the parent stays selected): Discord's ack keeps the badge; read by hand, it goes", () => {
        const dp = deps({ kindOf: vi.fn(() => "thread" as const) });
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        // SIDEBAR_VIEW_CHANNEL: heard before Discord's ack of the thread.
        c.refresh(THREAD);
        const spark = c.mount(THREAD, "spark");
        expect(chip(c, THREAD)?.text).toBe("40");
        dp.discord.ackAll();
        c.refresh(THREAD);
        expect(chip(c, THREAD)?.text).toBe("40");
        scrollUp(c, dp.discord, THREAD);
        expect([bar(c, THREAD), chip(c, THREAD)]).toEqual([null, null]);
        spark();
    });

    it("X6 the window in the background while 35 arrive: they stay unread and count with the missed 40; focus back (Discord's ack): kept; read by hand: gone", () => {
        const { c, d } = setup();
        d.ackAll();
        c.refresh(CH);
        for (let i = 0; i < 35; i++) { d.arrive(1); c.refresh(CH); }
        expect(chip(c)?.text).toBe("75");
        d.ackAll(); // WINDOW_FOCUS: Discord's automatic ack (the reader is at the bottom)
        c.refresh(CH);
        expect(chip(c)?.text).toBe("75");
        scrollUp(c, d);
        expect([bar(c), chip(c)]).toEqual([null, null]);
    });

    it("X7 Undo / mark unread (the read point moves back): Discord's count covers them again, from the earlier point", () => {
        const t = setup();
        const { c, d } = t;
        readByHand(t);
        expect(chip(c)).toBeNull();
        d.state.ackN = 39;
        c.refresh(CH);
        expect(chip(c)?.text).toBe("40");
        d.state.ackN = 9;
        c.refresh(CH);
        expect(chip(c)?.text).toBe("70");
    });

    it("X8 the summary panel open while Discord marks the chat read: it stays open until ✕; then nothing, no dot", async () => {
        const { c, d } = setup();
        await c.press(CH);
        expect(open(c)?.kind).toBe("done");
        d.ackAll();
        c.refresh(CH);
        for (let i = 0; i < 5; i++) { c.refresh(CH); expect(open(c)?.kind).toBe("done"); }
        c.close(CH);
        expect(open(c)).toBeNull();
        expect([bar(c), chip(c)]).toEqual([null, null]);
    });
});

/**
 * REVIEW of 9a53d39 (2026-12-19), the reviewer's probes as tests. On real
 * Discord a chat with many unread opens at its OLDEST unread message, so the
 * loaded window sits around the read point and new arrivals are not in it.
 * "around" below is that window; "newest" is the old fake window (500).
 */
describe("REVIEW 2026-12-19: Discord's real window, unseen summaries, later bars", () => {
    const chip = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "chatbutton");
    const bar = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "bluebar");
    const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => id(a + i));
    /** A controller whose loaded window is `win` (fixed: around the read point) or Discord's newest 500. */
    function real(o: Parameters<typeof discord>[0], win: "around" | "newest", over: Partial<SummaryDeps> = {}) {
        const d = discord({ ...o, window: 500 });
        const ack = d.state.ackN ?? 0;
        const around = range(Math.max(0, ack - 25), Math.min(d.all.length - 1, ack + 50));
        const dp = deps({ loadedIds: vi.fn(() => win === "around" ? around : d.loadedNow()), ...over }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        return { d, dp, c };
    }
    async function seen(t: { c: ReturnType<typeof createSummaryController>; }) {
        await t.c.press(CH);
        await tick();
        expect(open(t.c)?.kind).toBe("done");
        t.c.close(CH);
    }

    it("P1 140 unread, opened at the oldest unread (window #14-#89): summarised, closed without scrolling, 35 arrive: offer 35; he leaves, 100 more, back: offer 135", async () => {
        const { c, d, dp } = real({ total: 180, ackN: 39 }, "around");
        const um = c.mount(CH, "bluebar");
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(140, false));
        await seen({ c });
        d.arrive(35);
        c.refresh(CH);
        expect(bar(c)).toEqual({ kind: "offer", text: SUMMARY_COPY.barShort, title: SUMMARY_COPY.bar(35, false) });
        c.onChannelSelect(OTHER);
        um();
        d.arrive(100);
        c.onChannelSelect(CH);
        c.mount(CH, "bluebar");
        expect(bar(c)).toEqual({ kind: "offer", text: SUMMARY_COPY.barShort, title: SUMMARY_COPY.bar(135, false) });
        // A press sends exactly those 135.
        await c.press(CH);
        expect(sentIds(dp, 1)).toEqual(range(180, 314));
    });

    it("P2 after a mark the badge is steady while the window moves (scrolled far up, back down): 35, 35, 35", async () => {
        let win: string[] | null = null;
        const d = discord({ total: 80, ackN: 39, window: 500 });
        const dp = deps({ loadedIds: vi.fn(() => win ?? d.loadedNow()) }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        await seen({ c });
        d.arrive(35);
        c.refresh(CH);
        const seq: Array<string | null> = [];
        seq.push(chip(c)?.text ?? null);
        win = range(0, 99);
        c.refresh(CH);
        seq.push(chip(c)?.text ?? null);
        win = null;
        c.refresh(CH);
        seq.push(chip(c)?.text ?? null);
        expect(seq).toEqual(["35", "35", "35"]);
    });

    it.each(["around", "newest"] as const)("P3 (%s window) a seen summary's \"✦ Summary\" ends when Discord reads the chat; a later bar (10, then 210 new) never carries it", async win => {
        const { c, d, dp } = real({}, win);
        c.mount(CH, "bluebar");
        await seen({ c });
        d.ackAll();
        c.refresh(CH);
        expect(bar(c)).toBeNull();
        d.arrive(10);
        c.refresh(CH);
        expect(bar(c)).toBeNull();
        expect(lastDiag(dp)?.reason).not.toBe("reopen");
        d.arrive(200);
        c.refresh(CH);
        expect(bar(c)).toMatchObject({ kind: "offer", title: SUMMARY_COPY.bar(210, false) });
    });

    it("P4 the day's last summary was this one; Discord reads the chat, 100 new later: no old \"✦ Summary\" in the new bar (reason limit)", async () => {
        const { c, d, dp } = real({}, "newest", { send: vi.fn(async () => ({ ok: true, summary: SUMMARY, left: 0 }) as any) });
        c.mount(CH, "bluebar");
        await seen({ c });
        d.ackAll();
        c.refresh(CH);
        d.arrive(100);
        c.refresh(CH);
        expect(bar(c)).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "limit" });
    });

    it("P5 ✕ while it loads, then Discord reads the chat (its bar goes), then the answer lands: ONE dot on ✦ reaches it; opened, the dot goes", async () => {
        const s = slowSend();
        const { c, d, dp } = real({}, "newest", { send: s.send });
        const um = c.mount(CH, "bluebar");
        const p = c.press(CH);
        await tick();
        c.close(CH);
        d.ackAll();
        um(); // Discord removed its bar
        c.refresh(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 3 });
        await p;
        await tick();
        c.mount(CH, "chatbutton");
        expect(chip(c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        expect(lastDiag(dp)).toMatchObject({ reason: "reopen", placed: "chatbutton" });
        await c.press(CH);
        expect(open(c)?.kind).toBe("done");
        expect(s.send).toHaveBeenCalledTimes(1);
        c.close(CH);
        // Seen now, and Discord counts nothing: no dot, nothing in a bar, ever again this visit.
        expect([bar(c), chip(c)]).toEqual([null, null]);
        // Unseen and he leaves: kept (paid for, C4); back while its messages are still new, the dot again, never the same offer.
        const s2 = slowSend();
        const t = real({}, "newest", { send: s2.send });
        const p2 = t.c.press(CH);
        await tick();
        t.c.close(CH);
        s2.answer({ ok: true, summary: SUMMARY, left: 3 });
        await p2;
        expect(chip(t.c)?.kind).toBe("reopen");
        t.c.onChannelSelect(OTHER);
        t.c.onChannelSelect(CH);
        expect(chip(t.c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        expect(t.dp.saved.data).toBeUndefined();
        await t.c.press(CH);
        expect(s2.send).toHaveBeenCalledTimes(1);
        expect(open(t.c)?.kind).toBe("done");
    });

    it("P5b ✕ while it loads, Discord's bar still there: \"✦ Summary\" in the bar, no dot (the bar carries it)", async () => {
        const s = slowSend();
        const { c } = real({}, "newest", { send: s.send });
        c.mount(CH, "bluebar");
        const p = c.press(CH);
        await tick();
        c.close(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 3 });
        await p;
        expect(bar(c)).toEqual({ kind: "reopen", text: SUMMARY_COPY.open, title: SUMMARY_COPY.reopen });
        expect(chip(c)).toBeNull();
    });

    it("P6 getUnreadCount returns undefined or NaN (a Discord update): logged, status.json says error, never no-unread", () => {
        for (const v of [undefined, NaN]) {
            const d = discord({ total: 80, ackN: 39 });
            d.rs.getUnreadCount.mockImplementation(() => v as any);
            const dp = deps({}, d);
            const c = createSummaryController(dp);
            c.onChannelSelect(CH);
            expect(chip(c)).toBeNull();
            expect(lastDiag(dp)).toMatchObject({ reason: "error", error: "TypeError" });
            expect(dp.log.mock.calls.join(" ")).toContain("getUnreadCount returned");
        }
    });

    it.each(["around", "newest"] as const)("P7 (%s window) seen with Discord's read point before the mark, then marked unread further back: the summarised ones are never offered again, also after a restart", async win => {
        const { c, d, dp } = real({ total: 120, ackN: 79 }, win);
        await seen({ c });
        d.state.ackN = 9;
        c.refresh(CH);
        expect(chip(c)).toBeNull();
        const c2 = createSummaryController(deps({ loadBook: vi.fn(() => dp.saved.data), loadedIds: dp.loadedIds }, d));
        c2.onChannelSelect(CH);
        expect(c2.view(CH, "chatbutton")).toBeNull();
    });

    it.each(["around", "newest"] as const)("B5 (%s window) 35 arrive while he is away after a seen summary: offer 35, a press sends those 35; read by hand: gone", async win => {
        const { c, d, dp } = real({}, win);
        await seen({ c });
        d.arrive(35);
        c.refresh(CH);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "35" });
        await c.press(CH);
        expect(sentIds(dp, 1)).toEqual(range(80, 114));
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        d.ackAll();
        c.refresh(CH);
        expect([bar(c), chip(c)]).toEqual([null, null]);
    });

    it.each(["around", "newest"] as const)("B6 (%s window) 100 arrive while he watches (each read at once) after a seen summary: nothing; 29 unread later: nothing; 30: offer 30", async win => {
        const { c, d } = real({}, win);
        await seen({ c });
        d.ackAll();
        c.refresh(CH);
        for (let i = 0; i < 100; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect([bar(c), chip(c)]).toEqual([null, null]);
        d.arrive(29);
        c.refresh(CH);
        expect(chip(c)).toBeNull();
        d.arrive(1);
        c.refresh(CH);
        expect(chip(c)?.text).toBe("30");
    });

    it.each(["around", "newest"] as const)("X3 (%s window) after a mark, 35 arrive and 10 of them are deleted: Discord's 25, no offer; never below 0 when summarised ones go too", async win => {
        const { c, d } = real({}, win);
        await seen({ c });
        d.arrive(35);
        expect(chip(c)?.text).toBe("35");
        d.remove(10);
        expect(chip(c)).toBeNull();
        d.remove(40); // the 25 new and 15 summarised ones deleted
        expect(chip(c)).toBeNull();
        d.arrive(30);
        expect(chip(c)).toBeNull(); // bias to silence: 15 summarised ones went, so Discord's count is 55 against 40 at the mark
        d.arrive(15);
        expect(chip(c)?.text).toBe("30");
    });

    it.each(["around", "newest"] as const)("X4 (%s window) the bar host missing: after a seen summary, 30 new: the badge 30", async win => {
        const { c, d } = real({}, win, { patchApplied: vi.fn(() => false) });
        c.mount(CH, "chatbutton");
        await seen({ c });
        expect(chip(c)).toBeNull();
        d.arrive(30);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "30" });
    });

    it("a free tap with the window around the read point: 30 newer unread bring the plan offer back", () => {
        const { c, d } = real({}, "around", { paid: vi.fn(() => false) });
        void c.press(CH);
        expect(chip(c)).toBeNull();
        d.arrive(29);
        expect(chip(c)).toBeNull();
        d.arrive(1);
        expect(chip(c)).toMatchObject({ kind: "free", text: "30" });
    });

    it("the base is stored with the mark and read back; a malformed, stale, zero or five-field (test build, maybe an estimate) base is left out", () => {
        const b = parseDoneBook({ v: 1, marks: [[CH, id(79)], [OTHER, id(5)]], bases: [[CH, id(79), id(39), 40], [OTHER, id(4), null, 3], ["x", id(1), null, 1], [CH, id(79), "bad", 1]] });
        expect([...b.bases]).toEqual([[CH, { mark: id(79), ack: id(39), count: 40 }]]);
        expect(serializeDoneBook(b)).toEqual({ v: 1, marks: [[CH, id(79)], [OTHER, id(5)]], bases: [[CH, id(79), id(39), 40]] });
        expect([...parseDoneBook({ v: 1, marks: [[CH, id(79)]], bases: [[CH, id(79), id(39), 40, true]] }).bases]).toEqual([]);
        expect([...parseDoneBook({ v: 1, marks: [[CH, id(79)]], bases: [[CH, id(79), id(39), 40, false]] }).bases]).toEqual([]);
        expect([...parseDoneBook({ v: 1, marks: [[CH, id(79)]], bases: [[CH, id(79), id(39), 0]] }).bases]).toEqual([]);
        // An older book without bases still reads.
        expect([...parseDoneBook({ v: 1, marks: [[CH, id(79)]] }).bases]).toEqual([]);
    });
});

/**
 * RE-REVIEW of 0eecced (2026-12-19), the reviewer's probes A1-A7 as tests.
 * The rule that never breaks: an offer may come late or not at all, but it
 * NEVER counts a message already summarised. So the base (the messages from
 * Discord's read point to the mark) is what the summary's fetch saw when it
 * reached the read point, else Discord's own count only when exact and above
 * 0; never an estimate ("34+" for 140 is the NORMAL case) and never a 0.
 */
describe("RE-REVIEW 2026-12-19: a base never lets a summarised message be offered again", () => {
    const chip = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "chatbutton");
    const bar = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "bluebar");
    const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => id(a + i));
    /** The real window: opened at the oldest unread (#14-#89), new arrivals not in it. */
    const around = () => vi.fn(() => range(14, 89));
    /** A summary pressed in the bar, drawn (seen) and closed. */
    async function seenClosed(d: ReturnType<typeof discord>, over: Partial<SummaryDeps> = {}) {
        const dp = deps({ loadedIds: around(), ...over }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        c.mount(CH, "bluebar");
        await c.press(CH);
        await tick();
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        return { c, dp };
    }
    /** Discord restarted: a new controller with the stored book. */
    function restart(dp: ReturnType<typeof deps>, over: Partial<SummaryDeps> = {}) {
        const c = createSummaryController({ ...dp, loadBook: vi.fn(() => dp.saved.data), ...over } as SummaryDeps);
        c.onChannelSelect(CH);
        c.mount(CH, "bluebar");
        return c;
    }

    it("A1 Discord's count is an estimate (50+ for 140) when the summary is made, exact (140) later: nothing offered, not after a restart; 35 new: 35", async () => {
        const d = discord({ total: 180, ackN: 39, count: 50, estimated: true });
        const { c, dp } = await seenClosed(d);
        d.state.count = undefined;
        d.state.estimated = false;
        c.refresh(CH);
        expect(bar(c)).toMatchObject({ kind: "reopen" });
        expect(chip(c)).toBeNull();
        expect(lastDiag(dp)).toMatchObject({ reason: "reopen", unread: 0 });
        await c.press(CH);
        expect(dp.send).toHaveBeenCalledTimes(1);
        const c2 = restart(dp);
        expect([c2.view(CH, "bluebar"), c2.view(CH, "chatbutton")]).toEqual([null, null]);
        expect(lastDiag(dp)?.reason).toBe("summarized");
        d.arrive(35);
        c2.refresh(CH);
        expect(c2.view(CH, "bluebar")).toEqual({ kind: "offer", text: SUMMARY_COPY.barShort, title: SUMMARY_COPY.bar(35, false) });
        // The fetch reached the read point: exactly the 140 it saw, never Discord's 50+.
        expect(dp.saved.data.bases).toEqual([[CH, id(179), id(39), 140]]);
    });

    it("an estimate after the mark is never more than the loaded messages after the mark prove, shown with +", async () => {
        let win: string[] | null = null;
        const d = discord({ total: 180, ackN: 39 });
        const { c } = await seenClosed(d, { loadedIds: vi.fn(() => win ?? range(14, 89)) });
        d.arrive(40); // 180 unread in truth, 40 of them new
        d.state.estimated = true;
        d.state.count = 150; // Discord's estimate, low
        c.refresh(CH);
        expect([bar(c)?.kind, chip(c)]).toEqual(["reopen", null]);
        d.state.count = 175;
        c.refresh(CH);
        // None of the new ones loaded: nothing proves them, so nothing yet (late, never wrong).
        expect(bar(c)?.kind).toBe("reopen");
        win = range(150, 211); // 32 of the new ones loaded
        c.refresh(CH);
        expect(bar(c)).toEqual({ kind: "offer", text: SUMMARY_COPY.barShort, title: SUMMARY_COPY.bar(32, true) });
        win = range(150, 219); // all 40 loaded: the estimate (175 less 140) is the lower one
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(35, true));
        d.state.count = undefined;
        d.state.estimated = false;
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(40, false));
    });

    it("A5 Discord reports 0 (a reconnect) right after the fetch: the base is still the 140 the fetch saw; nothing re-offered, not after a restart", async () => {
        const d = discord({ total: 180, ackN: 39 });
        const orig = d.fetchPage.getMockImplementation()!;
        let zero = false;
        d.rs.getUnreadCount.mockImplementation(() => zero ? 0 : d.unreadCount());
        d.fetchPage.mockImplementation(async (ch: string, b: string | undefined) => { const r = await orig(ch, b); zero = true; return r; });
        const dp = deps({ loadedIds: around() }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        c.mount(CH, "bluebar");
        await c.press(CH);
        await tick();
        zero = false;
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        c.refresh(CH);
        expect(bar(c)?.kind).not.toBe("offer");
        expect(chip(c)).toBeNull();
        const c2 = restart(dp);
        expect([c2.view(CH, "bluebar"), c2.view(CH, "chatbutton")]).toEqual([null, null]);
        d.arrive(35);
        c2.refresh(CH);
        expect(c2.view(CH, "bluebar")?.title).toBe(SUMMARY_COPY.bar(35, false));
        expect(dp.saved.data.bases).toEqual([[CH, id(179), id(39), 140]]);
    });

    it("a fetch over 400 with Discord's count exact (560): that count is the base; nothing re-offered; 35 new: 35", async () => {
        const d = discord({ total: 600, ackN: 39 });
        const { c, dp } = await seenClosed(d);
        expect(sentIds(dp)).toHaveLength(SUMMARY_MAX_MESSAGES);
        expect(restart(dp).view(CH, "bluebar")).toBeNull();
        d.arrive(35);
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(35, false));
        expect(dp.saved.data.bases).toEqual([[CH, id(599), id(39), 560]]);
    });

    it("a fetch over 400 with Discord's count an estimate: no base; the loaded window counts (silent while the new ones are not loaded, exact once they are)", async () => {
        let win: string[] | null = null;
        const d = discord({ total: 600, ackN: 39, count: 100, estimated: true });
        const { c, dp } = await seenClosed(d, { loadedIds: vi.fn(() => win ?? range(14, 89)) });
        d.state.count = undefined;
        d.state.estimated = false;
        d.arrive(40);
        c.refresh(CH);
        expect(bar(c)?.kind).not.toBe("offer");
        expect(restart(dp, { loadedIds: vi.fn(() => range(14, 89)) }).view(CH, "bluebar")).toBeNull();
        win = range(560, 639); // he scrolled to the bottom: the 40 new are loaded
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(40, false));
        expect(dp.saved.data.bases).toBeUndefined();
    });

    it("A3 a restart while Discord's count is an estimate: silent (late, never wrong); exact: the 135 new", async () => {
        const d = discord({ total: 180, ackN: 39 });
        const { dp } = await seenClosed(d);
        d.arrive(135);
        d.state.count = 25;
        d.state.estimated = true;
        const c2 = restart(dp);
        expect([c2.view(CH, "bluebar"), c2.view(CH, "chatbutton")]).toEqual([null, null]);
        d.state.count = 170; // still an estimate, above the base: proves nothing (the new ones are not loaded)
        c2.refresh(CH);
        expect([c2.view(CH, "bluebar"), c2.view(CH, "chatbutton")]).toEqual([null, null]);
        d.state.count = undefined;
        d.state.estimated = false;
        c2.refresh(CH);
        expect(c2.view(CH, "bluebar")?.title).toBe(SUMMARY_COPY.bar(135, false));
    });

    it("A2 5 summarised messages deleted, then 30 new: 25 counted, so silent (late, never wrong); 5 more: an offer of 30", async () => {
        const d = discord({ total: 180, ackN: 39 });
        const { c } = await seenClosed(d);
        d.all.splice(100, 5);
        d.arrive(30);
        c.refresh(CH);
        expect(bar(c)?.kind).not.toBe("offer");
        d.arrive(5);
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(30, false));
    });

    it("a second summary on top of the first (Discord's read point unchanged): its base adds the first one's; nothing of either re-offered", async () => {
        const d = discord({ total: 180, ackN: 39, count: 50, estimated: true });
        const { c, dp } = await seenClosed(d);
        d.state.count = undefined;
        d.state.estimated = false;
        d.arrive(60);
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(60, false));
        await c.press(CH);
        await tick();
        expect(sentIds(dp, 1)).toEqual(range(180, 239));
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        expect(dp.saved.data.bases).toEqual([[CH, id(239), id(39), 200]]);
        expect(restart(dp).view(CH, "bluebar")).toBeNull();
    });

    it("A4 a reconnect reports 0 once with a SEEN summary closed: its \"✦ Summary\" ends there (the trade-off kept); new messages still come as an offer", async () => {
        const d = discord({ total: 180, ackN: 39 });
        const { c } = await seenClosed(d);
        expect(bar(c)?.kind).toBe("reopen");
        d.state.count = 0;
        c.refresh(CH);
        d.state.count = undefined;
        c.refresh(CH);
        expect([bar(c), chip(c)]).toEqual([null, null]);
        d.arrive(35);
        c.refresh(CH);
        expect(bar(c)?.title).toBe(SUMMARY_COPY.bar(35, false));
    });

    it("A6 a paid summary not seen yet, then 40 new: it comes first (the dot, \"✦ Summary\"); a press opens it, never a new one; seen: the offer for the 40", async () => {
        const s = slowSend();
        const d = discord({ total: 180, ackN: 39 });
        const dp = deps({ loadedIds: around(), send: s.send }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        const p = c.press(CH);
        await tick();
        c.close(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 3 });
        await p;
        await tick();
        expect(chip(c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        d.arrive(40);
        c.refresh(CH);
        expect(chip(c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        const um = c.mount(CH, "bluebar");
        expect(bar(c)).toEqual({ kind: "reopen", text: SUMMARY_COPY.open, title: SUMMARY_COPY.reopen });
        expect(lastDiag(dp)?.reason).toBe("reopen");
        um();
        await c.press(CH);
        expect(s.send).toHaveBeenCalledTimes(1);
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "40" });
        const p2 = c.press(CH);
        await tick();
        expect(sentIds(dp, 1)).toEqual(range(180, 219));
        s.answer({ ok: true, summary: SUMMARY, left: 2 });
        await p2;
    });

    it("C3 Discord's estimate HIGHER than the truth (175+ for 140, nothing new): no phantom offer; exact again: nothing", async () => {
        const d = discord({ total: 180, ackN: 39 });
        const { c, dp } = await seenClosed(d);
        d.state.count = 175;
        d.state.estimated = true;
        c.refresh(CH);
        expect(bar(c)?.kind).toBe("reopen");
        expect(chip(c)).toBeNull();
        expect(lastDiag(dp)?.unread).toBe(0);
        // The same with the newest window loaded (no message after the mark exists): nothing.
        const t = discord({ total: 180, ackN: 39 });
        const u = await seenClosed(t, { loadedIds: vi.fn(() => t.loadedNow()) });
        t.state.count = 175;
        t.state.estimated = true;
        u.c.refresh(CH);
        expect(bar(u.c)?.kind).toBe("reopen");
        d.state.count = undefined;
        d.state.estimated = false;
        c.refresh(CH);
        expect(bar(c)?.kind).toBe("reopen");
    });

    it("C4 a paid summary not seen yet (✕ while it loaded) survives leaving: back with 500 new, the dot; a press opens it (never paid twice); then the 500", async () => {
        const s = slowSend();
        const d = discord({ total: 180, ackN: 39 });
        const dp = deps({ loadedIds: around(), send: s.send }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        const um = c.mount(CH, "chatbutton");
        const p = c.press(CH);
        await tick();
        c.close(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 3 });
        await p;
        await tick();
        d.arrive(500);
        c.refresh(CH);
        expect(chip(c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        c.onChannelSelect(OTHER);
        um();
        c.onChannelSelect(CH);
        c.mount(CH, "chatbutton");
        expect(open(c)).toBeNull();
        expect(chip(c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        await c.press(CH);
        expect(s.send).toHaveBeenCalledTimes(1);
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "500" });
        // Seen: leaving now ends it for good.
        c.onChannelSelect(OTHER);
        c.onChannelSelect(CH);
        expect(chip(c)).toMatchObject({ kind: "offer", text: "500" });
    });

    it("C4 the kept summary never gets stuck: it ends on Mark As Read, an account switch, or a return after its messages were read", async () => {
        async function keptAway(over: Partial<SummaryDeps> = {}) {
            const s = slowSend();
            const d = discord({ total: 180, ackN: 39 });
            const dp = deps({ loadedIds: around(), send: s.send, ...over }, d);
            const c = createSummaryController(dp);
            c.onChannelSelect(CH);
            const p = c.press(CH);
            await tick();
            c.close(CH);
            c.onChannelSelect(OTHER);
            s.answer({ ok: true, summary: SUMMARY, left: 3 });
            await p;
            await tick();
            return { c, d, dp, s };
        }
        // The answer landed while he was away (✕ first): kept, the dot on return.
        const a = await keptAway();
        a.c.onChannelSelect(CH);
        expect([open(a.c), chip(a.c)]).toEqual([null, { kind: "reopen", text: "", title: SUMMARY_COPY.reopen }]);
        // Read elsewhere while away (another device's MESSAGE_ACK): dropped on return; nothing offered (Discord counts nothing).
        const b = await keptAway();
        b.d.ackAll();
        b.c.refresh(CH, "elsewhere");
        b.c.onChannelSelect(CH);
        expect([open(b.c), chip(b.c)]).toEqual([null, null]);
        // Read elsewhere, then 40 new: dropped; the offer is for Discord's own 40.
        const b2 = await keptAway();
        b2.d.ackAll();
        b2.c.refresh(CH, "elsewhere");
        b2.d.arrive(40);
        b2.c.onChannelSelect(CH);
        expect(chip(b2.c)).toMatchObject({ kind: "offer", text: "40" });
        // Mark As Read while away: gone.
        const m = await keptAway();
        m.c.markedRead(CH);
        m.d.ackAll();
        m.c.onChannelSelect(CH);
        expect([open(m.c), chip(m.c)]).toEqual([null, null]);
        // An account switch: gone, also back on the first account (the summary's messages are offered by Discord's count again: never seen, never done).
        let acct: string | null = ME;
        const x = await keptAway({ account: vi.fn(() => acct) });
        acct = "77";
        x.c.onChannelSelect(CH);
        expect(chip(x.c)?.kind).not.toBe("reopen");
        acct = ME;
        x.c.refresh(CH);
        expect(chip(x.c)?.kind).not.toBe("reopen");
    });

    it("A7 a paid summary not seen yet: Discord reads the chat, the dot stays; another account: gone, also back on the first", async () => {
        const s = slowSend();
        let acct: string | null = ME;
        const d = discord({ total: 180, ackN: 39 });
        const dp = deps({ loadedIds: around(), send: s.send, account: vi.fn(() => acct) }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        const p = c.press(CH);
        await tick();
        c.close(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 3 });
        await p;
        await tick();
        d.ackAll();
        c.refresh(CH);
        expect(chip(c)).toEqual({ kind: "reopen", text: "", title: SUMMARY_COPY.reopen });
        acct = "77";
        c.refresh(CH);
        expect(chip(c)).toBeNull();
        acct = ME;
        c.refresh(CH);
        expect(chip(c)).toBeNull();
    });
});

describe("THE MISSED MESSAGES (owner, 2026-12-21: Discord's automatic ack on open never takes the offer away)", () => {
    const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => id(a + i));
    const chip = (c: ReturnType<typeof createSummaryController>, ch = CH) => c.view(ch, "chatbutton");
    /** A controller with the decisions recorded; Discord has `total` messages, read up to `ackN`. */
    function rig(o: Parameters<typeof discord>[0] = {}, over: Partial<SummaryDeps> = {}) {
        const d = discord(o);
        const decisions: SummaryDecision[] = [];
        const dp = deps({ decision: vi.fn((r: SummaryDecision) => { decisions.push(JSON.parse(JSON.stringify(r))); }), ...over }, d);
        const c = createSummaryController(dp);
        return { d, dp, c, decisions };
    }
    const events = (list: SummaryDecision[], event: SummaryDecision["event"]) => list.filter(r => r.event === event);
    /** Discord's automatic ack of the open chat (the chat landed at the bottom, window focused), heard as Subline hears it. */
    const autoAck = (t: { c: ReturnType<typeof createSummaryController>; d: ReturnType<typeof discord>; }, ch = CH) => { t.d.ackAll(); t.c.refresh(ch); };

    /* ---------------------------------------------------- pure parts -- */

    it("advanceMissed, case by case: same, kept (automatic ack), moved back, read elsewhere, restored and moved", () => {
        const look = (ack: number | null, count: number, more = false) => ({ ack: ack === null ? null : id(ack), count, more, top: id(99) });
        const m0 = advanceMissed(undefined, look(39, 60), "auto");
        expect(m0).toEqual({ next: { ack: id(39), kept: 0, from: id(39), last: 60, keptMore: false, lastMore: false }, step: "new" });
        expect(advanceMissed(m0.next, look(39, 65), "auto")).toMatchObject({ next: { kept: 0, last: 65 }, step: "same" });
        const k = advanceMissed(m0.next, look(99, 0), "auto");
        expect(k).toEqual({ next: { ack: id(39), kept: 60, from: id(99), last: 0, keptMore: false, lastMore: false }, step: "kept" });
        // A partial automatic ack: only what Discord no longer counts is kept (never counted twice).
        expect(advanceMissed(m0.next, look(79, 20), "auto").next).toMatchObject({ kept: 40, last: 20 });
        // An estimate kept stays marked.
        expect(advanceMissed(advanceMissed(undefined, look(39, 50, true), "auto").next, look(99, 0), "auto").next).toMatchObject({ kept: 50, keptMore: true });
        expect(advanceMissed(k.next, look(19, 80), "auto")).toMatchObject({ next: { ack: id(19), kept: 0, last: 80 }, step: "moved-back" });
        expect(advanceMissed(k.next, look(120, 0), "elsewhere")).toMatchObject({ next: { ack: id(120), kept: 0 }, step: "read-elsewhere" });
        expect(advanceMissed(k.next, look(120, 0), "restored")).toMatchObject({ next: { ack: id(120), kept: 0 }, step: "restored-moved" });
        expect(advanceMissed(k.next, look(99, 7), "restored")).toMatchObject({ next: { kept: 60, last: 7 }, step: "same" });
        expect(missedUnread(k.next, id(99), CH, GUILD)).toMatchObject({ ackId: id(39), count: 60, more: false, source: "kept" });
        expect(missedUnread(m0.next, id(99), CH, GUILD)).toMatchObject({ ackId: id(39), count: 60, source: "discord", exact: true });
        expect(missedUnread(advanceMissed(undefined, look(39, 0), "auto").next, null, CH, GUILD)).toBeNull();
    });

    it("WORST CASE (property): 20,000 random sequences of arrivals (watched or not), automatic acks, reads elsewhere and moves back: the missed count never exceeds the messages Discord ever counted unread after the reader's read point, and never one twice", () => {
        let seed = 7;
        const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
        for (let run = 0; run < 20_000; run++) {
            let newest = 100, ack = 100 - rnd(50);
            const unreadSeen = new Set<number>(); // messages Discord counted unread at some look, after the reader's read point
            const look = () => ({ ack: id(ack), count: newest - ack, more: false, top: id(newest) });
            let m = advanceMissed(undefined, look(), "auto").next;
            for (let n = ack + 1; n <= newest; n++) unreadSeen.add(n);
            for (let step = 0; step < 12; step++) {
                const op = rnd(5);
                if (op === 0) { const k = 1 + rnd(20); newest += k; } // unwatched arrivals: Discord counts them
                else if (op === 1) { newest += 1; ack = newest; } // watched: Discord acks inside its MESSAGE_CREATE
                else if (op === 2) ack = newest; // an automatic ack
                else if (op === 3) ack = Math.max(Number(m.ack === null ? 0 : BigInt(m.ack) - 1_000_000n), ack - rnd(10)); // move back (never before the reader's point)
                else ack = Math.min(newest, ack + rnd(10)); // a partial automatic ack
                const kind: LookKind = "auto";
                const before = m;
                m = advanceMissed(m, look(), kind).next;
                if (m.ack !== before.ack) { unreadSeen.clear(); }
                for (let n = ack + 1; n <= newest; n++) if (BigInt(id(n)) > BigInt(m.ack ?? "0")) unreadSeen.add(n);
                const u = missedUnread(m, id(newest), CH, GUILD);
                expect(u?.count ?? 0).toBeLessThanOrEqual(unreadSeen.size);
                expect(u?.count ?? 0).toBeLessThanOrEqual(newest - Number(BigInt(m.ack ?? id(0)) - 1_000_000n));
            }
        }
    });

    it("reachesFirstMissed: the read point's message or the oldest loaded after it when the window proves it; an older one (a reply jump, a pin): no; not provable: no", () => {
        const loaded = range(30, 79);
        expect(reachesFirstMissed(id(39), id(39), loaded, false)).toBe(true);
        expect(reachesFirstMissed(id(39), id(12), loaded, false)).toBe(false);
        expect(reachesFirstMissed(id(39), id(38), loaded, false)).toBe(false);
        expect(reachesFirstMissed(id(39), id(40), loaded, false)).toBe(true);
        expect(reachesFirstMissed(id(39), id(41), loaded, false)).toBe(false);
        expect(reachesFirstMissed(id(39), id(70), loaded, false)).toBe(false);
        // The window starts after the read point: the oldest loaded may not be the first missed.
        expect(reachesFirstMissed(id(39), id(50), range(50, 99), false)).toBe(false);
        // Nothing read in the channel: only when the window starts the channel.
        expect(reachesFirstMissed(null, id(0), range(0, 9), true)).toBe(true);
        expect(reachesFirstMissed(null, id(0), range(0, 9), false)).toBe(false);
        expect(reachesFirstMissed(id(39), "junk", loaded, true)).toBe(false);
    });

    it("the kept counts in the done book: round trip; malformed entries left out; the newest 500 kept", () => {
        const b = emptyDoneBook();
        b.missed.set(CH, { ack: id(39), kept: 60, from: id(99), last: 5, keptMore: true, lastMore: true });
        b.missed.set(OTHER, { ack: null, kept: 0, from: id(9), last: 0, keptMore: false, lastMore: false });
        const stored = serializeDoneBook(b);
        expect(stored.missed).toEqual([[CH, id(39), 60, id(99), 1]]);
        expect([...parseDoneBook(JSON.parse(JSON.stringify(stored))).missed]).toEqual([[CH, { ack: id(39), kept: 60, from: id(99), last: 0, keptMore: true, lastMore: false }]]);
        const junk = parseDoneBook({ v: 1, marks: [], missed: [[CH, id(39), 60, id(99)], [CH, id(99), 60, id(39), 0], ["x", null, 3, null, 0], [CH, null, -1, null, 0], [OTHER, null, 4, id(5), 2], [THREAD, null, 4, id(5), 0]] });
        expect([...junk.missed.keys()]).toEqual([THREAD]);
        const many = { v: 1, marks: [], missed: Array.from({ length: 600 }, (_, i) => [String(5000 + i), null, 1, null, 0]) };
        const back = parseDoneBook(many);
        expect(back.missed.size).toBe(SUMMARY_DONE_CAP);
        expect(back.missed.has("5000")).toBe(false);
        expect(back.missed.has("5599")).toBe(true);
    });

    /* ---------------------------------------------- the approved rule -- */

    it("RULE 1: opening a chat with 60 unread: the read point and the count from BEFORE Discord's ack; the offer on ✦ says \"✦ Summarize 60 missed messages\"", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        expect(chip(t.c)).toEqual({ kind: "offer", text: "60", title: "✦ Summarize 60 missed messages" });
        expect(events(t.decisions, "snapshot")).toEqual([{ event: "snapshot", kind: "text", count: 60, estimated: false, source: "discord", ackedBefore: false }]);
    });

    it("RULE 1 WORST CASE: Discord acks before any listener runs (an app, forum or media channel: its CHANNEL_SELECT handler acks): the count kept while the chat was not open is the snapshot", () => {
        const t = rig({ total: 100, ackN: 39 }, { kindOf: vi.fn(() => "other" as const) });
        t.c.onChannelSelect(OTHER);
        // MESSAGE_CREATE in the chat while the reader is elsewhere: its read point and count are remembered.
        t.c.refresh(CH);
        t.d.ackAll(); // Discord's ack lands inside the open itself
        t.c.onChannelSelect(CH);
        expect(chip(t.c)?.text).toBe("60");
        expect(events(t.decisions, "snapshot").at(-1)).toMatchObject({ count: 60, source: "memory", ackedBefore: true });
        // Nothing heard before (no event this session, no stored count): no offer. Late, never wrong.
        const u = rig({ total: 100, ackN: 39 });
        u.d.ackAll();
        u.c.onChannelSelect(CH);
        expect(chip(u.c)).toBeNull();
        expect(events(u.decisions, "snapshot")).toEqual([{ event: "snapshot", kind: "text", count: 0, estimated: false, source: "discord", ackedBefore: false }]);
        // A voice join acks the voice chat's text in its own handler (VOICE_CHANNEL_SELECT, heard as "auto"): kept too.
        const v = rig({ total: 100, ackN: 39 });
        v.c.onChannelSelect(OTHER);
        v.c.refresh(CH);
        v.d.ackAll();
        v.c.refresh(CH, "auto");
        v.c.onChannelSelect(CH);
        expect(chip(v.c)?.text).toBe("60");
    });

    it("READ ON ANOTHER DEVICE, NOT HEARD (a full reconnect after sleep: CONNECTION_OPEN moves the read point): no offer for what the reader read on the phone", () => {
        // A text chat: Discord's CHANNEL_SELECT handler never acks it, so a move found at the open was a read elsewhere.
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(OTHER);
        t.c.refresh(CH); // a message before the laptop slept: read point and count remembered
        t.d.ackAll(); // read on the phone; the desktop hears it only through the reconnect
        t.c.onChannelSelect(CH);
        expect(chip(t.c)).toBeNull();
        expect(events(t.decisions, "snapshot").at(-1)).toMatchObject({ count: 0, ackedBefore: false });
        // The same with a message arriving after the reconnect (MESSAGE_CREATE, a plain look): a read, not kept.
        const u = rig({ total: 100, ackN: 39 });
        u.c.onChannelSelect(OTHER);
        u.c.refresh(CH);
        u.d.ackAll();
        u.d.arrive(1);
        u.c.refresh(CH);
        expect(events(u.decisions, "ack-kept")).toEqual([]);
        u.c.onChannelSelect(CH);
        expect(chip(u.c)).toBeNull();
        // A kept count is dropped the same way (read on the phone after leaving it unread here).
        const w = rig({ total: 100, ackN: 39 });
        w.c.onChannelSelect(CH);
        autoAck(w);
        w.c.onChannelSelect(OTHER);
        w.d.arrive(5); w.d.ackAll(); // 5 more come, all read on the phone
        w.c.onChannelSelect(CH);
        expect(chip(w.c)).toBeNull();
        expect(events(w.decisions, "reset").at(-1)).toMatchObject({ why: "read-elsewhere", dropped: 60 });
    });

    it("RULE 2 (the field defect, 0.2.18): Discord marks the chat read on open: the offer STAYS (badge on ✦ once Discord's bar is gone)", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        const unbar = t.c.mount(CH, "bluebar");
        t.c.mount(CH, "chatbutton");
        expect(t.c.view(CH, "bluebar")).toMatchObject({ kind: "offer", text: SUMMARY_COPY.barShort });
        autoAck(t);
        unbar(); // Discord removes its bar with its count
        for (let i = 0; i < 20; i++) { t.c.refresh(CH); expect(chip(t.c)).toEqual({ kind: "offer", text: "60", title: "✦ Summarize 60 missed messages" }); }
        expect(events(t.decisions, "ack-kept")).toEqual([{ event: "ack-kept", kind: "text", kept: 60, added: 60, estimated: false }]);
        expect(lastDiag(t.dp)).toMatchObject({ unread: 60, source: "kept", placed: "chatbutton", reason: "bluebar-absent" });
    });

    it("RULE 3: the reader scrolls up to the first missed message (Discord already at the newest): the offer goes; a later message on screen does nothing", () => {
        const t = rig({ total: 100, ackN: 39, window: 50 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.c.leftBottom(CH); // he scrolls up
        t.c.sighted(CH, id(80));
        expect(chip(t.c)?.text).toBe("60");
        // The window (#50-#99) does not hold the read point: #50 may not be the first missed.
        t.c.sighted(CH, id(50));
        expect(chip(t.c)?.text).toBe("60");
        // Scrolling up loads more: #40 is proven the first missed (#39, the read point, is loaded).
        t.d.state.window = 70;
        t.c.sighted(CH, id(40));
        expect(chip(t.c)).toBeNull();
        expect(events(t.decisions, "first-seen")).toEqual([{ event: "first-seen", kind: "text", count: 60 }]);
        expect(events(t.decisions, "reset").at(-1)).toEqual({ event: "reset", kind: "text", why: "read-by-hand", dropped: 60 });
        // The old defect stays fixed: nothing comes back, however often it is drawn or refreshed.
        for (let i = 0; i < 10; i++) { t.c.refresh(CH); expect(chip(t.c)).toBeNull(); }
    });

    it("RULE 3 (Discord opens at the first unread: threads, its first-unread experiment): first missed on screen, then down to the newest: read by hand; seen but never reaching the newest: stays", () => {
        const t = rig({ total: 100, ackN: 39, window: 100 });
        t.c.onChannelSelect(CH);
        t.c.leftBottom(CH); // Discord opened it at the first unread: away from the newest
        t.c.sighted(CH, id(40));
        expect(chip(t.c)?.text).toBe("60"); // not at the bottom yet: Discord still counts 60
        autoAck(t); // he read down to the newest
        expect(chip(t.c)).toBeNull();
        const u = rig({ total: 100, ackN: 39, window: 100 });
        u.c.onChannelSelect(CH);
        u.c.leftBottom(CH);
        u.c.sighted(CH, id(40));
        u.d.state.ackN = 59; u.c.refresh(CH); // Discord acks part of the way only
        expect(chip(u.c)?.text).toBe("60");
        // A new visit forgets what the last one saw.
        u.c.onChannelSelect(OTHER);
        u.c.onChannelSelect(CH);
        autoAck(u);
        expect(chip(u.c)?.text).toBe("60");
    });

    it("RULE 4: Summarize after Discord's ack: the summary covers the reader's read point to the newest (#40-#99); seen, the offer goes", async () => {
        const t = rig({ total: 100, ackN: 39, window: 200 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        await t.c.press(CH);
        expect(sentIds(t.dp)).toEqual(range(40, 99));
        expect(open(t.c)?.kind).toBe("done");
        t.c.close(CH);
        expect(chip(t.c)).toBeNull();
        expect(events(t.decisions, "tap")).toEqual([{ event: "tap", kind: "text", button: "offer", count: 60, estimated: false }]);
        expect(events(t.decisions, "result")).toEqual([{ event: "result", kind: "text", outcome: "summary", count: 60, covered: 60, complete: true }]);
        expect(events(t.decisions, "reset").at(-1)).toMatchObject({ why: "summary-seen", dropped: 60 });
    });

    it("RULE 5: leave and come back with nothing new: no offer (after a summary, after reading by hand); summarised messages never again", async () => {
        const a = rig({ total: 100, ackN: 39, window: 200 });
        a.c.onChannelSelect(CH);
        autoAck(a);
        await a.c.press(CH);
        open(a.c);
        a.c.close(CH);
        a.c.onChannelSelect(OTHER);
        a.c.onChannelSelect(CH);
        expect(chip(a.c)).toBeNull();
        a.d.arrive(35);
        a.c.onChannelSelect(OTHER);
        a.c.onChannelSelect(CH);
        expect(chip(a.c)?.text).toBe("35");
        const b = rig({ total: 100, ackN: 39, window: 200 });
        b.c.onChannelSelect(CH);
        readByHand(b);
        b.c.onChannelSelect(OTHER);
        b.c.onChannelSelect(CH);
        expect(chip(b.c)).toBeNull();
    });

    it("RULE 6: leave without reading, 35 more come (heard while away): the offer covers the old 60 and the new 35; the summary all 95", async () => {
        const t = rig({ total: 100, ackN: 39, window: 200 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.c.onChannelSelect(OTHER);
        for (let i = 0; i < 35; i++) { t.d.arrive(1); t.c.refresh(CH); } // MESSAGE_CREATE while away
        t.c.onChannelSelect(CH);
        expect(chip(t.c)?.text).toBe("95");
        autoAck(t);
        expect(chip(t.c)?.text).toBe("95");
        await t.c.press(CH);
        expect(sentIds(t.dp)).toEqual(range(40, 134));
        // Left with nothing new: still the old ones (leaving is not reading).
        const u = rig({ total: 100, ackN: 39 });
        u.c.onChannelSelect(CH);
        autoAck(u);
        u.c.onChannelSelect(OTHER);
        u.c.onChannelSelect(CH);
        expect(chip(u.c)?.text).toBe("60");
    });

    it("RULE 7: restart Discord: the kept count is stored with the done book and comes back; moved meanwhile (another device read it): Discord's own", () => {
        const store = new Map<string, unknown>();
        const persist = { loadBook: vi.fn((a: string) => store.get(a)), saveBook: vi.fn((a: string, data: unknown) => { store.set(a, JSON.parse(JSON.stringify(data))); }) };
        const t = rig({ total: 100, ackN: 39 }, persist);
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.c.onChannelSelect(OTHER); // leaving saves it with Discord's latest read point
        expect((store.get(ME) as any).missed).toEqual([[CH, id(39), 60, id(99), 0]]);
        // A new start, Discord's read point as it was: the 60 again, plus what came since.
        const d2 = discord({ total: 110, ackN: 99 });
        const c2 = createSummaryController(deps(persist, d2));
        c2.onChannelSelect(CH);
        expect(chip(c2)?.text).toBe("70");
        // A new start after another device read it (Discord's read point moved on): Discord's own count.
        const decisions: SummaryDecision[] = [];
        const d3 = discord({ total: 110, ackN: 105 });
        const c3 = createSummaryController(deps({ ...persist, decision: vi.fn((r: SummaryDecision) => { decisions.push(r); }) }, d3));
        c3.onChannelSelect(CH);
        expect(chip(c3)).toBeNull();
        expect(events(decisions, "reset")).toEqual([{ event: "reset", kind: "text", why: "restored-moved", dropped: 60 }]);
        expect(events(decisions, "snapshot").at(-1)).toMatchObject({ source: "restored" });
        // Loaded late (the store answers after the chat was opened): the same 60.
        let answer!: (v: unknown) => void;
        const late = createSummaryController(deps({ loadBook: vi.fn(() => new Promise(r => { answer = r; })), saveBook: persist.saveBook }, discord({ total: 100, ackN: 99 })));
        late.onChannelSelect(CH);
        return Promise.resolve().then(async () => {
            answer({ v: 1, marks: [], missed: [[CH, id(39), 60, id(99), 0]] });
            await tick();
            expect(chip(late)?.text).toBe("60");
        });
    });

    it("RULE 7 (review): Discord quits a moment after its read point moved with the chat open (a message arrived while he watched): the trailing save keeps the offer", () => {
        const store = new Map<string, unknown>();
        const timers: Array<{ fn: () => void; ms: number; }> = [];
        const persist = {
            loadBook: vi.fn((a: string) => store.get(a)),
            saveBook: vi.fn((a: string, data: unknown) => { store.set(a, JSON.parse(JSON.stringify(data))); }),
            later: vi.fn((fn: () => void, ms: number) => { timers.push({ fn, ms }); })
        };
        const t = rig({ total: 100, ackN: 39 }, persist);
        t.c.onChannelSelect(CH);
        autoAck(t); // 60 kept and saved at once
        expect((store.get(ME) as any).missed).toEqual([[CH, id(39), 60, id(99), 0]]);
        t.dp.clock.now += 1000;
        t.d.arrive(1); t.d.ackAll(); t.c.refresh(CH); // Discord acks the new one: only its read point moved
        expect((store.get(ME) as any).missed).toEqual([[CH, id(39), 60, id(99), 0]]); // not yet (saved a moment ago)
        t.d.arrive(1); t.d.ackAll(); t.c.refresh(CH);
        expect(timers.length).toBe(1); // one trailing save, however many moves
        expect(timers[0]!.ms).toBe(SUMMARY_MISSED_SAVE_MS - 1000);
        t.dp.clock.now += 4000;
        timers[0]!.fn();
        expect((store.get(ME) as any).missed).toEqual([[CH, id(39), 60, id(101), 0]]);
        // Discord quits (no leave): a new start at Discord's read point then: the 60 again.
        const c2 = createSummaryController(deps(persist, discord({ total: 102, ackN: 101 })));
        c2.onChannelSelect(CH);
        expect(chip(c2)?.text).toBe("60");
        // An account switch while a save waits: the last account's book is written first; the timer then does nothing.
        store.clear();
        const u = rig({ total: 100, ackN: 39 }, persist);
        u.c.onChannelSelect(CH);
        autoAck(u);
        u.d.arrive(1); u.d.ackAll(); u.c.refresh(CH);
        expect((store.get(ME) as any).missed).toEqual([[CH, id(39), 60, id(99), 0]]);
        const waiting = timers.at(-1)!;
        u.dp.account.mockReturnValue("2000000000000000002");
        u.c.refresh(CH);
        expect((store.get(ME) as any).missed).toEqual([[CH, id(39), 60, id(100), 0]]);
        const saves = persist.saveBook.mock.calls.length;
        waiting.fn();
        expect(persist.saveBook.mock.calls.length).toBe(saves);
    });

    it("RULE 3 (review): an older message on screen (a pinned one, a jump to a reply) is not reading by hand; the read point's message is", () => {
        const t = rig({ total: 100, ackN: 39, window: 200 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.c.leftBottom(CH);
        for (const n of [5, 20, 38]) { t.c.sighted(CH, id(n)); expect(chip(t.c)?.text).toBe("60"); }
        expect(events(t.decisions, "first-seen")).toEqual([]);
        t.c.sighted(CH, id(39)); // the last message he had read, right above the first missed one
        expect(chip(t.c)).toBeNull();
        expect(events(t.decisions, "reset").at(-1)).toEqual({ event: "reset", kind: "text", why: "read-by-hand", dropped: 60 });
    });

    it("startup (review): a first look before Discord's read states are there (no read point, 0) then Discord's: reading by hand still takes the offer away", () => {
        // advanceMissed: nothing kept, so the reader's read point follows Discord's.
        const first = advanceMissed(undefined, { ack: null, count: 0, more: false, top: null }, "auto").next;
        expect(advanceMissed(first, { ack: id(39), count: 60, more: false, top: id(99) }, "auto").next).toEqual({ ack: id(39), kept: 0, from: id(39), last: 60, keptMore: false, lastMore: false });
        const t = rig({ total: 100, ackN: 39, window: 200 });
        const real = { ...t.d.state };
        t.d.state.ackN = null; t.d.state.count = 0; // the read states not there yet
        t.c.onChannelSelect(CH);
        Object.assign(t.d.state, real); // CONNECTION_OPEN: Discord's read point and count
        t.c.refresh(CH);
        expect(chip(t.c)?.text).toBe("60");
        autoAck(t);
        expect(chip(t.c)?.text).toBe("60");
        t.c.leftBottom(CH); t.c.sighted(CH, id(40));
        expect(chip(t.c)).toBeNull();
    });

    it("RULE 3 (review, round 2): Discord's bar button jumps to the read point (60 unread, more than a window): it and the first missed come in view at once; he reads down to the newest: gone", () => {
        const t = rig({ total: 100, ackN: 39, window: 50 });
        t.c.onChannelSelect(CH);
        t.d.state.window = 100; // Discord loads around the jump target
        t.c.leftBottom(CH); // the jump: away from the newest
        t.c.sighted(CH, id(39));
        t.c.sighted(CH, id(40));
        expect(chip(t.c)?.text).toBe("60"); // Discord still counts them: not at the newest yet
        autoAck(t);
        expect(chip(t.c)).toBeNull();
        // At the newest and away from it are per visit: a new visit starts with neither.
        const u = rig({ total: 100, ackN: 39, window: 100 });
        u.c.onChannelSelect(CH);
        u.c.leftBottom(CH);
        u.c.onChannelSelect(OTHER);
        u.c.onChannelSelect(CH);
        autoAck(u);
        u.c.sighted(CH, id(40));
        expect(chip(u.c)?.text).toBe("60");
        u.c.leftBottom(OTHER); // a chat not open: nothing
        expect(chip(u.c)?.text).toBe("60");
    });

    it("RULE 1 WORST CASE (review, round 2): nothing heard before (a voice chat unread since before the start): the interceptor's look before Discord's handler keeps the count of the ack inside a voice join or an app/forum open", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(OTHER);
        t.c.beforeDiscord(CH); // VOICE_CHANNEL_SELECT, before any store
        t.d.ackAll(); // ReadStateStore acks the voice chat in its handler
        t.c.refresh(CH, "auto"); // the subscriber
        t.c.beforeDiscord(CH, true);
        t.c.onChannelSelect(CH);
        expect(chip(t.c)?.text).toBe("60");
        expect(events(t.decisions, "snapshot").at(-1)).toMatchObject({ count: 60, source: "kept" });
        const f = rig({ total: 100, ackN: 39 }, { kindOf: vi.fn(() => "other" as const) });
        f.c.onChannelSelect(OTHER);
        f.c.beforeDiscord(CH, true);
        f.d.ackAll(); // CHANNEL_SELECT's own ack (app channel)
        f.c.onChannelSelect(CH);
        expect(chip(f.c)?.text).toBe("60");
        expect(events(f.decisions, "snapshot").at(-1)).toMatchObject({ count: 60, source: "discord", ackedBefore: true });
        // The interceptor's look in a text chat finds a read made elsewhere (not heard): a read, nothing kept.
        const g = rig({ total: 100, ackN: 39 });
        g.c.onChannelSelect(OTHER);
        g.c.refresh(CH);
        g.d.ackAll();
        g.c.beforeDiscord(CH, true);
        g.c.onChannelSelect(CH);
        expect(chip(g.c)).toBeNull();
        expect(() => { t.c.beforeDiscord(null); t.c.beforeDiscord("junk"); t.c.leftBottom(undefined); }).not.toThrow();
    });

    it("RULE 7 (review, round 2): the chat opened before Discord's read states are there (no read point, 0) and the stored count read back after: the stored count, not a reset", async () => {
        let answer!: (v: unknown) => void;
        const d = discord({ total: 100, ackN: null, count: 0 });
        const decisions: SummaryDecision[] = [];
        const c = createSummaryController(deps({ loadBook: vi.fn(() => new Promise(r => { answer = r; })), decision: vi.fn((r: SummaryDecision) => { decisions.push(r); }) }, d));
        c.onChannelSelect(CH);
        d.state.ackN = 99; d.state.count = undefined; // CACHE_LOADED: the read point kept before the restart
        answer({ v: 1, marks: [], missed: [[CH, id(39), 60, id(99), 0]] });
        await tick();
        c.refresh(CH);
        expect(chip(c)?.text).toBe("60");
        expect(events(decisions, "reset")).toEqual([]);
    });

    it("\"mark server read\" (review): channels never looked at record nothing and leave no memory", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(OTHER);
        const before = t.decisions.length;
        for (let i = 0; i < 50; i++) t.c.markedRead(String(3_000_000_000_000_000_000n + BigInt(i)));
        expect(t.decisions.length).toBe(before);
        t.c.onChannelSelect(CH);
        expect(chip(t.c)?.text).toBe("60"); // Discord's own count, untouched
    });

    /* ------------------------------------------- the other moves -- */

    it("Mark As Read (and \"mark server read\", BULK_ACK, the same call): the offer goes, recorded; nothing back on return", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.c.markedRead(CH);
        expect(chip(t.c)).toBeNull();
        expect(events(t.decisions, "reset").at(-1)).toEqual({ event: "reset", kind: "text", why: "marked-read", dropped: 60 });
        t.c.onChannelSelect(OTHER);
        t.c.onChannelSelect(CH);
        expect(chip(t.c)).toBeNull();
        // Heard before Discord's store took the ack: the next move is that read, never kept.
        const u = rig({ total: 100, ackN: 39 });
        u.c.onChannelSelect(OTHER);
        u.c.markedRead(CH);
        u.d.ackAll();
        u.c.onChannelSelect(CH);
        expect(chip(u.c)).toBeNull();
    });

    it("mark unread / Undo (Discord's read point moves back): Discord counts them again, from the earlier point (never added to the kept ones)", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.d.state.ackN = 19; t.c.refresh(CH);
        expect(chip(t.c)?.text).toBe("80");
        expect(events(t.decisions, "reset").at(-1)).toMatchObject({ why: "moved-back", dropped: 60 });
    });

    it("the reader sends a message (Discord acks to it): an automatic ack like the others; the missed 60 stay", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        t.d.arrive(1); t.d.ackAll(); t.c.refresh(CH); // his own message: Discord's read point jumps to it
        expect(chip(t.c)?.text).toBe("60");
    });

    it("another device reads the chat while it is not open here (MESSAGE_ACK): a read; back, nothing; in the open chat it is kept", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.d.ackAll(); t.c.refresh(CH, "elsewhere"); // open here: the same as Discord's own ack
        expect(chip(t.c)?.text).toBe("60");
        t.c.onChannelSelect(OTHER);
        t.d.arrive(40); t.c.refresh(CH);
        t.d.ackAll(); t.c.refresh(CH, "elsewhere");
        t.c.onChannelSelect(CH);
        expect(chip(t.c)).toBeNull();
        expect(events(t.decisions, "reset").at(-1)).toMatchObject({ why: "read-elsewhere", dropped: 60 });
    });

    it("an account switch: nothing of the last account's missed counts; each account its own", () => {
        let acct: string | null = ME;
        const t = rig({ total: 100, ackN: 39 }, { account: vi.fn(() => acct) });
        t.c.onChannelSelect(CH);
        autoAck(t);
        expect(chip(t.c)?.text).toBe("60");
        acct = "77";
        t.c.refresh(CH);
        expect(chip(t.c)).toBeNull(); // the other account: Discord's 0
        t.d.state.ackN = 69; t.d.state.count = undefined;
        t.c.refresh(CH);
        expect(chip(t.c)?.text).toBe("30");
    });

    it("estimated counts: a snapshot of Discord's estimate (50+) is kept with +; a base is never taken from it", async () => {
        const t = rig({ total: 140, ackN: 39, count: 50, estimated: true, window: 200 });
        t.c.onChannelSelect(CH);
        expect(chip(t.c)?.text).toBe("50+");
        autoAck(t);
        expect(chip(t.c)?.text).toBe("50+");
        expect(events(t.decisions, "ack-kept")).toEqual([{ event: "ack-kept", kind: "text", kept: 50, added: 50, estimated: true }]);
        await t.c.press(CH);
        expect(sentIds(t.dp)).toEqual(range(40, 139)); // the fetch reads to the read point: all 100
        open(t.c);
        t.c.close(CH);
        expect(chip(t.c)).toBeNull();
    });

    it("a 0 from a reconnect (Discord's read point unchanged): the kept count stays; the offer never flickers off", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.d.state.count = 0; t.c.refresh(CH);
        expect(chip(t.c)?.text).toBe("60");
        t.d.state.count = undefined; t.c.refresh(CH);
        expect(chip(t.c)?.text).toBe("60");
    });

    it("deleted messages: deleted kept ones lower the kept count; deleted newer ones lower Discord's; never below what is there", () => {
        const t = rig({ total: 100, ackN: 39 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        t.c.deleted(CH, range(40, 64)); // 25 of the missed deleted
        expect(chip(t.c)?.text).toBe("35");
        t.c.deleted(CH, [id(20), id(150), "junk"]); // before the read point, after Discord's: nothing kept goes
        expect(chip(t.c)?.text).toBe("35");
        t.c.deleted(CH, range(65, 70));
        expect(chip(t.c)).toBeNull();
    });

    it("threads (the side panel: heard at SIDEBAR_VIEW_CHANNEL, before Discord's ack), DMs and group DMs: the same rules", () => {
        const t = rig({ total: 100, ackN: 39 }, { kindOf: vi.fn(() => "thread" as const) });
        t.c.onChannelSelect(CH);
        t.c.refresh(THREAD); // SIDEBAR_VIEW_CHANNEL
        t.d.ackAll(); // the sidebar's own ack at the change emit
        const spark = t.c.mount(THREAD, "spark");
        expect(chip(t.c, THREAD)?.text).toBe("60");
        spark();
        const dm = rig({ total: 100, ackN: 39 }, { guildOf: vi.fn(() => null), kindOf: vi.fn(() => "dm" as const) });
        dm.c.onChannelSelect(CH);
        autoAck(dm);
        expect(chip(dm.c)?.text).toBe("60");
        expect(events(dm.decisions, "snapshot")[0]).toMatchObject({ kind: "dm", count: 60 });
    });

    it("1000+ unread (5,000): 999+ on ✦ after Discord's ack; a press sends the newest 400 and says so; all of them are done", async () => {
        const t = rig({ total: 5040, ackN: 39, window: 50 });
        t.c.onChannelSelect(CH);
        autoAck(t);
        expect(chip(t.c)?.text).toBe("999+");
        await t.c.press(CH);
        expect(sentIds(t.dp)).toHaveLength(SUMMARY_MAX_MESSAGES);
        expect(open(t.c)).toMatchObject({ kind: "done", covered: SUMMARY_MAX_MESSAGES, total: 5000 });
        t.c.close(CH);
        expect(chip(t.c)).toBeNull();
    });

    it("THE INVARIANT: a summary seen before Discord's ack (a thread opened at its first unread), then the ack: nothing re-offered; 35 new: exactly 35", async () => {
        const t = rig({ total: 100, ackN: 39, window: 200 });
        t.c.onChannelSelect(CH);
        await t.c.press(CH);
        open(t.c);
        t.c.close(CH);
        autoAck(t);
        for (let i = 0; i < 5; i++) { t.c.refresh(CH); expect(chip(t.c)).toBeNull(); }
        t.c.onChannelSelect(OTHER);
        t.d.arrive(35); t.c.refresh(CH);
        t.c.onChannelSelect(CH);
        expect(chip(t.c)?.text).toBe("35");
        autoAck(t);
        expect(chip(t.c)?.text).toBe("35");
        await t.c.press(CH);
        expect(sentIds(t.dp, 1)).toEqual(range(100, 134));
    });

    it("THE INVARIANT (property): 2,000 random visits (arrivals watched or not, acks, summaries, leaving, restarts of the view): the offer never counts a summarised message", async () => {
        let seed = 11;
        const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
        for (let run = 0; run < 2000; run++) {
            const t = rig({ total: 60 + rnd(60), ackN: 20 + rnd(20), window: 1000 });
            t.c.onChannelSelect(CH);
            let here = true;
            for (let step = 0; step < 10; step++) {
                const op = rnd(7);
                if (op === 0) { t.d.arrive(1 + rnd(40)); t.c.refresh(CH); }
                else if (op === 1 && here) { t.d.arrive(1); t.d.ackAll(); t.c.refresh(CH); }
                else if (op === 2 && here) autoAck(t);
                else if (op === 3 && here) { await t.c.press(CH); open(t.c); t.c.close(CH); }
                else if (op === 4) { here = !here; t.c.onChannelSelect(here ? CH : OTHER); }
                else if (op === 5 && here) { t.c.leftBottom(CH); t.c.sighted(CH, id(rnd(t.d.all.length))); }
                else t.c.refresh(CH);
                const mark = (t.dp.saved.data?.marks as Array<[string, string]> | undefined)?.find(([ch]) => ch === CH)?.[1];
                if (!here || mark === undefined) continue;
                const text = chip(t.c)?.text ?? "";
                const n = /^\d+/.test(text) ? Number.parseInt(text, 10) : 0;
                const after = t.d.all.filter(m => compareIds(m.id, mark) > 0).length;
                expect(n, `run ${run} step ${step}`).toBeLessThanOrEqual(after);
            }
        }
    });

    it("every decision is recorded with closed words and counts only: never message text, names or ids", async () => {
        const t = rig({ total: 100, ackN: 39, window: 200 });
        t.c.onChannelSelect(CH);
        t.c.mount(CH, "chatbutton");
        autoAck(t);
        t.c.leftBottom(CH); t.c.sighted(CH, id(70));
        await t.c.press(CH);
        open(t.c);
        t.c.close(CH);
        t.c.markedRead(CH);
        const kinds = new Set(t.decisions.map(r => r.event));
        for (const k of ["snapshot", "ack-kept", "offer", "tap", "result", "reset"]) expect(kinds.has(k as SummaryDecision["event"])).toBe(true);
        const all = JSON.stringify(t.decisions);
        for (const leak of [CH, GUILD, ME, id(39), id(70), "text 4", "user1", "Raid"]) expect(all).not.toContain(leak);
        // A recorder that throws never breaks the offer.
        const b = rig({ total: 100, ackN: 39 }, { decision: vi.fn(() => { throw new Error("recorder down"); }) });
        b.c.onChannelSelect(CH);
        expect(chip(b.c)?.text).toBe("60");
    });

    it("on screen: the mark tells the controller after it stayed SUMMARY_SIGHT_DWELL_MS (a fling past it: never); every missed message in view at the open is not read until the chat moves away from its newest", async () => {
        vi.useFakeTimers();
        try {
            const t = rig({ total: 100, ackN: 39, window: 200 });
            setSummaryUi({ controller: t.c, log: () => { } });
            t.c.onChannelSelect(CH);
            autoAck(t);
            let cb!: (entries: Array<{ target: unknown; isIntersecting: boolean; }>) => void;
            const observed: unknown[] = [];
            vi.stubGlobal("IntersectionObserver", class { constructor(f: typeof cb) { cb = f; } observe(el: unknown) { observed.push(el); } unobserve() { } disconnect() { } });
            const el = { tag: "span" };
            const effects: Array<() => unknown> = [];
            vi.spyOn(StubReact, "useRef").mockReturnValue({ current: el } as any);
            vi.spyOn(StubReact, "useEffect").mockImplementation(((fn: () => unknown) => { effects.push(fn); }) as any);
            const node = SummarySight({ message: { id: id(40), channel_id: CH } }) as any;
            expect(node.props["data-subline-sight"]).toBe("");
            expect(node.props.style).toMatchObject({ height: 0 });
            const undo = effects[0]!() as () => void;
            expect(observed).toEqual([el]);
            cb([{ target: el, isIntersecting: true }]);
            vi.advanceTimersByTime(SUMMARY_SIGHT_DWELL_MS - 100);
            cb([{ target: el, isIntersecting: false }]);
            vi.advanceTimersByTime(1000);
            expect(events(t.decisions, "first-seen")).toEqual([]); // a fling
            // In view and staying (compact mode, a tall screen: every missed message in view at the open, Discord at the bottom).
            cb([{ target: el, isIntersecting: true }]);
            vi.advanceTimersByTime(SUMMARY_SIGHT_DWELL_MS);
            expect(events(t.decisions, "first-seen")).toHaveLength(1);
            expect(chip(t.c)?.text).toBe("60"); // never moved: not read by itself
            t.c.leftBottom(CH); // he scrolls up through them
            expect(chip(t.c)).toBeNull();
            undo();
            resetSummarySight();
            expect(SummarySight({ message: { id: 5 } as any })).toBeNull();
        } finally {
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    });
});

describe("compareIds: snowflakes compared as text, in the same order as numbers", () => {
    // The fast path (2026-12-19: every refresh compares each loaded id with the
    // read point; a BigInt per call was a third of a 72,000-refresh test) must
    // order exactly as BigInt does, and anything not a plain decimal keeps the old way.
    const old = (a: string, b: string) => {
        try { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; } catch { return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0); }
    };
    it("C1 50,000 random pairs (real snowflakes, short, equal, neighbours, leading zeros, junk): the same sign as before", () => {
        let x = 17;
        const rnd = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor(x / 2147483648 * n); };
        const digits = (n: number) => Array.from({ length: n }, () => String(rnd(10))).join("");
        const shapes = [
            () => String(1 + rnd(9)) + digits(17 + rnd(3)),            // a snowflake, 18 to 20 digits
            () => String(1 + rnd(9)) + digits(rnd(4)),                  // short
            () => "0", () => "0" + digits(1 + rnd(5)),                  // zero, leading zeros
            () => "", () => " 12", () => "0x1f", () => "12a", () => "-5", () => "1e3", () => "١٢"
        ];
        for (let i = 0; i < 50_000; i++) {
            const a = shapes[rnd(shapes.length)]!();
            const b = rnd(5) === 0 ? a : rnd(4) === 0 && /^\d+$/.test(a) && a !== "" ? String(BigInt(a) + BigInt(rnd(3) - 1)) : shapes[rnd(shapes.length)]!();
            expect(Math.sign(compareIds(a, b)), JSON.stringify([a, b])).toBe(Math.sign(old(a, b)));
        }
    });
});
