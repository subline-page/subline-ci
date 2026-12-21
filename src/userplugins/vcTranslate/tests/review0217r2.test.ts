import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    afterMark, channelKind, collectUnread, compareIds, createSummaryController, emptyDoneBook, isPaidState, jumpPath, liveUnread, messageText,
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


describe("ROUND 2 ATTACK", () => {
    it("R2-1 after a SEEN summary, 30 messages the reader WATCHES arrive (Discord acks each in MESSAGE_CREATE): no new offer", async () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        expect(badge(c)).toBe("40");
        await c.press(CH); await tick();
        expect(open(c)?.kind).toBe("done");               // seen: everything up to the newest is done
        c.close(CH);
        d.ackAll(); c.refresh(CH);                        // Discord read the channel while the reader looks
        for (let i = 0; i < 30; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }  // watched live, each read at once
        // The owner's rule: a watched message is read, never counted. Expect no offer.
        expect(c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
    });
    it("R2-2 free reader taps, then watches 30 messages arrive (all read by Discord): no new offer", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { paid: vi.fn(() => false) });
        expect(c.view(CH, "chatbutton")?.kind).toBe("free");
        void c.press(CH);
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 30; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect(c.view(CH, "chatbutton")?.kind ?? null).toBe(null);
    });
});
describe("R2-1 detail", () => {
    it("what the reader sees and what a press costs: nothing offered, a press sends nothing", async () => {
        const { d, dp, c } = setup({ total: 80, ackN: 39, window: 200 });
        await c.press(CH); await tick(); open(c); c.close(CH);
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 30; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        // Discord read everything (its bar is gone): no "✦ Summary" in a bar, no dot on ✦ (2026-12-19).
        expect([c.view(CH, "bluebar"), c.view(CH, "chatbutton")]).toEqual([null, null]);
        await c.press(CH); await tick();
        expect(dp.send).toHaveBeenCalledTimes(1);
    });
});

/* ---------------------------------------------------------------------------
 * ITEM 1 (round 2) worst cases: channels WITH a mark (a summary seen, or a
 * free tap). After the mark only what Discord itself still has unread counts.
 * Watched = Discord reads it inside MESSAGE_CREATE (arrive + ack in one step);
 * idle, unfocused, scrolled up = Discord leaves it unread.
 * ------------------------------------------------------------------------- */
