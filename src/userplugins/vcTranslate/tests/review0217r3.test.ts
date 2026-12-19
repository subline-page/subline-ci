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

describe("ROUND 3 ATTACK: messages that came while the window was in the background", () => {
    async function seen() {
        const t = setup({ total: 80, ackN: 39, window: 200 });
        await t.c.press(CH); await tick(); open(t.c); t.c.close(CH);
        return t;
    }

    it("CONTROL never summarised: read to the end, window to the background, 100 come, reader returns and Discord reads them: the offer is KEPT", () => {
        const { d, c } = setup({ total: 80, ackN: 79, window: 200 });
        expect(badge(c)).toBeNull();
        d.arrive(100); c.refresh(CH);
        expect(badge(c)).toBe("100");
        d.ackAll(); c.refresh(CH);                       // focus back: Discord reads them at once
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "100" });
    });

    it("R3-1 summarised this visit, read to the end, window to the background, 100 come, reader returns: the offer must be KEPT too", async () => {
        const { d, c } = await seen();
        d.ackAll(); c.refresh(CH);                       // reader scrolled to the bottom after the summary
        d.arrive(100); c.refresh(CH);                    // window in the background: Discord leaves them unread
        expect(badge(c)).toBe("100");
        d.ackAll(); c.refresh(CH);                       // focus back: Discord reads them at once
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "100" });
    });

    it("R3-2 summarised, left before scrolling (Discord's read point before the mark), 100 come, reader returns and Discord reads them: KEPT", async () => {
        const { d, c } = await seen();
        c.onChannelSelect(OTHER);
        d.arrive(100);
        c.onChannelSelect(CH);
        expect(badge(c)).toBe("100");
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "100" });
    });

    it("R3-3 (passes) summarised, read to the end, left, 100 come, back: kept (the visit state was reset)", async () => {
        const { d, c } = await seen();
        d.ackAll(); c.refresh(CH);
        c.onChannelSelect(OTHER);
        d.arrive(100);
        c.onChannelSelect(CH);
        expect(badge(c)).toBe("100");
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "offer", text: "100" });
    });

    it("R3-4 free tap this visit, then 100 come in the background, reader returns: the plan offer is kept like a never-tapped channel", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 200 }, { paid: vi.fn(() => false) });
        void c.press(CH);
        d.ackAll(); c.refresh(CH);
        d.arrive(100); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "free", text: "100" });
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "free", text: "100" });
    });
});

/**
 * Round 3, the plugin's own worst-case rows (one test per row):
 * | row | worst case                                                                       | test |
 * | 1   | idle / background after a SEEN summary: 30..3,000 come, Discord reads them later  | K1   |
 * | 2   | the same after a free tap                                                         | K2   |
 * | 3   | watched messages after the mark (Discord acks each in MESSAGE_CREATE)             | K3   |
 * | 4   | a NEW summary of the kept ones moves the mark: the kept offer goes                | K4   |
 * | 5   | Mark As Read after a kept offer: it goes (as never summarised)                    | K5   |
 * | 6   | loadedIds throws while the kept-after-mark state is built                         | K6   |
 * | 7   | a fetch that fills max exactly at a page's end, read point next: complete        | P1   |
 * | 8   | the same with one more unread: not complete                                       | P2   |
 * | 9   | no read point, the channel is exactly max messages: complete (start reached)     | P3   |
 * | 10  | the extra page fails or repeats rows: not complete, never an error                | P4   |
 * Differential (summarised = never summarised under random events): review0217r2 M9.
 */
