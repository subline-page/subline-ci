import { describe, expect, it } from "vitest";

import { nameKey, SURFACE_CACHE_KEY, SurfaceCache, surfaceKey, type SurfaceStorage } from "../surfaces/cache";
import {
    SURFACE_FAIL_RETRY_MS, SurfaceService, type SurfaceOutcome, type SurfaceSendOptions
} from "../surfaces/service";

/**
 * Names and pronouns through the surfaces service (spec 0.2.8, decisions 7
 * to 10; cases 26 to 29 and 33; 0.2.9 decision 14). ✦ by themselves since
 * 0.2.9, cached and reused; a runes-only name (askOnly) only on the reader's
 * click, as one forced request that spends the surfaces' allowance; their own
 * setting, and nothing at all while ✦ is off.
 */

function clock() {
    let now = 1_000_000;
    let seq = 0;
    const timers = new Map<number, { at: number; fn: () => void; }>();
    return {
        now: () => now,
        schedule: (fn: () => void, ms: number) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
        cancel: (h: unknown) => { timers.delete(h as number); },
        async advance(ms: number) {
            now += ms;
            for (let pass = 0; pass < 10; pass++) {
                const due = [...timers.entries()].filter(([, t]) => t.at <= now);
                if (due.length === 0) break;
                for (const [id, t] of due) { timers.delete(id); t.fn(); }
                for (let i = 0; i < 20; i++) await Promise.resolve();
            }
            for (let i = 0; i < 20; i++) await Promise.resolve();
        },
        /** Many small steps, so a timer armed by an answer fires within `ms` too. */
        async run(ms: number) {
            for (let t = 0; t < ms; t += 500) await this.advance(500);
        }
    };
}

interface Call { texts: string[]; options?: SurfaceSendOptions; }

function setup(opts: {
    paid?: () => boolean;
    names?: (() => boolean) | null;
    quality?: () => boolean;
    budget?: { remaining(): number; spend(units: number): void; };
    translate?: (texts: string[], options?: SurfaceSendOptions) => Promise<SurfaceOutcome>;
} = {}) {
    const c = clock();
    const mem = new Map<string, unknown>();
    const storage: SurfaceStorage = { get: async k => mem.get(k), set: async (k, v) => { mem.set(k, v); } };
    const cache = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
    const calls: Call[] = [];
    const translate = opts.translate ?? (async (texts: string[]) => texts.map(t => ({ lang: "zh", text: `Q:${t}` })));
    const service = new SurfaceService({
        isPaid: opts.paid ?? (() => true),
        ...(opts.names === null ? {} : { namesAllowed: opts.names ?? (() => true) }),
        ...(opts.quality ? { qualityAllowed: opts.quality } : {}),
        ...(opts.budget ? { budget: opts.budget } : {}),
        targetLang: () => "en",
        locallySkipped: t => /^hello\b/i.test(t),
        translate: async (texts, options) => {
            calls.push({ texts, ...(options ? { options } : {}) });
            return translate(texts, options);
        },
        cache,
        now: c.now,
        schedule: c.schedule,
        cancel: c.cancel
    });
    return { c, cache, service, calls };
}