describe("ROUND 2 ITEM 1: after a mark, only Discord's own unread counts", () => {
    async function seen(o: Parameters<typeof setup>[1] = {}) {
        const t = setup({ total: 80, ackN: 39, window: 200 }, o);
        await t.c.press(CH); await tick(); open(t.c); t.c.close(CH);
        return t;
    }
    const sentCount = (dp: any) => JSON.parse(dp.send.mock.calls.at(-1)![0]).messages.length;

    it("M1 watched in the open chat (30, 300, 3,000): never an offer, a press never sends", async () => {
        for (const n of [30, 300, 3000]) {
            const { d, dp, c } = await seen();
            d.ackAll(); c.refresh(CH);
            for (let i = 0; i < n; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
            expect([c.view(CH, "bluebar"), c.view(CH, "chatbutton")]).toEqual([null, null]);
            await c.press(CH); await tick();
            expect(dp.send).toHaveBeenCalledTimes(1);
        }
    });

    it("M2 idle (Discord leaves them unread): 30 after the mark are offered, and a press sends exactly those 30", async () => {
        const { d, dp, c } = await seen();
        d.arrive(30); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "30" });
        await c.press(CH); await tick();
        expect(dp.send).toHaveBeenCalledTimes(2);
        expect(sentCount(dp)).toBe(30);
    });

    it("M3 window in the background: 40 come unread (offer 40); the reader comes back and Discord acks them: still 40 (2026-12-21); read by hand: gone", async () => {
        const { d, c } = await seen();
        d.arrive(40); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
        c.leftBottom(CH);
        for (const m of [...d.loadedNow()].reverse()) c.sighted(CH, m); // scrolled up through the window
        expect([c.view(CH, "bluebar"), c.view(CH, "chatbutton")]).toEqual([null, null]);
    });

    it("M4 scrolled up: 45 unread; Discord acks 20 of them: the 20 kept, Discord's 25 after (45, summarised or not); 10 more unread: 55 (2026-12-21)", async () => {
        const { d, c } = await seen();
        const n = setup({ total: 80, ackN: 79, window: 200 });
        for (const x of [d, n.d]) x.arrive(45);
        c.refresh(CH); n.c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("45");
        for (const x of [d, n.d]) { x.state.ackN = 99; x.state.count = undefined; }
        c.refresh(CH); n.c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("45");
        expect(n.c.view(CH, "chatbutton")?.text).toBe("45");
        for (const x of [d, n.d]) x.arrive(10);
        c.refresh(CH); n.c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("55");
        expect(n.c.view(CH, "chatbutton")?.text).toBe("55");
    });

    it("M5 a popout (on screen, not the selected channel): watched there, nothing; unwatched, offered", async () => {
        const { d, c } = await seen();
        const undo = c.mount(CH, "chatbutton");
        c.onChannelSelect(OTHER);
        for (let i = 0; i < 50; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect(c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
        d.arrive(31); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "31" });
        undo();
    });

    it("M6 the voice call's chat panel (on screen through ✦ only): the same rule", async () => {
        const { d, c } = await seen();
        const undo = c.mount(CH, "spark");
        c.onChannelSelect(OTHER);
        for (let i = 0; i < 50; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect(c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
        undo();
    });

    it("M7 free reader: a tap lets them go; watched ones never bring the plan offer back; 30 unread do", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { paid: vi.fn(() => false) });
        void c.press(CH);
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 100; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect(c.view(CH, "chatbutton")).toBeNull();
        d.arrive(30); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "free", text: "30" });
    });

    it("M8 Discord's read point still before the mark (part of the summarised ones unread) and 30 new: 30, never 30 plus the old ones", async () => {
        const { d, dp, c } = await seen();
        d.state.ackN = 59; d.state.count = undefined; c.refresh(CH);
        d.arrive(30); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("30");
        await c.press(CH); await tick();
        expect(sentCount(dp)).toBe(30);
    });

    it("M9 DIFFERENTIAL, 300 random walks each, paid and free: after a mark the offer is exactly a never-summarised channel's under the same Discord events", async () => {
        const text = (c: ReturnType<typeof createSummaryController>) => { const v = c.view(CH, "chatbutton"); return v && (v.kind === "offer" || v.kind === "free") ? v.text : null; };
        for (const paid of [true, false]) {
            let offers = 0;
            for (let seed = 1; seed <= 300; seed++) {
                let x = seed * 7919;
                const rnd = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor(x / 2147483648 * n); };
                const over = { paid: vi.fn(() => paid) };
                // A: 40 unread, summarised (paid, seen) or let go (free tap); the mark is the newest message (79). B: read to 79, never summarised.
                const a = setup({ total: 80, ackN: 39, window: 5000 }, over);
                if (paid) { await a.c.press(CH); await tick(); open(a.c); a.c.close(CH); } else void a.c.press(CH);
                const b = setup({ total: 80, ackN: 79, window: 5000 }, over);
                const both = (f: (t: typeof a) => void) => { f(a); f(b); };
                for (let step = 0; step < 60; step++) {
                    const k = rnd(6);
                    if (k === 0) { const n = 1 + rnd(25); both(t => t.d.arrive(n)); }                       // unwatched: left unread
                    else if (k === 1) both(t => { t.d.arrive(1); t.d.ackAll(); });                            // watched: read at once
                    else if (k === 2) { const p = 79 + rnd(a.d.all.length - 79); both(t => { t.d.state.ackN = p; t.d.state.count = undefined; }); } // scrolled part of it
                    else if (k === 3) both(t => t.d.ackAll());                                                  // back to the window: Discord reads all
                    else if (k === 4) both(t => { t.c.onChannelSelect(OTHER); t.c.onChannelSelect(CH); });   // left and came back
                    both(t => t.c.refresh(CH));
                    expect(text(a.c), `paid=${paid} seed=${seed} step=${step}`).toBe(text(b.c));
                    if (text(a.c) !== null) offers++;
                }
            }
            // The walks really reach offers (not a comparison of two empty screens).
            expect(offers).toBeGreaterThan(3000);
        }
    }, 60_000);
});

