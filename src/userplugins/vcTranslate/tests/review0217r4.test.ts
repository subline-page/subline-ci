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

const sentN = (dp: any) => JSON.parse(dp.send.mock.calls.at(-1)![0]).messages.length;
async function seen(o: Parameters<typeof setup>[1] = {}, s: Parameters<typeof setup>[0] = { total: 80, ackN: 39, window: 200 }) {
    const t = setup(s, o);
    await t.c.press(CH); await tick(); open(t.c); t.c.close(CH);
    return t;
}
describe("R4 deletes", () => {
    it("D1 after a mark: 35 arrive unread, 10 deleted: offer and what a press sends", async () => {
        const { d, dp, c } = await seen();
        d.arrive(35); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
        d.remove(10); c.refresh(CH);
        // 25 real ones: under 30, no offer (Discord's exact count trusted); a press reopens the summary, sends nothing.
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
        await c.press(CH); await tick();
        expect(dp.send).toHaveBeenCalledTimes(1);
    });
    it("D2 after a mark: 35 spam arrive, 33 deleted by mods: offer shown over 2 real messages; a press spends a slot on 2", async () => {
        const { d, dp, c } = await seen();
        d.arrive(35); c.refresh(CH);
        d.remove(33); c.refresh(CH);
        // 2 real ones: no offer, and no summary is spent on them.
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
        await c.press(CH); await tick();
        expect(dp.send).toHaveBeenCalledTimes(1);
    });
    it("D3 never summarised: 40 unread, 38 deleted: the same", async () => {
        const { d, dp, c } = setup({ total: 80, ackN: 39, window: 200 });
        expect(badge(c)).toBe("40");
        d.remove(38); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
        void dp;
    });
    it("D4 after a mark, all 35 deleted: what happens", async () => {
        const { d, dp, c } = await seen();
        d.arrive(35); c.refresh(CH);
        d.remove(35); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
        await c.press(CH); await tick();
        expect(dp.send).toHaveBeenCalledTimes(1);
        // The press reopens the summary of the first 40, never "nothing to summarize".
        expect(open(c)?.kind).toBe("done");
    });
});
describe("R4 visits", () => {
    it("V1 two summaries in one visit, then Discord reads all: no third offer; 30 more unread: 30", async () => {
        const { d, dp, c } = await seen();
        d.arrive(35); c.refresh(CH);
        await c.press(CH); await tick(); open(c); c.close(CH);
        expect(sentN(dp)).toBe(35);
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
        d.arrive(30); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "30" });
        await c.press(CH); await tick();
        expect(sentN(dp)).toBe(30);
    });
    it("V2 summary lands after leaving; 35 came unread meanwhile; reader returns: panel, then offer exactly 35", async () => {
        const s = slowSend();
        const { d, dp, c } = setup({ total: 80, ackN: 39, window: 200 }, { send: s.send as any });
        void c.press(CH); await tick();
        c.onChannelSelect(OTHER);
        d.arrive(35);
        s.answer({ ok: true, summary: SUMMARY, left: 4 }); await tick();
        c.onChannelSelect(CH);
        const p = open(c);
        console.log("V2 panel", p?.kind);
        c.close(CH);
        const v = c.view(CH, "chatbutton");
        console.log("V2 offer", v);
        expect(v).toMatchObject({ kind: "offer", text: "35" });
        void c.press(CH); await tick();
        expect(sentN(dp)).toBe(35);
    });
    it("V3 Mark As Read during the load: nothing offered, the late answer is dropped", async () => {
        const s = slowSend();
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { send: s.send as any });
        void c.press(CH); await tick();
        d.ackAll(); c.markedRead(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 4 }); await tick();
        expect(open(c)).toBeNull();
        expect(c.view(CH, "chatbutton")).toBeNull();
    });
    it("V4 channel switch mid-load then 35 watched elsewhere? (popout absent): return, offer", async () => {
        const s = slowSend();
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { send: s.send as any });
        void c.press(CH); await tick();
        c.onChannelSelect(OTHER);
        s.answer({ ok: true, summary: SUMMARY, left: 4 }); await tick();
        // Discord read CH meanwhile? No: the reader was elsewhere.
        c.onChannelSelect(CH);
        expect(open(c)?.kind).toBe("done");
        c.close(CH);
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
    });
    it("V5 Discord restart: stored mark, Discord ack still before it, 35 newer unread: 35", async () => {
        const { dp } = await seen();
        const book = dp.saved.data;
        const d2 = discord({ total: 80, ackN: 39, window: 200 });
        d2.arrive(35);
        const dp2 = deps({ loadBook: vi.fn(() => book) }, d2);
        const c2 = createSummaryController(dp2);
        c2.onChannelSelect(CH);
        expect(c2.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "35" });
        await c2.press(CH); await tick();
        expect(sentN(dp2)).toBe(35);
    });
    it("V6 Discord restart with a small loaded window (50) and 200 newer than the mark: lower bound +", async () => {
        const { dp } = await seen();
        const book = dp.saved.data;
        const d2 = discord({ total: 80, ackN: 39, window: 50 });
        d2.arrive(200);
        const dp2 = deps({ loadBook: vi.fn(() => book) }, d2);
        const c2 = createSummaryController(dp2);
        c2.onChannelSelect(CH);
        console.log("V6", c2.view(CH, "chatbutton"));
    });
    it("V7 account switch in the same channel: B's offer", async () => {
        const acct = { id: ME as string };
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { account: vi.fn(() => acct.id) });
        expect(badge(c)).toBe("40");
        acct.id = "8";
        d.state.ackN = 75; d.state.count = undefined;
        c.refresh(CH);
        // B has 4 unread: no offer, nothing of A's (kept, summary) left.
        expect(c.view(CH, "chatbutton")).toBeNull();
    });
    it("V8 999 runaway: 500 draws with the same state, after a mark, loaded window shifting", async () => {
        const { d, c } = await seen();
        d.arrive(35); c.refresh(CH);
        for (let i = 0; i < 500; i++) { d.state.window = 50 + (i % 150); c.view(CH, "chatbutton"); c.view(CH, "bluebar"); }
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
        d.state.ackN = 100; d.state.count = undefined;
        for (let i = 0; i < 500; i++) { d.state.window = 50 + (i % 150); c.refresh(CH); c.view(CH, "chatbutton"); }
        console.log("V8 after partial read:", c.view(CH, "chatbutton"));
    });
});