describe("a name asks ✦ by itself (0.2.9, decision 14)", () => {
    it("a name goes to ✦ once, FORCED (a name in a script the reader cannot read always gets its reading), and its answer is kept", async () => {
        const { c, service, calls } = setup({ quality: () => true });
        expect(service.want("王小明", { name: true })).toBeNull();
        await c.advance(5_000);
        expect(calls).toEqual([{ texts: ["王小明"], options: { force: true } }]);
        expect(service.want("王小明", { name: true })?.quality?.text).toBe("Q:王小明");
        await c.advance(60_000);
        expect(calls).toHaveLength(1);
    });

    it("with ✦ off, a name asks nothing at all (no Google any more)", async () => {
        const { c, service, calls } = setup({ quality: () => false });
        expect(service.want("王小明", { name: true })).toBeNull();
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("a runes-only name (askOnly) is never sent by itself", async () => {
        const { c, service, calls } = setup({ quality: () => true });
        expect(service.want("ᚠᚩᚱᛗᚢᚾᛞ", { name: true, askOnly: true })).toBeNull();
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("cached by text: wanted again from another place, it is never sent again", async () => {
        const { c, service, calls } = setup();
        service.want("王小明", { name: true });
        await c.advance(5_000);
        for (let i = 0; i < 20; i++) service.want(" 王小明 ", { name: true });
        await c.advance(60_000);
        expect(calls).toHaveLength(1);
    });

    it("batched: thirty names wanted at once leave in a handful of requests, not thirty", async () => {
        const { c, service, calls } = setup();
        for (let i = 0; i < 30; i++) service.want(`名字${i}`, { name: true });
        await c.run(60_000);
        expect(calls.reduce((n, x) => n + x.texts.length, 0)).toBe(30);
        expect(calls.length).toBeLessThanOrEqual(6);
    });

    it("a ✦ already cached for that text is shown and nothing more is asked", async () => {
        const { c, cache, service, calls } = setup();
        cache.put(nameKey("王小明", "en"), { quality: { lang: "zh", text: "Wang Xiaoming" } });
        expect(service.want("王小明", { name: true })?.quality?.text).toBe("Wang Xiaoming");
        await c.advance(10_000);
        expect(calls).toEqual([]);
    });

    it("the surfaces' local rules still apply (nothing translatable, already the reader's language)", async () => {
        const { c, service, calls } = setup();
        expect(service.want("hello there", { name: true })).toBeNull();
        await c.advance(10_000);
        expect(calls).toEqual([]);
    });
});

describe("names have their own setting and need a plan (cases 29 and 33)", () => {
    it("names off: no name request at all, while surfaces still work", async () => {
        const { c, service, calls } = setup({ names: () => false });
        expect(service.want("王小明", { name: true })).toBeNull();
        service.want("Bin gleich zurück");
        expect(service.askQuality("王小明")).toBe(false);
        await c.advance(60_000);
        expect(calls.flatMap(x => x.texts)).not.toContain("王小明");
        expect(calls.flatMap(x => x.texts)).toContain("Bin gleich zurück");
    });

    it("a service with no names rule at all never sends a name", async () => {
        const { c, service, calls } = setup({ names: null });
        expect(service.want("王小明", { name: true })).toBeNull();
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("surfaces off but names on: names still go, statuses do not", async () => {
        const { c, service, calls } = setup({ paid: () => false });
        service.want("王小明", { name: true });
        expect(service.want("Bin gleich zurück")).toBeNull();
        await c.advance(60_000);
        expect(calls.flatMap(x => x.texts)).toEqual(["王小明"]);
    });

    it("switched off while queued: the queued names are not sent", async () => {
        let on = true;
        const { c, service, calls } = setup({ names: () => on });
        service.want("王小明", { name: true });
        on = false;
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("a text wanted both as a status and as a name follows the surfaces rule too", async () => {
        let names = true;
        const { c, service, calls } = setup({ names: () => names });
        service.want("王小明", { name: true });
        service.want("王小明");
        names = false;
        await c.advance(60_000);
        expect(calls.flatMap(x => x.texts)).toContain("王小明");
    });

    it("the other order too: a status first, then the same text hovered as a name, names off: still sent as the status", async () => {
        let names = true;
        const { c, service, calls } = setup({ names: () => names });
        service.want("王小明");
        service.want("王小明", { name: true });
        names = false;
        await c.advance(60_000);
        expect(calls.flatMap(x => x.texts)).toEqual(["王小明"]);
    });

    it("wanted only as a name, names off before the flush: not sent (the flag is not lost either way)", async () => {
        let names = true;
        const { c, service, calls } = setup({ names: () => names });
        service.want("王小明", { name: true });
        service.want("王小明", { name: true });
        names = false;
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });
});

describe("peek and waiting: a hover that has not opened sends nothing", () => {
    it("peek never queues", async () => {
        const { c, service, calls } = setup();
        expect(service.peek("王小明")).toBeNull();
        expect(service.waiting("王小明")).toBe(false);
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("waiting while queued and while out, not once answered", async () => {
        let release!: (v: SurfaceOutcome) => void;
        const { c, service } = setup({ translate: () => new Promise(r => { release = r; }) });
        service.want("王小明", { name: true });
        expect(service.waiting("王小明")).toBe(true);
        await c.advance(2_000);   // past the ✦ window: out now
        expect(service.waiting("王小明")).toBe(true);
        release([{ lang: "zh", text: "Wang Xiaoming" }]);
        await c.advance(10);
        expect(service.waiting("王小明")).toBe(false);
        expect(service.peek("王小明")?.quality?.text).toBe("Wang Xiaoming");
    });

    it("peek and waiting take anything without a throw", () => {
        const { service } = setup();
        for (const v of [undefined, null, ""]) {
            expect(service.peek(v as any)).toBeNull();
            expect(service.waiting(v as any)).toBe(false);
            expect(service.askQuality(v as any)).toBe(false);
        }
    });
});

describe("✦ on a name, on the reader's click (case 28)", () => {
    it("one FORCED relay request for that name", async () => {
        const { c, service, calls } = setup({ quality: () => true });
        expect(service.askQuality("Rose")).toBe(true);
        expect(service.waiting("Rose")).toBe(true);
        await c.advance(5_000);
        expect(calls).toEqual([{ texts: ["Rose"], options: { force: true } }]);
        expect(service.peek("Rose")?.quality?.text).toBe("Q:Rose");
    });

    // On this device. The relay still counts the request in the plan's daily
    // count, like every surface request (relay/src/index.ts serveBatch).
    it("spends the surfaces' local daily allowance", async () => {
        const spent: number[] = [];
        const { c, service } = setup({ quality: () => true, budget: { remaining: () => 200, spend: u => { spent.push(u); } } });
        service.askQuality("王小明");
        await c.advance(5_000);
        expect(spent).toEqual([2]);
    });

    it("nothing once today's surfaces allowance is spent", async () => {
        const { c, service, calls } = setup({ quality: () => true, budget: { remaining: () => 0, spend: () => { } } });
        expect(service.canAskQuality()).toBe(false);
        expect(service.askQuality("王小明")).toBe(false);
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("with ✦ off, a click can never ask", async () => {
        const { c, service, calls } = setup({ quality: () => false });
        expect(service.canAskQuality()).toBe(false);
        expect(service.askQuality("王小明")).toBe(false);
        await c.advance(60_000);
        expect(calls).toEqual([]);
    });

    it("never mixed with an ordinary ✦ batch: forced and unforced leave in separate requests", async () => {
        const { c, service, calls } = setup({ quality: () => true });
        service.want("Bin gleich zurück");
        service.askQuality("王小明");
        await c.run(120_000);
        const quality = calls;
        expect(quality).toHaveLength(2);
        const forced = quality.find(x => x.options?.force === true)!;
        const plain = quality.find(x => x.options?.force !== true)!;
        expect(forced.texts).toEqual(["王小明"]);
        expect(plain.texts).toEqual(["Bin gleich zurück"]);
    });

    it("a second click while it is out sends nothing more; a click after the answer sends nothing", async () => {
        let release!: (v: SurfaceOutcome) => void;
        const { c, service, calls } = setup({ quality: () => true, translate: () => new Promise(r => { release = r; }) });
        service.askQuality("王小明");
        await c.advance(2_000);
        expect(service.askQuality("王小明")).toBe(true);
        release([{ lang: "zh", text: "Wang Xiaoming" }]);
        await c.advance(10);
        expect(service.askQuality("王小明")).toBe(true);
        await c.advance(120_000);
        expect(calls).toHaveLength(1);
    });

    it("a failed ✦ can be clicked again at once (the reader asked), and still only one at a time", async () => {
        let answer: SurfaceOutcome = null;
        const { c, service, calls } = setup({ quality: () => true, translate: async () => answer });
        service.askQuality("王小明");
        await c.advance(5_000);
        expect(calls).toHaveLength(1);
        // P9: the relay did not answer, so ✦ counts as down until it does.
        expect(service.canAskQuality()).toBe(false);
        answer = [{ lang: "zh", text: "Wang Xiaoming" }];
        service.want("other", {});   // a later ordinary ✦ answer brings ✦ back
        await c.run(5_000);
        expect(service.canAskQuality()).toBe(true);
        // Well inside the "not now" wait (60 s) of the failed click.
        expect(service.askQuality("王小明")).toBe(true);
        await c.run(5_000);
        expect(calls.filter(x => x.options?.force === true)).toHaveLength(2);
        expect(service.peek("王小明")?.quality?.text).toBe("Wang Xiaoming");
    });

    it("an older relay that skips a forced name: nothing cached, and it may be clicked again later", async () => {
        const { c, cache, service, calls } = setup({ quality: () => true, translate: async () => ["skip"] });
        service.want("ᚠᚩᚱᛗᚢᚾᛞ", { name: true, askOnly: true });
        service.askQuality("ᚠᚩᚱᛗᚢᚾᛞ");
        await c.advance(5_000);
        const entry = cache.get(surfaceKey("ᚠᚩᚱᛗᚢᚾᛞ", "en"));
        expect(entry).toBeUndefined();
        // Not again by itself; a new click after the fail wait may ask again.
        await c.advance(SURFACE_FAIL_RETRY_MS + 1);
        expect(calls).toHaveLength(1);
        service.askQuality("ᚠᚩᚱᛗᚢᚾᛞ");
        await c.advance(5_000);
        expect(calls).toHaveLength(2);
    });

    it("a malformed or thrown answer never throws out of the service", async () => {
        const { c, service } = setup({ quality: () => true, translate: async () => { throw new Error("boom"); } });
        service.askQuality("王小明");
        await c.advance(5_000);
        expect(service.peek("王小明")).toBeNull();
    });

    it("a stopped service sends nothing that was asked", async () => {
        const { c, service, calls } = setup({ quality: () => true });
        service.askQuality("王小明");
        service.want("王小明", { name: true });
        service.stop();
        await c.advance(120_000);
        expect(calls).toEqual([]);
    });
});

describe("a ✦ the reader asked for is marked (decision 9: a name is not its meaning)", () => {
    it("a forced ✦ answer is marked asked; an ordinary surface ✦ for the same text is not, and is never a name's answer", async () => {
        const { c, service } = setup({ quality: () => true });
        service.want("Luna");
        await c.run(10_000);
        expect(service.peek("Luna", false)?.quality?.text).toBe("Q:Luna");
        expect(service.peek("Luna", false)?.asked).toBeUndefined();
        // A status's ✦ is kept apart from a name's: never shown as a name's meaning.
        expect(service.peek("Luna")).toBeNull();
        service.askQuality("Rose");
        await c.run(10_000);
        expect(service.peek("Rose")?.quality?.text).toBe("Q:Rose");
        expect(service.peek("Rose")?.asked).toBe(true);
    });

    it("a click on a name that already has a ✦ marks it asked, with no request, and tells the views", async () => {
        const { c, cache, service, calls } = setup({ quality: () => true });
        // A name's ✦ already here, not marked (kept from before, say).
        cache.put(nameKey("Luna", "en"), { quality: { lang: "es", text: "Q:Luna" } });
        const before = calls.length;
        let told = 0;
        service.subscribe(() => { told++; });
        expect(service.askQuality("Luna")).toBe(true);
        expect(service.peek("Luna")?.asked).toBe(true);
        expect(told).toBe(1);
        // A second click: nothing new to tell.
        expect(service.askQuality("Luna")).toBe(true);
        expect(told).toBe(1);
        await c.run(60_000);
        expect(calls.length).toBe(before);
    });

    it("a skip, or nothing, is never marked asked", async () => {
        const { cache, service } = setup({ quality: () => false });
        cache.put(nameKey("王小明", "en"), { asked: true });
        expect(service.peek("王小明")?.asked).toBeUndefined();
        cache.put(surfaceKey("x", "en"), { skip: true, asked: true });
        expect(cache.get(surfaceKey("x", "en"))?.asked).toBeUndefined();
    });

    it("kept across a restart; a malformed mark on disk drops that row", async () => {
        const mem = new Map<string, unknown>();
        const storage: SurfaceStorage = { get: async k => mem.get(k), set: async (k, v) => { mem.set(k, v); } };
        const c = clock();
        const a = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        a.put(surfaceKey("Rose", "en"), { quality: { lang: "en", text: "Rosa" }, asked: true });
        a.put(surfaceKey("Luna", "en"), { quality: { lang: "es", text: "Moon" } });
        await a.persistNow();
        const rows = mem.get(SURFACE_CACHE_KEY) as Array<[string, any]>;
        rows.push([surfaceKey("Bad", "en"), { quality: { lang: "en", text: "x" }, asked: "yes", at: c.now() }]);
        const b = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        await b.load();
        expect(b.get(surfaceKey("Rose", "en"))?.asked).toBe(true);
        expect(b.get(surfaceKey("Luna", "en"))?.asked).toBeUndefined();
        expect(b.get(surfaceKey("Bad", "en"))).toBeUndefined();
    });
});
