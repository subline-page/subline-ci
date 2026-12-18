import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    afterMark, channelKind, collectUnread, compareIds, createSummaryController, emptyDoneBook, isPaidState, jumpPath, liveUnread, mergeUnread, messageText,
    nextUtcMidnight, parseDoneBook, type RawMessage, serializeDoneBook, SUMMARY_COPY, SUMMARY_DONE_CAP, SUMMARY_LIMIT_MAX_MS, SUMMARY_MAX_MESSAGES,
    SUMMARY_MIN_UNREAD, SUMMARY_PAGE, SUMMARY_SEND_BYTES, summaryBody, type SummaryDeps, type SummaryDiag, type Unread,
    MIDDLE_MARK, SUMMARY_SEND_CHARS, SUMMARY_SEND_TEXT, summaryCovers
} from "../chatSummary";
import { type ChatSummary, fetchRelaySummary, FUNNEL_EVENTS, RELAY_SUMMARY_URL, summaryFrom } from "../engines/relay";
import { sanitizeBeacon, sanitizeSummaryDiag, SUMMARY_DIAG_REASONS, SUMMARY_DIAG_SOURCES } from "../statusShape";
import { FEATURE_IDS } from "../surfaces/features";
import {
    jumpTo, mountSummarySpark, panelMaxHeight, setSummaryUi, SUMMARY_CSS, SummaryBlueBar, SummaryChip, summaryChipShown, SummaryPanelHost, SummaryPopout,
    summaryPopoutShown, topUnderBar
} from "../summaryUi";
import { __resetWebpackCommon, navigations, openedModals } from "./stubs/webpack-common";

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

const badge = (c: ReturnType<typeof createSummaryController>) => c.view(CH, "chatbutton")?.text ?? null;

describe("ATTACK count", () => {
    it("A1 partial read while the old read point is not loaded: the count must stay 40, not 60", () => {
        // 80 messages, read up to 39 (40 unread). Discord has only the newest 10 loaded.
        const { d, c } = setup({ window: 10 });
        expect(badge(c)).toBe("40");
        // Discord's read point moves to 59 (20 of the 40 read, 20 left). No message arrived.
        d.state.ackN = 59;
        expect(badge(c)).toBe("40");
    });
    it("A2 repeated partial reads, old read point not loaded: never more than the 40 that exist", () => {
        const { d, c } = setup({ window: 10 });
        badge(c);
        for (const a of [49, 59, 69]) { d.state.ackN = a; badge(c); }
        expect(badge(c)).toBe("40");
    });
    it("A3 reader entered with 40 unread and watched 1,000 messages live (Discord read each): the badge stays 40", () => {
        // Discord's real order (ReadStateStore MESSAGE_CREATE, web bundle 2026-12-18): the reader at the bottom of the open,
        // focused chat gets each new message marked read INSIDE Discord's MESSAGE_CREATE handler (ack() sets
        // ackMessageId and unreadCount = 0 at once; only the server call waits 3 s), and the Dispatcher runs plugin
        // subscriptions after every store handler (_dispatch). So a watched message is never seen unread: it arrives read.
        const { d, c } = setup();
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 1000; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); badge(c); }
        expect(badge(c)).toBe("40");
        // One message the reader did NOT see arrive (scrolled up, window in the background): that one counts, once.
        d.arrive(1); c.refresh(CH);
        for (let i = 0; i < 20; i++) expect(badge(c)).toBe("41");
    });
    it("A3b (the reviewer's literal order) each message seen UNREAD before Discord reads it arrived while the chat was not on screen: counted once each", () => {
        // In Discord this order happens only when the reader did not see the message arrive (scrolled up, away from
        // the window, idle): ReadStateStore leaves it unread, and reads it later when the reader comes back to it.
        // The reviewer's rule counts those; each counts once, however often the button is drawn.
        const { d, dp, c } = setup();
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 1000; i++) { d.arrive(1); c.refresh(CH); d.ackAll(); c.refresh(CH); badge(c); }
        expect(badge(c)).toBe("999+");
        expect(lastDiag(dp)).toMatchObject({ unread: 1040, source: "kept" });
    });
});