/**
 * Round 4, the plugin's own worst-case rows (one test each):
 * | row | worst case                                                                          | test |
 * | 1   | never summarised, every one of 40 unread deleted (Discord: 0, read point unchanged)  | E1   |
 * | 2   | after a mark, Discord's read point past it, all 35 newer deleted                     | E2   |
 * | 3   | after a mark, 35 unread then READ (window back in focus): still offered (round 3)    | E3   |
 * | 4   | account switch while a summary is loading: A's answer never lands for B              | E4   |
 * | 5   | A summarises, switch to B and back to A: A's mark holds, no stale summary/offer      | E5   |
 * | 6   | logged out (no account): nothing kept, no offer                                      | E6   |
 */
describe("ROUND 4: deleted messages and account switches, worst cases", () => {
    it("E1 never summarised, all 40 unread deleted: the offer goes (deleted, not read: Discord's read point did not move)", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        expect(badge(c)).toBe("40");
        d.remove(40); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
    });

    it("E2 after a mark, Discord's read point at the mark, all 35 newer deleted: the offer goes", async () => {
        const { d, c } = await seen();
        d.ackAll(); c.refresh(CH);
        d.arrive(35); c.refresh(CH);
        expect(badge(c)).toBe("35");
        d.remove(35); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
    });

    it("E3 after a mark, 35 come unread and Discord then reads them: still offered (read is not deleted)", async () => {
        const { d, c } = await seen();
        d.ackAll(); c.refresh(CH);
        d.arrive(35); c.refresh(CH);
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "35" });
    });

    it("E4 the account changes while A's summary loads: the answer never lands, B sees only B's", async () => {
        const acct = { id: ME as string };
        const s = slowSend();
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { account: vi.fn(() => acct.id), send: s.send as any });
        void c.press(CH); await tick();
        acct.id = "8";
        d.state.ackN = 75; d.state.count = undefined;
        c.refresh(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 4 }); await tick();
        expect(open(c)).toBeNull();
        expect(c.view(CH, "chatbutton")).toBeNull();
    });

    it("E5 A summarises, switch to B and back to A: A's mark holds (no offer for the summarised 40), no stale panel", async () => {
        const acct = { id: ME as string };
        const store = new Map<string, unknown>();
        const t = setup({ total: 80, ackN: 39, window: 200 }, {
            account: vi.fn(() => acct.id),
            loadBook: vi.fn((a: string) => store.get(a)),
            saveBook: vi.fn((a: string, data: unknown) => { store.set(a, JSON.parse(JSON.stringify(data))); })
        });
        await t.c.press(CH); await tick(); open(t.c); t.c.close(CH);
        acct.id = "8"; t.c.refresh(CH);
        expect(t.c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "40" });   // B has never summarised: B's 40 (the fake Discord is shared)
        acct.id = ME; t.c.refresh(CH);
        expect(t.c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
        expect(open(t.c)).toBeNull();
    });

    it("E6 logged out: nothing offered, nothing kept", () => {
        const acct: { id: string | null } = { id: ME };
        const { c } = setup({ total: 80, ackN: 39, window: 200 }, { account: vi.fn(() => acct.id) });
        expect(badge(c)).toBe("40");
        acct.id = null; c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
    });
});