describe("ROUND 2 ITEM 5: a fetch that did not reach the read point says so before anything is marked done", () => {
    it("F1 no read point, Discord's estimate 45+: the newest 45 are summarised and the panel says 'the latest 45 of 45+'; the mark is set only with that line drawn", async () => {
        const { dp, c } = setup({ total: 800, ackN: null, count: 45, estimated: true });
        expect(c.view(CH, "chatbutton")?.text).toBe("45+");
        await c.press(CH); await tick();
        expect(dp.saved.data?.marks ?? []).toEqual([]);
        const v: any = open(c);
        expect(summaryCovers(v)).toBe(SUMMARY_COPY.covers(45, 45, true));
        expect(dp.saved.data.marks).toEqual([[CH, id(799)]]);
    });

    it("F2 no read point, the whole channel is 35 messages: the fetch reached the start, no line", async () => {
        const { c } = setup({ total: 35, ackN: null, count: 35 });
        await c.press(CH); await tick();
        expect(summaryCovers(open(c) as any)).toBeNull();
    });

    it("F3 a read point 40 back: the fetch reached it, no line", async () => {
        const { c } = setup();
        await c.press(CH); await tick();
        expect(summaryCovers(open(c) as any)).toBeNull();
    });

    it("F4 Discord answers the same page again and again: never complete, the line shows", async () => {
        const d = discord({ total: 800, ackN: 100 });
        const page = d.all.slice(-100).reverse();
        const dp = deps({ fetchPage: vi.fn(async () => page) }, d);
        const c = createSummaryController(dp);
        c.onChannelSelect(CH);
        await c.press(CH); await tick();
        expect(summaryCovers(open(c) as any)).not.toBeNull();
    });

    it("F5 no read point and an exact count of 45 in a long channel: the line still shows (older unread ones may exist)", async () => {
        const { c } = setup({ total: 800, ackN: null, count: 45 });
        await c.press(CH); await tick();
        expect(summaryCovers(open(c) as any)).toBe(SUMMARY_COPY.covers(45, 45, true));
    });

    it("F6 collectUnread's completeness for every way the fetch ends", async () => {
        const all = Array.from({ length: 250 }, (_, i) => raw(i));
        const pages = (b: string | undefined) => Promise.resolve(all.filter(m => b === undefined || compareIds(m.id, b) < 0).slice(-SUMMARY_PAGE).reverse());
        const run = async (ack: string | null, max: number) => { const info = { complete: false }; const out = await collectUnread(pages, ack, max, info); return { n: out.length, complete: info.complete }; };
        expect(await run(id(199), 400)).toEqual({ n: 50, complete: true });     // read point reached
        expect(await run(null, 400)).toEqual({ n: 250, complete: true });       // channel start reached
        expect(await run(null, 45)).toEqual({ n: 45, complete: false });        // max hit, more exist
        expect(await run(id(0), 200)).toEqual({ n: 200, complete: false });     // max hit before the read point
        expect(await run(id(249), 400)).toEqual({ n: 0, complete: true });      // nothing after the read point
        const empty = { complete: false };
        expect(await collectUnread(async () => [], null, 400, empty)).toEqual([]);
        expect(empty.complete).toBe(true);
    });
});