describe("ATTACK partial coverage", () => {
    it("A4 relay covers fewer than sent (e.g. drops one it found empty): after reading the summary, the same messages are offered again and each press costs a daily slot", async () => {
        let sends = 0;
        const { d, dp, c } = setup({}, {
            send: vi.fn(async (json: string) => { sends++; const n = JSON.parse(json).messages.length; return { ok: true, summary: SUMMARY, left: 4, covered: n - 1 } as any; })
        });
        expect(badge(c)).toBe("40");
        await c.press(CH); await tick();
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        // The reader read the summary of these 40 messages: no new offer for the same 40.
        expect(c.view(CH, "chatbutton")?.kind).not.toBe("offer");
        await c.press(CH); await tick();
        expect(sends).toBe(1);
    });
    it("A5 an emoji flood the plugin cannot fit whole (oldest dropped plugin-side): same loop", async () => {
        const fam = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";
        let sends = 0, lastCount = 0;
        const d0 = discord({ total: 800, ackN: 399 });
        for (const m of d0.all) m.content = fam.repeat(30);
        const dp = deps({ send: vi.fn(async (json: string) => { sends++; lastCount = JSON.parse(json).messages.length; return { ok: true, summary: SUMMARY, left: 4, covered: lastCount } as any; }) }, d0);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        await c.press(CH); await tick();
        const v: any = open(c);
        console.log("sent", lastCount, "of 400; panel covers line:", v?.kind, v?.read, v?.persons);
        c.close(CH);
        expect(c.view(CH, "chatbutton")?.kind).not.toBe("offer");
    });
});

/* ---------------------------------------------------------------------------
 * Worst cases per item of the 0.2.17 review (one test per row of the table in
 * the hand-off). The reviewer's A1-A5 above stay as they were written, except
 * A3, which now follows Discord's real order (see its comment) with the
 * literal order kept as A3b.
 * ------------------------------------------------------------------------- */

describe("ITEM 1 worst cases: a summary seen is never offered or paid for again", () => {
    it("W1.1 a relay that read none of them (covered 0): seen, done, no offer, no second request", async () => {
        const send = vi.fn(async () => ({ ok: true, summary: SUMMARY, left: 4, covered: 0 }) as any);
        const { c, dp } = setup({}, { send });
        await c.press(CH); await tick();
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        expect(c.view(CH, "chatbutton")?.kind).not.toBe("offer");
        await c.press(CH); await tick();
        expect(send).toHaveBeenCalledTimes(1);
        expect(dp.saved.data.marks).toEqual([[CH, id(79)]]);
    });

    it("W1.2 1,000 presses and draws after a partial summary was seen: exactly one request", async () => {
        const send = vi.fn(async (json: string) => ({ ok: true, summary: SUMMARY, left: 4, covered: JSON.parse(json).messages.length - 7 }) as any);
        const { c } = setup({}, { send });
        await c.press(CH); await tick();
        open(c);
        for (let i = 0; i < 1000; i++) { c.close(CH); c.view(CH, "chatbutton"); await c.press(CH); }
        expect(send).toHaveBeenCalledTimes(1);
    });

    it("W1.3 a restart after a partial summary was seen: the stored mark keeps the same messages done", async () => {
        const send = vi.fn(async () => ({ ok: true, summary: SUMMARY, left: 4, covered: 10 }) as any);
        const d = discord();
        const dp = deps({ send }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        await c.press(CH); await tick();
        open(c);
        const stored = dp.saved.data;
        const c2 = createSummaryController(deps({ send, loadBook: vi.fn(() => stored) }, d));
        c2.onChannelSelect(CH);
        expect(c2.view(CH, "chatbutton")).toBeNull();
    });

    it("W1.4 after a partial summary, only messages newer than it are offered (30 new: 30, never the old 40 again)", async () => {
        const send = vi.fn(async () => ({ ok: true, summary: SUMMARY, left: 4, covered: 5 }) as any);
        const { d, c } = setup({}, { send });
        await c.press(CH); await tick();
        open(c);
        c.close(CH);
        d.arrive(30);
        c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "30" });
    });

    it("W1.5 a letter with 3,000 marks in each of 400 messages: all 400 are sent (the floor counts units), none cut inside a character", () => {
        const zalgo = "a" + "́".repeat(3000) + " ok";
        const msgs = Array.from({ length: 400 }, (_, i) => raw(i, { content: zalgo }));
        const b = summaryBody(msgs, "en")!;
        expect(b.count).toBe(400);
        expect(b.total).toBe(400);
        const sent = JSON.parse(b.json).messages as Array<{ t: string; }>;
        expect(sent.reduce((n, m) => n + m.t.length, 0)).toBeLessThanOrEqual(SUMMARY_SEND_CHARS);
        // Never a lone mark at the start of what was kept.
        for (const m of sent) expect(/^\p{M}/u.test(m.t)).toBe(false);
    });

    it("W1.6 every shape of flood (emoji, flags, tag flags, zalgo, CJK, 4,000-unit ASCII, mixed): all 400 sent, under both limits", () => {
        const fam = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";
        const tag = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
        const shapes = [fam.repeat(400), "\u{1F1EE}\u{1F1F3}".repeat(1000), tag.repeat(300), "a" + "́".repeat(3999), "語".repeat(4000), "w".repeat(4000), (fam + "x" + tag + "́́ \u{1F44D}\u{1F3FD}").repeat(150)];
        for (const shape of shapes) {
            const b = summaryBody(Array.from({ length: 400 }, (_, i) => raw(i, { content: shape })), "en")!;
            expect(b.count).toBe(400);
            const sent = JSON.parse(b.json).messages as Array<{ t: string; }>;
            expect(sent.reduce((n, m) => n + m.t.length, 0)).toBeLessThanOrEqual(SUMMARY_SEND_CHARS);
            expect(new TextEncoder().encode(b.json).length).toBeLessThanOrEqual(SUMMARY_SEND_BYTES);
        }
    });
});