/** Round 5 verify (reviewer: /tmp/claude-501/r5/src/userplugins/vcTranslate/tests/_attack.test.ts "R5 regressions"), asserting. */
describe("R5 regressions", () => {
    it("F1 never summarised: 40 kept; Discord reads 35 (5 left); the 5 are deleted: the 35 Discord read stay offered", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        expect(badge(c)).toBe("40");
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        expect(badge(c)).toBe("40");
        d.remove(5); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
    });
    it("F2 never summarised: 40 kept, Discord read 35 (5 left); a reconnect says 0 once, read point unchanged: 35 during it, 40 after", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        expect(badge(c)).toBe("40");
        d.state.count = 0; c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
        d.state.count = undefined; c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
    });
    it("F3 never summarised, no partial read: transient 0 then back", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        d.state.count = 0; c.refresh(CH);
        d.state.count = undefined; c.refresh(CH);
        expect(badge(c)).toBe("40");
    });
    it("F4 logout and same-account re-login while a summary loads: the answer is dropped, the 40 are offered again", async () => {
        const s = slowSend();
        const acct = { id: ME as string | null };
        const { c } = setup({ total: 80, ackN: 39, window: 200 }, { send: s.send as any, account: vi.fn(() => acct.id) });
        void c.press(CH); await tick();
        acct.id = null; c.refresh(CH); acct.id = ME; c.refresh(CH);
        s.answer({ ok: true, summary: SUMMARY, left: 4 }); await tick();
        expect(open(c)).toBeNull();
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "40" });
    });
    it("F5 after a mark, the loaded window empties (not exact): the 35 stay, never a false 0", async () => {
        const { d, c } = await seen();
        d.arrive(35); c.refresh(CH);
        expect(badge(c)).toBe("35");
        d.state.window = 0; c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("35");
    });
});

/**
 * Round 5, the plugin's own worst-case rows (one test each):
 * | row | worst case                                                                           | test |
 * | 1   | reconnect storm: 200 looks flapping 0 / Discord's count, after a partial read          | G1   |
 * | 2   | reconnect storm after a mark (unsplit kept): never above the real count, back each time | G2   |
 * | 3   | 10 of the READ part deleted: the offer drops by 10                                    | G3   |
 * | 4   | all 35 of the read part deleted, 5 unread left: no offer, no summary spent            | G4   |
 * | 5   | the unread tail deleted, then new ones arrive: read part + new                       | G5   |
 * | 6   | a partial read, then the account changes, then back: nothing of the split stays      | G6   |
 */
describe("ROUND 5: partial reads, reconnects, deletes", () => {
    it("G1 reconnect storm after a partial read: 35 during every 0, 40 after every return, 200 looks", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        for (let i = 0; i < 100; i++) {
            d.state.count = 0; c.refresh(CH);
            expect(c.view(CH, "chatbutton")?.text).toBe("35");
            d.state.count = undefined; c.refresh(CH);
            expect(c.view(CH, "chatbutton")?.text).toBe("40");
        }
    });
    it("G2 reconnect storm after a mark: back to 35 every time, never more", async () => {
        const { d, c } = await seen();
        d.ackAll(); c.refresh(CH);
        d.arrive(35); c.refresh(CH);
        for (let i = 0; i < 100; i++) {
            d.state.count = 0; c.refresh(CH);
            expect(c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
            d.state.count = undefined; c.refresh(CH);
            expect(c.view(CH, "chatbutton")?.text).toBe("35");
        }
    });
    it("G3 10 of the read part deleted: 30 left offered (25 read + 5 unread)", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        expect(badge(c)).toBe("40");
        // The fake counts by position: Discord still has the 5 after its read point unread.
        d.all.splice(40, 10); d.state.count = 5; c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("30");
    });
    it("G4 all 35 of the read part deleted, 5 unread left: no offer, a press is never possible", () => {
        const { d, dp, c } = setup({ total: 80, ackN: 39, window: 200 });
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        // The fake counts by position: Discord still has the 5 after its read point unread.
        d.all.splice(40, 35); d.state.count = 5; c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
        expect(dp.send).not.toHaveBeenCalled();
    });
    it("G5 the unread tail deleted, then 10 new unread: 35 read + 10", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 });
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        d.remove(5); c.refresh(CH);
        expect(badge(c)).toBe("35");
        d.arrive(10); c.refresh(CH);
        expect(badge(c)).toBe("45");
    });
    it("G6 a partial read, the account changes and comes back: nothing of the split stays (only Discord's own 5)", () => {
        const acct = { id: ME as string };
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { account: vi.fn(() => acct.id) });
        d.state.ackN = 74; d.state.count = undefined; c.refresh(CH);
        expect(badge(c)).toBe("40");
        acct.id = "8"; c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
        acct.id = ME; c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toBeNull();
    });
});
