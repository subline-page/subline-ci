import { afterEach, describe, expect, it } from "vitest";

import { FUNNEL_EVENTS, HEARD_EVENTS, isFunnelEvent } from "../engines/relay";
import { __resetHeard, HEARD_KEY, HEARD_OPTIONS, heardAsked, heardDue, type HeardInputs, type HeardStore, loadHeard, markHeardAsked } from "../heardFrom";
import type { PlanStateName } from "../planState";
import { HEARD_COPY } from "../upgradeCopy";

/**
 * "WHERE DID YOU HEAR ABOUT SUBLINE?", worst case first: storage that fails,
 * a damaged value, the question while typing or beside another window.
 */

function memStore(init?: unknown, opts: { getFails?: boolean; setFails?: boolean; } = {}) {
    const mem = new Map<string, unknown>();
    if (init !== undefined) mem.set(HEARD_KEY, init);
    const store: HeardStore = {
        get: async key => {
            if (opts.getFails) throw new Error("IndexedDB is gone");
            return mem.get(key);
        },
        set: async (key, value) => {
            if (opts.setFails) throw new Error("quota exceeded");
            mem.set(key, value);
        }
    };
    return { store, mem };
}

const due = (over: Partial<HeardInputs> = {}): boolean =>
    heardDue({ asked: false, translated: true, plan: "period", typing: false, busySession: false, ...over });

afterEach(() => {
    __resetHeard();
});

describe("heardDue", () => {
    it("due once a translation showed, at a quiet moment, on any plan but the Link", () => {
        const plans: PlanStateName[] = ["period", "not_started", "subscribed", "pending", "ended", "off"];
        for (const plan of plans) expect(due({ plan }), plan).toBe(true);
        expect(due({ plan: "link" })).toBe(false);
    });

    it("never when asked, or unknown (a failed read)", () => {
        expect(due({ asked: true })).toBe(false);
        expect(due({ asked: null })).toBe(false);
    });

    it("never before a real translation showed", () => {
        expect(due({ translated: false })).toBe(false);
    });

    it("never while typing, never beside another window or ask", () => {
        expect(due({ typing: true })).toBe(false);
        expect(due({ busySession: true })).toBe(false);
    });
});

describe("the answers", () => {
    it("one answer per heard event, every one a known funnel event, labels from the copy", () => {
        expect(HEARD_OPTIONS.map(o => o.event)).toEqual([...HEARD_EVENTS]);
        for (const o of HEARD_OPTIONS) {
            expect(isFunnelEvent(o.event)).toBe(true);
            expect(FUNNEL_EVENTS).toContain(o.event);
            expect(o.label.trim()).not.toBe("");
        }
        expect(new Set(HEARD_OPTIONS.map(o => o.label)).size).toBe(HEARD_OPTIONS.length);
        expect(HEARD_COPY.title).toBe("Where did you hear about Subline?");
    });
});

describe("the stored mark", () => {
    it("nothing stored: not asked. Anything stored, even damaged, counts as asked", async () => {
        await loadHeard(memStore().store);
        expect(heardAsked()).toBe(false);
        for (const v of [1, "x", null, {}, [], false, 0]) {
            await loadHeard(memStore(v).store);
            expect(heardAsked(), JSON.stringify(v)).toBe(true);
        }
    });

    it("a read that fails leaves it unknown: nothing is asked this session", async () => {
        await loadHeard(memStore(undefined, { getFails: true }).store);
        expect(heardAsked()).toBeNull();
        expect(await markHeardAsked()).toBe(false);
    });

    it("marked before the question: a mark that cannot be stored shows nothing, and it is not asked again this session", async () => {
        await loadHeard(memStore(undefined, { setFails: true }).store);
        expect(await markHeardAsked()).toBe(false);
        expect(heardAsked()).toBe(true);
        expect(await markHeardAsked()).toBe(false);
    });

    it("marked once: true once, then never again, and a restart reads it", async () => {
        const { store, mem } = memStore();
        await loadHeard(store);
        expect(await markHeardAsked(123)).toBe(true);
        expect(await markHeardAsked(456)).toBe(false);
        expect(mem.get(HEARD_KEY)).toBe(123);
        __resetHeard();
        await loadHeard(store);
        expect(heardAsked()).toBe(true);
    });

    it("before it was read, nothing is marked or asked", async () => {
        expect(heardAsked()).toBeNull();
        expect(await markHeardAsked()).toBe(false);
    });
});
