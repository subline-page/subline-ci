import { afterEach, describe, expect, it } from "vitest";

import {
    __resetUsage, currentUsage, ERROR_WRITE_EVERY_MS, freshUsage, LAST_NOTICE_KEY, lastNoticeTime, loadUsage, localDay, markReviewAsked, noteNoticeShown,
    noteUsageDay, noteUsageError, parseUsage, priorUse, readPriorData, REVIEW_NOTICE_QUIET_MS, settingsShowPriorUse, REVIEW_PLAN_STATES,
    reviewDue, type ReviewInputs, type Usage, USAGE_DAYS_KEPT, USAGE_KEY, type UsageStore, withDay
} from "../usageDays";
import type { PlanStateName } from "../planState";
import { __resetLogCalls, calls as logCalls } from "./stubs/utils-logger";

/**
 * THE DAYS USED AND THE ONE REVIEW REQUEST, worst case first: a damaged
 * stored value, a clock set back, a store that fails, midnight, the cap.
 */

const DAY = 86_400_000;
/** 2026-11-02 12:00 local time. */
const NOON = new Date(2026, 10, 2, 12, 0, 0).getTime();

function memStore(init?: unknown, opts: { getFails?: boolean; setFails?: boolean; keysFail?: boolean; noKeys?: boolean; noticeGetFails?: boolean; } = {}) {
    const mem = new Map<string, unknown>();
    if (init !== undefined) mem.set(USAGE_KEY, init);
    const writes: unknown[] = [];
    /** Every write with its key. */
    const keyed: [string, unknown][] = [];
    const store: UsageStore = {
        get: async key => {
            if (opts.getFails) throw new Error("IndexedDB is gone");
            if (opts.noticeGetFails && key === LAST_NOTICE_KEY) throw new Error("IndexedDB is gone");
            return mem.get(key);
        },
        set: async (key, value) => {
            if (opts.setFails) throw new Error("quota exceeded");
            keyed.push([key, value]);
            if (key === USAGE_KEY) writes.push(value);
            mem.set(key, value);
        },
        ...(opts.noKeys ? {} : {
            keys: async () => {
                if (opts.keysFail) throw new Error("IndexedDB is gone");
                return [...mem.keys()];
            }
        })
    };
    return { store, mem, writes, keyed };
}

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** A usage that is due in every way. */
function dueUsage(): Usage {
    const days = Array.from({ length: 4 }, (_, i) => localDay(NOON - (8 - i) * DAY));
    return { firstAt: NOON - 8 * DAY, days, askedAt: 0, lastErrorAt: 0, origin: "new" };
}

function inputs(over: Partial<ReviewInputs> = {}): ReviewInputs {
    return { usage: dueUsage(), now: NOON, plan: "subscribed", errorTimes: [], typing: false, busySession: false, lastNoticeAt: 0, ...over };
}

afterEach(() => {
    __resetUsage();
});