describe("ITEM 3 worst cases: the count never exceeds the messages after the read point", () => {
    /** A random walk of Discord: arrivals (watched or not), partial reads, full reads, windows of every size. */
    function walk(seed: number) {
        let x = seed;
        const rnd = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return x % n; };
        const { d, dp, c } = setup({ window: 1 + rnd(60) });
        const startAck = d.state.ackN!;
        let watchedSinceStart = 0;
        for (let step = 0; step < 200; step++) {
            const k = rnd(6);
            if (k === 0) { d.arrive(1 + rnd(5)); }
            else if (k === 1) { const n = 1 + rnd(3); for (let i = 0; i < n; i++) { d.arrive(1); d.ackAll(); watchedSinceStart++; } }
            else if (k === 2) { const lo = d.state.ackN ?? startAck; const hi = d.all.length - 1; if (hi > lo) d.state.ackN = lo + 1 + rnd(hi - lo); d.state.count = undefined; }
            else if (k === 3) { d.ackAll(); }
            else if (k === 4) { d.state.window = 1 + rnd(80); }
            c.refresh(CH);
            badge(c);
            const exist = d.all.length - 1 - startAck;
            const shown = lastDiag(dp)?.unread ?? 0;
            expect(shown).toBeLessThanOrEqual(exist - watchedSinceStart);
        }
    }
    it("W3.1 300 random walks of 200 steps (partial reads, unloaded read points, floods, watched arrivals): never more than exist", () => {
        for (let seed = 1; seed <= 300; seed++) walk(seed);
    });

    it("W3.2 partial read and new messages in the same look, the read point not loaded: never more than exist", () => {
        const { d, c } = setup({ window: 10 });
        badge(c);
        d.state.ackN = 59; d.arrive(5);
        c.refresh(CH);
        const n = Number(badge(c));
        expect(n).toBeLessThanOrEqual(45);
        expect(n).toBeGreaterThanOrEqual(40);
    });

    it("W3.3 the read point moves to a message older than the newest counted one, window shows the new ones: exact", () => {
        const { d, c } = setup({ window: 10 });
        badge(c);
        d.arrive(3); c.refresh(CH);
        expect(badge(c)).toBe("43");
        d.state.ackN = 59; c.refresh(CH);
        for (let i = 0; i < 20; i++) expect(badge(c)).toBe("43");
    });
});

describe("ITEM 4 worst cases: a message the reader saw arrive is read", () => {
    it("W4.1 watched arrivals between unwatched ones: only the unwatched count, each once", () => {
        const { d, c } = setup();
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 300; i++) {
            d.arrive(1); d.ackAll(); c.refresh(CH);            // watched
            if (i % 10 === 0) { d.arrive(1); c.refresh(CH); }  // unwatched: stays unread
        }
        expect(Number(badge(c))).toBe(40 + 30);
    });

    it("W4.2 the reader scrolled up: 50 come unread; scrolling down reads them; 10 more watched: 90, never 100", () => {
        const { d, c } = setup();
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 50; i++) { d.arrive(1); c.refresh(CH); }
        expect(badge(c)).toBe("90");
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 10; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect(badge(c)).toBe("90");
    });

    it("W4.3 watched arrivals with the old read point not loaded (tiny window): still 40", () => {
        const { d, c } = setup({ window: 3 });
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 500; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        d.arrive(2); c.refresh(CH);
        expect(badge(c)).toBe("42");
    });
});