describe("ROUND 3: kept after the mark, and the page boundary", () => {
    async function seen(o: Partial<SummaryDeps> = {}) {
        const t = setup({ total: 80, ackN: 39, window: 5000 }, o);
        await t.c.press(CH); await tick(); open(t.c); t.c.close(CH);
        return t;
    }

    it("K1 after a seen summary, 30 / 300 / 3,000 come while the window is in the background, then Discord reads them: all stay offered", async () => {
        for (const n of [30, 300, 3000]) {
            const { d, c } = await seen();
            d.ackAll(); c.refresh(CH);
            d.arrive(n); c.refresh(CH);
            d.ackAll(); c.refresh(CH);
            // The badge shows at most 999+.
            expect(c.view(CH, "chatbutton"), String(n)).toMatchObject({ kind: "offer", text: n > 999 ? "999+" : String(n) });
        }
    });

    it("K2 after a free tap, the same: the plan offer for them stays", () => {
        const { d, c } = setup({ total: 80, ackN: 39, window: 5000 }, { paid: vi.fn(() => false) });
        void c.press(CH);
        d.arrive(45); c.refresh(CH);
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")).toMatchObject({ kind: "free", text: "45" });
    });

    it("K3 watched after the mark (each read at once), also between unread bursts under 30: never counted", async () => {
        const { d, c } = await seen();
        d.ackAll(); c.refresh(CH);
        for (let i = 0; i < 500; i++) { d.arrive(1); d.ackAll(); c.refresh(CH); }
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
        d.arrive(20); c.refresh(CH); d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
    });

    it("K4 a summary of the kept ones moves the mark: the kept offer goes, the next press sends nothing new", async () => {
        const { d, dp, c } = await seen();
        d.ackAll(); c.refresh(CH);
        d.arrive(40); c.refresh(CH);
        d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
        await c.press(CH); await tick();
        expect(JSON.parse(dp.send.mock.calls.at(-1)![0]).messages.length).toBe(40);
        open(c); c.close(CH);
        c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.kind).toBe("reopen");
    });

    it("K5 Mark As Read drops the kept offer, as in a channel never summarised", async () => {
        const { d, c } = await seen();
        d.arrive(40); c.refresh(CH); d.ackAll(); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
        c.markedRead(CH);
        expect(c.view(CH, "chatbutton")?.kind ?? null).not.toBe("offer");
    });

    it("K6 the loaded messages cannot be read while the kept state is built: never a throw, the offer stays as it was", async () => {
        let boom = false;
        const { d, dp, c } = await seen();
        const loaded = dp.loadedIds;
        dp.loadedIds = vi.fn((ch: string) => { if (boom) throw new Error("x"); return loaded(ch); });
        d.arrive(40); c.refresh(CH);
        expect(c.view(CH, "chatbutton")?.text).toBe("40");
        boom = true;
        expect(() => { d.ackAll(); c.refresh(CH); c.view(CH, "chatbutton"); }).not.toThrow();
    });

    const pages = (n: number, ackN: number | null) => {
        const all = Array.from({ length: n }, (_, i) => raw(i));
        return vi.fn(async (before: string | undefined) => all.filter(m => before === undefined || compareIds(m.id, before) < 0).slice(-SUMMARY_PAGE).reverse());
    };

    it("P1 exactly 400 unread, the read point right before them: complete (one extra page shows it)", async () => {
        const info = { complete: false };
        const f = pages(500, 99);
        const got = await collectUnread(f, id(99), SUMMARY_MAX_MESSAGES, info);
        expect(got).toHaveLength(400);
        expect(info.complete).toBe(true);
        expect(f).toHaveBeenCalledTimes(5);
    });

    it("P2 401 unread: the newest 400, not complete", async () => {
        const info = { complete: true };
        const got = await collectUnread(pages(500, 98), id(98), SUMMARY_MAX_MESSAGES, info);
        expect(got).toHaveLength(400);
        expect(info.complete).toBe(false);
    });

    it("P3 no read point, the channel is exactly 400 messages: complete (the channel starts)", async () => {
        const info = { complete: false };
        const got = await collectUnread(pages(400, null), null, SUMMARY_MAX_MESSAGES, info);
        expect(got).toHaveLength(400);
        expect(info.complete).toBe(true);
    });

    it("P4 the extra page throws, or repeats rows already fetched: 400 kept, not complete, no error", async () => {
        const base = pages(500, 99);
        let calls = 0;
        const throwing = vi.fn(async (b: string | undefined) => { if (++calls === 5) throw new Error("x"); return base(b); });
        const i1 = { complete: true };
        expect(await collectUnread(throwing, id(99), SUMMARY_MAX_MESSAGES, i1)).toHaveLength(400);
        expect(i1.complete).toBe(false);
        let c2 = 0;
        const first = await base(undefined);
        const repeating = vi.fn(async (b: string | undefined) => (++c2 === 5 ? first : base(b)));
        const i2 = { complete: true };
        expect(await collectUnread(repeating, id(99), SUMMARY_MAX_MESSAGES, i2)).toHaveLength(400);
        expect(i2.complete).toBe(false);
    });
});