describe("parseUsage: never trusted, and damage never asks twice", () => {
    it("nothing stored is a fresh start", () => {
        expect(parseUsage(undefined, NOON)).toEqual(freshUsage());
        expect(parseUsage(null, NOON)).toEqual(freshUsage());
    });

    it("anything that is not our shape counts as asked already", () => {
        for (const raw of ["x", 7, true, [], ["2026-11-01"]]) {
            const u = parseUsage(raw, NOON);
            expect(u.askedAt, JSON.stringify(raw)).toBe(NOON);
            expect(reviewDue(inputs({ usage: { ...dueUsage(), askedAt: u.askedAt } }))).toBe(false);
        }
    });

    it("an askedAt that is there but not a time counts as asked", () => {
        for (const askedAt of ["yes", -1, Number.NaN, Number.POSITIVE_INFINITY, {}, null, true]) {
            expect(parseUsage({ firstAt: 1, days: [], askedAt }, NOON).askedAt, String(askedAt)).toBe(NOON);
        }
        expect(parseUsage({ firstAt: 1, days: [], askedAt: 0 }, NOON).askedAt).toBe(0);
        expect(parseUsage({ firstAt: 1, days: [] }, NOON).askedAt).toBe(0);
        expect(parseUsage({ askedAt: 123 }, NOON).askedAt).toBe(123);
    });

    it("keeps only real day strings, once each, sorted, at most the newest 60", () => {
        const many = Array.from({ length: 90 }, (_, i) => localDay(NOON - i * DAY));
        const u = parseUsage({ firstAt: 5, days: [...many, "2026-11-02", "nonsense", 20261102, "2026-1-2", null, "<script>"], askedAt: 0 }, NOON);
        expect(u.days).toHaveLength(USAGE_DAYS_KEPT);
        expect(u.days).toEqual([...u.days].sort());
        expect(new Set(u.days).size).toBe(u.days.length);
        expect(u.days[u.days.length - 1]).toBe(localDay(NOON));
        expect(u.days.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
        expect(u.firstAt).toBe(5);
    });

    it("a firstAt that is not a time is 'not yet'", () => {
        for (const firstAt of ["x", -5, 0, Number.NaN, null]) expect(parseUsage({ firstAt, days: [] }, NOON).firstAt).toBe(0);
    });
});

describe("withDay: one count per local day", () => {
    it("the first count sets firstAt; the same day again changes nothing (same object back)", () => {
        const one = withDay(freshUsage(), NOON);
        expect(one).toEqual({ firstAt: NOON, days: [localDay(NOON)], askedAt: 0, lastErrorAt: 0, origin: "old" });
        expect(withDay(one, NOON + 3_600_000)).toBe(one);
    });

    it("the local midnight, not UTC, starts a new day", () => {
        const late = new Date(2026, 10, 2, 23, 59, 59).getTime();
        const early = new Date(2026, 10, 3, 0, 0, 1).getTime();
        const u = withDay(withDay(freshUsage(), late), early);
        expect(u.days).toEqual(["2026-11-02", "2026-11-03"]);
        expect(localDay(late)).toBe("2026-11-02");
        expect(localDay(early)).toBe("2026-11-03");
    });

    it("a clock set back adds its day in order and never moves firstAt", () => {
        const u = withDay(withDay(freshUsage(), NOON), NOON - 3 * DAY);
        expect(u.firstAt).toBe(NOON);
        expect(u.days).toEqual([localDay(NOON - 3 * DAY), localDay(NOON)]);
    });

    it("never keeps more than 60 days, dropping the oldest", () => {
        let u = freshUsage();
        for (let i = 0; i < 100; i++) u = withDay(u, NOON + i * DAY);
        expect(u.days).toHaveLength(USAGE_DAYS_KEPT);
        expect(u.days[0]).toBe(localDay(NOON + 40 * DAY));
        expect(u.firstAt).toBe(NOON);
    });
});

describe("reviewDue: the whole rule", () => {
    it("due when every condition holds", () => {
        expect(reviewDue(inputs())).toBe(true);
    });

    it("never twice: asked once is asked for good", () => {
        expect(reviewDue(inputs({ usage: { ...dueUsage(), askedAt: 1 } }))).toBe(false);
    });

    it("never without loaded usage (a failed read)", () => {
        expect(reviewDue(inputs({ usage: null }))).toBe(false);
    });

    it("only on a plan that is on and not being sold", () => {
        const all: PlanStateName[] = ["period", "not_started", "subscribed", "pending", "ended", "off", "link"];
        for (const plan of all) expect(reviewDue(inputs({ plan, daysLeft: 3 })), plan).toBe(REVIEW_PLAN_STATES.includes(plan));
        expect([...REVIEW_PLAN_STATES].sort()).toEqual(["not_started", "period", "subscribed"]);
    });

    it("needs four different days: three is not enough", () => {
        const u = dueUsage();
        expect(reviewDue(inputs({ usage: { ...u, days: u.days.slice(1) } }))).toBe(false);
    });

    it("needs four days since the first: one millisecond short is not enough", () => {
        expect(reviewDue(inputs({ usage: { ...dueUsage(), firstAt: NOON - 4 * DAY } }))).toBe(true);
        expect(reviewDue(inputs({ usage: { ...dueUsage(), firstAt: NOON - 4 * DAY + 1 } }))).toBe(false);
        expect(reviewDue(inputs({ usage: { ...dueUsage(), firstAt: 0 } }))).toBe(false);
    });

    it("a clock set back before the first day is not due", () => {
        expect(reviewDue(inputs({ now: dueUsage().firstAt - DAY }))).toBe(false);
    });

    it("a 7-day period: due on day 5 with 4 days used; never on its last day; never once it has ended", () => {
        // The period and firstAt both start with the first translation.
        const start = NOON - 4 * DAY - 3_600_000;
        const days = [0, 1, 2, 4].map(d => localDay(start + d * DAY));
        const usage: Usage = { firstAt: start, days, askedAt: 0, lastErrorAt: 0, origin: "new" };
        const left = (now: number) => Math.max(1, Math.ceil((start + 7 * DAY - now) / DAY));
        expect(left(NOON)).toBe(3);
        expect(reviewDue(inputs({ usage, plan: "period", daysLeft: left(NOON) }))).toBe(true);
        // The last day: the last-day notice and its price come then, never this.
        const lastDay = start + 6 * DAY + 3_600_000;
        expect(left(lastDay)).toBe(1);
        expect(reviewDue(inputs({ usage, now: lastDay, plan: "period", daysLeft: left(lastDay) }))).toBe(false);
        // A period whose days left are not known: not due.
        expect(reviewDue(inputs({ usage, plan: "period" }))).toBe(false);
        expect(reviewDue(inputs({ usage, plan: "period", daysLeft: Number.NaN }))).toBe(false);
        // Ended: being sold.
        expect(reviewDue(inputs({ usage, now: start + 8 * DAY, plan: "ended" }))).toBe(false);
    });

    it("an error stored in an earlier session (lastErrorAt) keeps it away for 24 hours, 'in the future' too", () => {
        expect(reviewDue(inputs({ usage: { ...dueUsage(), lastErrorAt: NOON - 3_600_000 } }))).toBe(false);
        expect(reviewDue(inputs({ usage: { ...dueUsage(), lastErrorAt: NOON - DAY + 1 } }))).toBe(false);
        expect(reviewDue(inputs({ usage: { ...dueUsage(), lastErrorAt: NOON + DAY } }))).toBe(false);
        expect(reviewDue(inputs({ usage: { ...dueUsage(), lastErrorAt: NOON - DAY } }))).toBe(true);
    });

    it("no error code in the last 24 hours, including one 'in the future'", () => {
        const iso = (t: number) => new Date(t).toISOString();
        expect(reviewDue(inputs({ errorTimes: [iso(NOON - DAY + 60_000)] }))).toBe(false);
        expect(reviewDue(inputs({ errorTimes: [iso(NOON + DAY)] }))).toBe(false);
        expect(reviewDue(inputs({ errorTimes: [iso(NOON - DAY - 60_000)] }))).toBe(true);
        // A time that is not a time is ignored rather than trusted.
        expect(reviewDue(inputs({ errorTimes: ["not a time"] }))).toBe(true);
    });

    it("never while typing, never in a session that showed something else", () => {
        expect(reviewDue(inputs({ typing: true }))).toBe(false);
        expect(reviewDue(inputs({ busySession: true }))).toBe(false);
    });
});

describe("the stored days", () => {
    it("counts each day once, writing once a day", async () => {
        const { store, writes, mem } = memStore(freshUsage());
        await loadUsage(NOON, store);
        expect(writes).toEqual([]);
        noteUsageDay(NOON);
        noteUsageDay(NOON + 1000);
        noteUsageDay(NOON + 2000);
        await flush();
        expect(writes).toHaveLength(1);
        noteUsageDay(NOON + DAY);
        await flush();
        expect(writes).toHaveLength(2);
        expect(mem.get(USAGE_KEY)).toEqual({ firstAt: NOON, days: [localDay(NOON), localDay(NOON + DAY)], askedAt: 0, lastErrorAt: 0, origin: "old" });
    });

    it("a read that fails counts nothing and asks nothing this session", async () => {
        const { store, writes } = memStore(undefined, { getFails: true });
        await loadUsage(NOON, store);
        noteUsageDay(NOON);
        await flush();
        expect(currentUsage()).toBeNull();
        expect(writes).toEqual([]);
        expect(await markReviewAsked(NOON)).toBe(false);
    });

    it("a write that fails while counting never throws (the day is kept in memory)", async () => {
        const { store } = memStore(undefined, { setFails: true });
        await loadUsage(NOON, store);
        expect(() => noteUsageDay(NOON)).not.toThrow();
        await flush();
        expect(currentUsage()?.days).toEqual([localDay(NOON)]);
    });

    it("the mark is stored before the request: a failed write shows nothing, and it is not asked again this session", async () => {
        const { store } = memStore(dueUsage(), { setFails: true });
        await loadUsage(NOON, store);
        expect(reviewDue(inputs({ usage: currentUsage() }))).toBe(true);
        expect(await markReviewAsked(NOON)).toBe(false);
        expect(reviewDue(inputs({ usage: currentUsage() }))).toBe(false);
    });

    it("once marked, a restart reads it as asked", async () => {
        const first = memStore(dueUsage());
        await loadUsage(NOON, first.store);
        expect(await markReviewAsked(NOON)).toBe(true);
        __resetUsage();
        const again = memStore(first.mem.get(USAGE_KEY));
        await loadUsage(NOON + DAY, again.store);
        expect(currentUsage()?.askedAt).toBe(NOON);
        expect(reviewDue(inputs({ usage: currentUsage(), now: NOON + DAY }))).toBe(false);
    });

    it("stores no text, no ids, no languages, no codes: only the five fields, and the last notice's time on its own", async () => {
        const { store, mem } = memStore();
        await loadUsage(NOON, store, Promise.resolve(false));
        noteUsageDay(NOON);
        noteUsageError(NOON);
        noteNoticeShown(NOON);
        await flush();
        expect(Object.keys(mem.get(USAGE_KEY) as object).sort()).toEqual(["askedAt", "days", "firstAt", "lastErrorAt", "origin"]);
        expect(mem.get(LAST_NOTICE_KEY)).toBe(NOON);
        expect([...mem.keys()].sort()).toEqual([LAST_NOTICE_KEY, USAGE_KEY].sort());
    });

    it("an error's time survives a restart: the next session is not asked within the day", async () => {
        const first = memStore(dueUsage());
        await loadUsage(NOON, first.store);
        noteUsageError(NOON - 3_600_000);
        await flush();
        __resetUsage();
        const again = memStore(first.mem.get(USAGE_KEY));
        await loadUsage(NOON, again.store);
        expect(currentUsage()?.lastErrorAt).toBe(NOON - 3_600_000);
        expect(reviewDue(inputs({ usage: currentUsage() }))).toBe(false);
        expect(reviewDue(inputs({ usage: currentUsage(), now: NOON + DAY }))).toBe(true);
    });

    it("a burst of errors is one write a minute; memory always has the newest", async () => {
        const { store, writes } = memStore(dueUsage());
        await loadUsage(NOON, store);
        for (let i = 0; i < 50; i++) noteUsageError(NOON + i * 1000);
        await flush();
        expect(writes).toHaveLength(1);
        expect(currentUsage()?.lastErrorAt).toBe(NOON + 49_000);
        noteUsageError(NOON + ERROR_WRITE_EVERY_MS);
        await flush();
        expect(writes).toHaveLength(2);
        // A clock set back writes again rather than waiting a minute it cannot measure.
        noteUsageError(NOON - DAY);
        await flush();
        expect(writes).toHaveLength(3);
    });

    it("an error before the days were read, or after a failed read, stores nothing and never throws", async () => {
        const { store, writes } = memStore(undefined, { getFails: true });
        expect(() => noteUsageError(NOON)).not.toThrow();
        await loadUsage(NOON, store);
        expect(() => noteUsageError(NOON)).not.toThrow();
        await flush();
        expect(writes).toEqual([]);
    });

    it("a write that fails is logged with its cause, never thrown", async () => {
        const { store } = memStore(dueUsage(), { setFails: true });
        await loadUsage(NOON, store);
        __resetLogCalls();
        expect(() => noteUsageError(NOON)).not.toThrow();
        await flush();
        expect(currentUsage()?.lastErrorAt).toBe(NOON);
        expect(logCalls.some(c => c.level === "warn" && String(c.args[0]).includes("last error time could not be stored: quota exceeded"))).toBe(true);
    });

    it("a damaged lastErrorAt reads as an error just now", () => {
        for (const lastErrorAt of ["x", -1, Number.NaN, {}, null]) {
            expect(parseUsage({ firstAt: 1, days: [], askedAt: 0, lastErrorAt }, NOON).lastErrorAt, String(lastErrorAt)).toBe(NOON);
        }
        expect(parseUsage({ firstAt: 1, days: [], askedAt: 0 }, NOON).lastErrorAt).toBe(0);
    });

    it("never counts or writes before it was loaded", async () => {
        const { store, writes } = memStore(freshUsage());
        noteUsageDay(NOON);
        await flush();
        expect(currentUsage()).toBeNull();
        await loadUsage(NOON, store);
        expect(writes).toEqual([]);
        expect(currentUsage()?.days).toEqual([]);
    });
});

/* ------------------------------------------- fewer notices (owner, 0.2.11) -- */

describe("only an install whose Subline began on 0.2.11 or later", () => {
    it("a record without the field (a 0.2.11 test build), or damaged, is old; only the exact \"new\" is new", () => {
        expect(parseUsage({ ...dueUsage(), origin: undefined }, NOON).origin).toBe("old");
        for (const origin of ["NEW", 1, true, {}, null, "old", " new"]) expect(parseUsage({ ...dueUsage(), origin }, NOON).origin, String(origin)).toBe("old");
        expect(parseUsage({ ...dueUsage(), origin: "new" }, NOON).origin).toBe("new");
        expect(freshUsage().origin).toBe("old");
    });

    it("an old install never gets it, however due it is otherwise", () => {
        expect(reviewDue(inputs({ usage: { ...dueUsage(), origin: "old" } }))).toBe(false);
        expect(reviewDue(inputs())).toBe(true);
    });

    it("readPriorData: any Subline key but the usage record is data from before; others' keys are not; a failed or missing read cannot tell", async () => {
        const empty = memStore();
        expect(await readPriorData(empty.store)).toBe(false);
        const own = memStore(dueUsage());
        expect(await readPriorData(own.store)).toBe(false);
        const vencord = memStore();
        vencord.mem.set("Vencord_cloudSecret", "x");
        vencord.mem.set("SomeOtherPlugin_data", 1);
        expect(await readPriorData(vencord.store)).toBe(false);
        for (const key of ["VcTranslate_entitlement", "VcTranslate_translations", "VcTranslate_weeklyStats", "VcTranslate_channels:abc", "VcTranslate_lastNotice"]) {
            const old = memStore();
            old.mem.set(key, 1);
            expect(await readPriorData(old.store), key).toBe(true);
        }
        expect(await readPriorData(memStore(undefined, { keysFail: true }).store)).toBeNull();
        expect(await readPriorData(memStore(undefined, { noKeys: true }).store)).toBeNull();
        const odd = memStore();
        odd.store.keys = async () => "not a list" as any;
        expect(await readPriorData(odd.store)).toBeNull();
    });

    it("the first start with no Subline data at all makes a \"new\" record, stored at once", async () => {
        const { store, mem } = memStore();
        const prior = readPriorData(store);
        await loadUsage(NOON, store, prior);
        expect(currentUsage()?.origin).toBe("new");
        expect((mem.get(USAGE_KEY) as Usage).origin).toBe("new");
        // The next start reads the stored record, whatever keys this start wrote meanwhile.
        __resetUsage();
        mem.set("VcTranslate_entitlement", { ai: true });
        await loadUsage(NOON + DAY, store, readPriorData(store));
        expect(currentUsage()?.origin).toBe("new");
    });

    it("an existing user (older Subline data, no record yet) gets an \"old\" record and never the request", async () => {
        const { store, mem } = memStore();
        mem.set("VcTranslate_entitlement", { ai: true });
        mem.set("VcTranslate_translations", []);
        await loadUsage(NOON, store, readPriorData(store));
        expect(currentUsage()?.origin).toBe("old");
        expect((mem.get(USAGE_KEY) as Usage).origin).toBe("old");
        const u = { ...currentUsage()!, firstAt: NOON - 10 * DAY, days: dueUsage().days };
        expect(reviewDue(inputs({ usage: u }))).toBe(false);
    });

    it("cannot tell (keys fail, no keys(), no answer given, the answer throws): old", async () => {
        for (const prior of [Promise.resolve(null), undefined, Promise.reject(new Error("boom"))]) {
            __resetUsage();
            const { store } = memStore();
            await loadUsage(NOON, store, prior as Promise<boolean | null> | undefined);
            expect(currentUsage()?.origin).toBe("old");
        }
    });

    it("the first record cannot be stored: new in memory this session only (it cannot be asked within 4 days anyway); the next start reads old", async () => {
        const { store, mem } = memStore(undefined, { setFails: true });
        await loadUsage(NOON, store, Promise.resolve(false));
        expect(currentUsage()?.origin).toBe("new");
        expect(mem.has(USAGE_KEY)).toBe(false);
        // Next start: this session's own keys are there now.
        __resetUsage();
        mem.set("VcTranslate_weeklyStats", {});
        const again = memStore();
        for (const [k, v] of mem) again.mem.set(k, v);
        await loadUsage(NOON + DAY, again.store, readPriorData(again.store));
        expect(currentUsage()?.origin).toBe("old");
    });
});

describe("never within 7 days of another Subline notice or window", () => {
    it("7 days to the millisecond: one short is not due", () => {
        expect(REVIEW_NOTICE_QUIET_MS).toBe(7 * DAY);
        expect(reviewDue(inputs({ lastNoticeAt: NOON - 7 * DAY }))).toBe(true);
        expect(reviewDue(inputs({ lastNoticeAt: NOON - 7 * DAY + 1 }))).toBe(false);
        expect(reviewDue(inputs({ lastNoticeAt: NOON - DAY }))).toBe(false);
        expect(reviewDue(inputs({ lastNoticeAt: 0 }))).toBe(true);
    });

    it("a notice \"in the future\" (the clock moved back) is recent; an unknown time asks nothing", () => {
        expect(reviewDue(inputs({ lastNoticeAt: NOON + DAY }))).toBe(false);
        expect(reviewDue(inputs({ lastNoticeAt: null }))).toBe(false);
        expect(reviewDue(inputs({ lastNoticeAt: Number.NaN }))).toBe(false);
        expect(reviewDue(inputs({ lastNoticeAt: undefined as unknown as number }))).toBe(false);
    });

    it("a notice's time is stored at once and read back after a restart", async () => {
        const { store, mem } = memStore(dueUsage());
        await loadUsage(NOON, store);
        expect(lastNoticeTime()).toBe(0);
        noteNoticeShown(NOON - 2 * DAY);
        await flush();
        expect(mem.get(LAST_NOTICE_KEY)).toBe(NOON - 2 * DAY);
        __resetUsage();
        await loadUsage(NOON, store);
        expect(lastNoticeTime()).toBe(NOON - 2 * DAY);
        expect(reviewDue(inputs({ usage: currentUsage(), lastNoticeAt: lastNoticeTime() }))).toBe(false);
        expect(reviewDue(inputs({ usage: currentUsage(), now: NOON + 5 * DAY, lastNoticeAt: lastNoticeTime() }))).toBe(true);
    });

    it("a notice shown BEFORE the stored time is read is never lost, and the newer of the two wins", async () => {
        const { store, mem } = memStore(dueUsage());
        mem.set(LAST_NOTICE_KEY, NOON - 3 * DAY);
        noteNoticeShown(NOON - DAY);
        await loadUsage(NOON, store);
        expect(lastNoticeTime()).toBe(NOON - DAY);
        __resetUsage();
        const older = memStore(dueUsage());
        older.mem.set(LAST_NOTICE_KEY, NOON - DAY);
        noteNoticeShown(NOON - 5 * DAY);
        await loadUsage(NOON, older.store);
        expect(lastNoticeTime()).toBe(NOON - DAY);
    });

    it("a clock set back never moves the time back", async () => {
        const { store } = memStore(dueUsage());
        await loadUsage(NOON, store);
        noteNoticeShown(NOON);
        noteNoticeShown(NOON - 3 * DAY);
        expect(lastNoticeTime()).toBe(NOON);
    });

    it("its read failing asks nothing this session; a damaged stored time reads as just now", async () => {
        const failing = memStore(dueUsage(), { noticeGetFails: true });
        await loadUsage(NOON, failing.store);
        expect(currentUsage()).not.toBeNull();
        expect(lastNoticeTime()).toBeNull();
        expect(reviewDue(inputs({ usage: currentUsage(), lastNoticeAt: lastNoticeTime() }))).toBe(false);
        for (const bad of ["x", -1, Number.NaN, {}, true]) {
            __resetUsage();
            const damaged = memStore(dueUsage());
            damaged.mem.set(LAST_NOTICE_KEY, bad);
            await loadUsage(NOON, damaged.store);
            expect(lastNoticeTime(), String(bad)).toBe(NOON);
        }
    });

    it("a write that fails is logged with its cause and never thrown; memory keeps the time", async () => {
        const { store } = memStore(dueUsage(), { setFails: true });
        await loadUsage(NOON, store);
        __resetLogCalls();
        expect(() => noteNoticeShown(NOON)).not.toThrow();
        await flush();
        expect(lastNoticeTime()).toBe(NOON);
        expect(logCalls.some(c => c.level === "warn" && String(c.args[0]).includes("last notice time could not be stored: quota exceeded"))).toBe(true);
    });
});

describe("settingsShowPriorUse: Vencord's settings outlive Discord's storage", () => {
    const defs = {
        engine: { options: [{ value: "relay", default: true }] },
        installId: { default: "" },
        targetLang: { options: [] },
        plan: { component: () => null },
        sublineCode: { default: "" },
        installBinding: { default: "" },
        accountCodes: { default: {} },
        freeTrialStartedAt: { default: 0 },
        deadCodeSeen: { default: { code: "", at: 0 } },
        remoteOff: { default: [] },
        globalAuto: { default: true },
        catchUpCount: { default: 20 }
    };

    it("only the installer's seeds (an id, a language, the relay), or defaults written by a read: no use", () => {
        expect(settingsShowPriorUse({}, defs)).toBe(false);
        expect(settingsShowPriorUse({ enabled: true, installId: "0123456789abcdef0123456789abcdef", targetLang: "de", engine: "relay" }, defs)).toBe(false);
        expect(settingsShowPriorUse({ sublineCode: "", installBinding: "", accountCodes: {}, freeTrialStartedAt: 0, deadCodeSeen: { code: "", at: 0 }, remoteOff: [], globalAuto: true, catchUpCount: 20 }, defs)).toBe(false);
        // A null where "" is the default is no use either.
        expect(settingsShowPriorUse({ installBinding: null }, defs)).toBe(false);
    });

    it("a code, a link, an account's codes, an old trial, a dead code, the off switch, a changed option, another engine: use", () => {
        for (const [key, value] of [
            ["sublineCode", "slp_x"], ["installBinding", { account: "a", id: "b" }], ["accountCodes", { a: {} }],
            ["freeTrialStartedAt", 5], ["deadCodeSeen", { code: "x", at: 1 }], ["remoteOff", ["messages"]],
            ["globalAuto", false], ["catchUpCount", 50], ["engine", "google"]
        ] as const) {
            expect(settingsShowPriorUse({ [key]: value }, defs), key).toBe(true);
        }
    });

    it("anything that cannot be read is use", () => {
        expect(settingsShowPriorUse(undefined, defs)).toBe(true);
        expect(settingsShowPriorUse({}, null)).toBe(true);
        const cyclic: any = {}; cyclic.self = cyclic;
        expect(settingsShowPriorUse({ accountCodes: cyclic }, defs)).toBe(true);
        expect(settingsShowPriorUse(new Proxy({}, { ownKeys() { throw new Error("x"); }, has() { throw new Error("x"); } }), defs)).toBe(true);
    });

    it("priorUse: settings use wins over the DataStore's answer; otherwise that answer", async () => {
        expect(await priorUse(true, Promise.resolve(false))).toBe(true);
        expect(await priorUse(false, Promise.resolve(false))).toBe(false);
        expect(await priorUse(false, Promise.resolve(true))).toBe(true);
        expect(await priorUse(false, Promise.resolve(null))).toBeNull();
        expect(await priorUse(false, Promise.reject(new Error("x")))).toBeNull();
    });

    it("a first start with settings use and an empty DataStore: the record is old", async () => {
        const { store } = memStore();
        await loadUsage(NOON, store, priorUse(true, readPriorData(store)));
        expect(currentUsage()?.origin).toBe("old");
    });
});
