import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    normalizeSurfaceText, SURFACE_CACHE_KEY, SURFACE_CACHE_LEGACY_KEY, SURFACE_CACHE_V2_KEY, SurfaceCache, surfaceKey, type SurfaceStorage
} from "../surfaces/cache";
import {
    appliedTagNames, customStatusText, embedTexts, forwardTexts, messageSurfaceTexts, onboardingHeadingTexts, onboardingOptionTexts,
    pollTexts, replyReference
} from "../surfaces/extract";
import { SurfaceService, type SurfaceOutcome } from "../surfaces/service";
import { displayFor, safe, setSurfaceService, SurfaceLines, TightSwap } from "../surfaces/ui";

/* ------------------------------------------------------------ harness --- */

function memoryStorage() {
    const mem = new Map<string, unknown>();
    const writes: unknown[] = [];
    const storage: SurfaceStorage = {
        get: async key => mem.get(key),
        set: async (key, value) => { writes.push(value); mem.set(key, value); }
    };
    return { mem, writes, storage };
}

/** A clock and a timer queue the test advances by hand. */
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
        pending: () => timers.size
    };
}

function setup(opts: { paid?: () => boolean; quality?: () => boolean; translate?: (texts: string[]) => Promise<SurfaceOutcome>; } = {}) {
    const c = clock();
    const { storage, writes, mem } = memoryStorage();
    const cache = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
    const calls: Array<{ texts: string[]; }> = [];
    const translate = opts.translate ?? (async (texts: string[]) => texts.map(t => ({ lang: "de", text: `Q:${t}` })));
    const service = new SurfaceService({
        isPaid: opts.paid ?? (() => true),
        ...(opts.quality ? { qualityAllowed: opts.quality } : {}),
        targetLang: () => "en",
        locallySkipped: t => /^hello\b/i.test(t),
        translate: async texts => { calls.push({ texts }); return translate(texts); },
        cache,
        now: c.now,
        schedule: c.schedule,
        cancel: c.cancel
    });
    return { c, cache, service, calls, writes, mem, storage };
}

/* -------------------------------------------------------------- cache --- */

describe("surface cache", () => {
    it("keys by normalised text and target language, keeping line breaks", () => {
        expect(normalizeSurfaceText("  Hallo   Welt \n\n  zweite\tZeile ")).toBe("Hallo Welt\n\nzweite Zeile");
        expect(surfaceKey(" Hallo  Welt", "en")).toBe(surfaceKey("Hallo Welt ", "en"));
        expect(surfaceKey("Hallo", "en")).not.toBe(surfaceKey("Hallo", "fr"));
    });

    it("a skip never removes a ✦ line, and a ✦ answer replaces a skip", () => {
        const { cache } = setup();
        cache.put("k", { quality: { lang: "de", text: "Q" } });
        cache.put("k", { skip: true });
        expect(cache.get("k")).toMatchObject({ quality: { text: "Q" } });
        expect(cache.get("k")?.skip).toBeUndefined();
        cache.put("s", { skip: true });
        cache.put("s", { quality: { lang: "de", text: "Q2" } });
        expect(cache.get("s")).toMatchObject({ quality: { text: "Q2" } });
        expect(cache.get("s")?.skip).toBeUndefined();
    });

    it("evicts the least recently used past the limit, and a read counts as use", () => {
        const c = clock();
        const cache = new SurfaceCache({ storage: memoryStorage().storage, now: c.now, schedule: c.schedule, cancel: c.cancel, maxEntries: 3 });
        cache.put("a", { skip: true });
        cache.put("b", { skip: true });
        cache.put("c", { skip: true });
        cache.get("a");
        cache.put("d", { skip: true });
        expect(cache.keys()).toEqual(["c", "a", "d"]);
        expect(cache.get("b")).toBeUndefined();
    });

    it("stops serving entries older than 30 days", async () => {
        const c = clock();
        const cache = new SurfaceCache({ storage: memoryStorage().storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        cache.put("old", { quality: { lang: "de", text: "x" } });
        await c.advance(31 * 24 * 60 * 60 * 1000);
        expect(cache.get("old")).toBeUndefined();
    });

    it("persists once after a quiet period, however many entries changed", async () => {
        const { cache, c, writes } = setup();
        for (let i = 0; i < 50; i++) cache.put(`k${i}`, { quality: { lang: "de", text: `t${i}` } });
        expect(writes).toHaveLength(0);
        await c.advance(2_000);
        expect(writes).toHaveLength(1);
        expect((writes[0] as unknown[]).length).toBe(50);
    });

    it("reloads what it saved in the next session, dropping bad and expired rows", async () => {
        const { cache, c, storage, mem } = setup();
        cache.put(surfaceKey("Hallo Welt", "en"), { quality: { lang: "de", text: "Hello world" } });
        await cache.persistNow();
        const saved = mem.get(SURFACE_CACHE_KEY) as unknown[];
        mem.set(SURFACE_CACHE_KEY, [...saved, ["bad", { at: "x" }], 42, ["old", { at: c.now() - 31 * 24 * 60 * 60 * 1000, skip: true }]]);

        const next = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        await next.load();
        expect(next.get(surfaceKey("Hallo Welt", "en"))?.quality?.text).toBe("Hello world");
        expect(next.size).toBe(1);
    });

    it("v3 (0.2.9): the first load keeps only ✦ answers from the 0.2.8 cache, drops every ≈ line and skip, and empties the old keys", async () => {
        // Worst case: a 0.2.8 cache full of Google lines. None may ever show
        // again; a skip may be Google's verdict, so it is asked of ✦ again.
        const { storage, c, mem } = setup();
        expect(SURFACE_CACHE_KEY).toBe("VcTranslate_surfaceCache_v3");
        const rows: unknown[] = [];
        for (let i = 0; i < 1_500; i++) rows.push([`f${i}`, { at: c.now(), fast: { lang: "de", text: "rough", conf: 0.4 } }]);
        for (let i = 0; i < 300; i++) rows.push([`s${i}`, { at: c.now(), skip: true }]);
        for (let i = 0; i < 200; i++) rows.push([`q${i}`, { at: c.now(), fast: { lang: "de", text: "rough" }, quality: { lang: "de", text: "sharp" }, ...(i === 0 ? { asked: true } : {}) }]);
        mem.set(SURFACE_CACHE_V2_KEY, rows);
        mem.set(SURFACE_CACHE_LEGACY_KEY, [["v1", { at: c.now(), quality: { lang: "de", text: "older" } }]]);
        const cache = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        await cache.load();
        expect(cache.size).toBe(200);
        expect(cache.get("f0")).toBeUndefined();
        expect(cache.get("s0")).toBeUndefined();
        // The ✦ answer stays, its ≈ beside it is gone, the reader's ask is kept.
        expect(cache.get("q0")).toEqual({ quality: { lang: "de", text: "sharp" }, asked: true, at: expect.any(Number) });
        expect((cache.get("q1") as any)?.fast).toBeUndefined();
        await c.advance(2_000);
        await cache.persistNow();
        const saved = mem.get(SURFACE_CACHE_KEY) as [string, any][];
        expect(saved).toHaveLength(200);
        expect(saved.some(([, v]) => v.fast !== undefined)).toBe(false);
        expect(mem.get(SURFACE_CACHE_V2_KEY)).toEqual([]);
        expect(mem.get(SURFACE_CACHE_LEGACY_KEY)).toEqual([]);
        // A later start reads v3 only.
        const again = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        await again.load();
        expect(again.size).toBe(200);
    });

    it("v3: an install that only ever had the 0.2.0 cache migrates from it", async () => {
        const { storage, c, mem } = setup();
        mem.set(SURFACE_CACHE_LEGACY_KEY, [
            ["stale", { at: c.now(), skip: true }],
            ["f", { at: c.now(), fast: { lang: "de", text: "rough" } }],
            ["q", { at: c.now(), quality: { lang: "de", text: "sharp" } }]
        ]);
        const cache = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        await cache.load();
        expect(cache.get("stale")).toBeUndefined();
        expect(cache.get("f")).toBeUndefined();
        expect(cache.get("q")?.quality?.text).toBe("sharp");
        await c.advance(2_000);
        expect(mem.get(SURFACE_CACHE_LEGACY_KEY)).toEqual([]);
    });

    it("a ≈ line in a v3 row (hand-edited, or a downgrade and back) is never loaded", async () => {
        const { storage, c, mem } = setup();
        mem.set(SURFACE_CACHE_KEY, [["k", { at: c.now(), fast: { lang: "de", text: "rough" } }], ["k2", { at: c.now(), skip: true }]]);
        const cache = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        await cache.load();
        expect(cache.get("k")).toBeUndefined();
        expect(cache.get("k2")).toMatchObject({ skip: true });
    });

    it("keeps an entry set this session over the disk copy", async () => {
        const { storage, c, mem } = setup();
        mem.set(SURFACE_CACHE_KEY, [["k", { at: c.now(), quality: { lang: "de", text: "old" } }]]);
        const cache = new SurfaceCache({ storage, now: c.now, schedule: c.schedule, cancel: c.cancel });
        cache.put("k", { quality: { lang: "de", text: "new" } });
        await cache.load();
        expect(cache.get("k")?.quality?.text).toBe("new");
    });
});

/* ------------------------------------------------------------ service --- */

describe("surface service", () => {
    it("an install that may not ask ✦ queues nothing and sends nothing", async () => {
        const { service, calls, c } = setup({ paid: () => false });
        for (let i = 0; i < 50; i++) expect(service.want(`Status Nummer ${i}`)).toBeNull();
        await c.advance(10_000);
        expect(calls).toEqual([]);
        expect(c.pending()).toBe(0);
    });

    it("fifty statuses: two ✦ requests, nothing else", async () => {
        const { service, calls, c } = setup();
        for (let i = 0; i < 50; i++) service.want(`Status Nummer ${i}`);
        for (let i = 0; i < 20; i++) await c.advance(1_500);
        expect(calls).toHaveLength(2);
        expect(calls.flatMap(x => x.texts)).toHaveLength(50);
    });

    it("the same text in many places is one request, and a cached text is none", async () => {
        const { service, calls, c } = setup();
        for (let i = 0; i < 10; i++) service.want("Bin gleich zurück");
        await c.advance(5_000);
        expect(calls.flatMap(x => x.texts)).toEqual(["Bin gleich zurück"]);
        expect(service.want("  Bin gleich   zurück ")).toMatchObject({ quality: { text: "Q:Bin gleich zurück" } });
        await c.advance(5_000);
        expect(calls).toHaveLength(1);
    });

    it("nothing until ✦ lands, then ✦", async () => {
        const { service, c } = setup();
        expect(service.want("Guten Morgen zusammen")).toBeNull();
        await c.advance(400);
        expect(service.want("Guten Morgen zusammen")).toBeNull();
        await c.advance(1_500);
        expect(service.want("Guten Morgen zusammen")).toMatchObject({ quality: { text: "Q:Guten Morgen zusammen" } });
    });

    it("respects the local skip rules: text already in the target language costs nothing", async () => {
        const { service, calls, c } = setup();
        expect(service.want("hello there friends")).toBeNull();
        expect(service.want("   ")).toBeNull();
        await c.advance(5_000);
        expect(calls).toEqual([]);
    });

    it("a ✦ skip is final: cached, and not asked again on every render", async () => {
        const { service, calls, c } = setup({ translate: async texts => texts.map(() => "skip" as const) });
        service.want("ok ok ok");
        await c.advance(2_000);
        for (let i = 0; i < 5; i++) {
            expect(service.want("ok ok ok")).toBeNull();
            await c.advance(2_000);
        }
        expect(calls).toHaveLength(1);
    });

    it("'not now' retries after a minute; a failure waits ten", async () => {
        let answer: SurfaceOutcome = null;
        const { service, calls, c } = setup({ translate: async () => answer });
        service.want("Wir sehen uns morgen");
        await c.advance(2_000);
        const after = calls.length;
        service.want("Wir sehen uns morgen");
        await c.advance(2_000);
        expect(calls.length).toBe(after);
        await c.advance(60_000);
        answer = ["fail"];
        service.want("Wir sehen uns morgen");
        await c.advance(2_000);
        const afterFail = calls.length;
        await c.advance(5 * 60_000);
        service.want("Wir sehen uns morgen");
        await c.advance(2_000);
        expect(calls.length).toBe(afterFail);
    });

    it("sends nothing if the plan changes before the batch leaves", async () => {
        let paid = true;
        const { service, calls, c } = setup({ paid: () => paid });
        service.want("Bis später");
        paid = false;
        await c.advance(5_000);
        expect(calls).toEqual([]);
    });

    it("stop() drops the queue and writes nothing afterwards", async () => {
        const { service, calls, c } = setup();
        service.want("Bis später");
        service.stop();
        await c.advance(5_000);
        expect(calls).toEqual([]);
    });

    it("tells subscribers when something lands", async () => {
        const { service, c } = setup();
        const seen = vi.fn();
        service.subscribe(seen);
        service.want("Bis später");
        await c.advance(2_000);
        expect(seen).toHaveBeenCalled();
    });

    it("an askOnly text (runes) is never sent by itself, only by a ✦ click", async () => {
        const { service, calls, c } = setup();
        (service as any).deps.namesAllowed = () => true;
        expect(service.want("ᚠᚩᚱᛗᚢᚾᛞ", { name: true, askOnly: true })).toBeNull();
        await c.advance(5_000);
        expect(calls).toEqual([]);
        expect(service.askQuality("ᚠᚩᚱᛗᚢᚾᛞ")).toBe(true);
        await c.advance(2_000);
        expect(calls.flatMap(x => x.texts)).toEqual(["ᚠᚩᚱᛗᚢᚾᛞ"]);
    });
});

/* ------------------------------------------------------------ extract --- */

describe("what each surface offers for translation", () => {
    it("embeds: title, description and fields, from the message record's raw fields", () => {
        const texts = embedTexts([{ rawTitle: "Titel", rawDescription: "Beschreibung", fields: [{ rawName: "Name", rawValue: "Wert" }], author: { name: "Bot" } }]);
        expect(texts.map(t => [t.kind, t.text])).toEqual([
            ["embed-title", "Titel"], ["embed-description", "Beschreibung"], ["embed-field", "Name"], ["embed-field", "Wert"]
        ]);
    });

    it("polls: the question and every answer", () => {
        expect(pollTexts({ question: { text: "Pizza oder Pasta?" }, answers: [{ poll_media: { text: "Pizza" } }, { pollMedia: { text: "Pasta" } }] })
            .map(t => t.text)).toEqual(["Pizza oder Pasta?", "Pizza", "Pasta"]);
    });

    it("forwards: the snapshot's text and embeds", () => {
        expect(forwardTexts([{ message: { content: "Schau mal", embeds: [{ rawTitle: "Artikel" }] } }]).map(t => [t.label, t.text]))
            .toEqual([["Forwarded", "Schau mal"], ["Forwarded", "Artikel"]]);
    });

    it("replies: only a REPLY message points at what it quotes", () => {
        expect(replyReference({ type: 19, messageReference: { channel_id: "c", message_id: "m" } })).toEqual({ channelId: "c", messageId: "m" });
        expect(replyReference({ type: 0, messageReference: { channel_id: "c", message_id: "m" } })).toBeNull();
    });

    // 0.2.8: names ARE translated now, but as a hover (surfaces/names.ts),
    // never as a line under the message; this keeps that line free of them.
    it("a message with nothing extra offers nothing, and never its author's name as a line", () => {
        expect(messageSurfaceTexts({ content: "hi", author: { username: "Jürgen" }, embeds: [], poll: null, messageSnapshots: [] })).toEqual([]);
    });

    it("custom status: the state of the CUSTOM_STATUS activity only", () => {
        expect(customStatusText([{ type: 0, name: "Minecraft", state: "Im Menü" }, { type: 4, name: "Custom Status", state: "Bin müde" }])).toBe("Bin müde");
        expect(customStatusText([{ type: 0, name: "Spiel" }])).toBe("");
        expect(customStatusText(undefined)).toBe("");
    });

    it("forum tags: the applied tags' names, looked up on the parent forum", () => {
        const parent = { availableTags: [{ id: "t1", name: "Hilfe" }, { id: "t2", name: "Fehler" }] };
        expect(appliedTagNames({ appliedTags: ["t2", "gone"] }, parent)).toEqual(["Fehler"]);
        expect(appliedTagNames({ appliedTags: ["t1"] }, null)).toEqual([]);
    });

    it("onboarding option card: its title, then its description, as the card shows them", () => {
        expect(onboardingOptionTexts({ title: "日本", description: "日本語チャンネル" }).map(t => t.text)).toEqual(["日本", "日本語チャンネル"]);
        expect(onboardingOptionTexts({ title: "Shooter", description: "" }).map(t => t.text)).toEqual(["Shooter"]);
        expect(onboardingOptionTexts(null)).toEqual([]);
        expect(onboardingOptionTexts({ title: 42 })).toEqual([]);
    });

    describe("onboarding question heading", () => {
        const cards = { type: 0, title: "Was spielst du?", options: [{ title: "Rollenspiele", description: "Lange Abende" }, { title: "Shooter", description: "" }] };
        const dropdown = { ...cards, type: 1 };
        const of = (h: { lines: { text: string; }[]; pairs: { text: string; }[]; }) => ({ lines: h.lines.map(t => t.text), pairs: h.pairs.map(t => t.text) });

        it("option cards carry their own lines: only the question under the heading", () => {
            expect(of(onboardingHeadingTexts(cards, true))).toEqual({ lines: ["Was spielst du?"], pairs: [] });
        });

        it("a drop-down hides its options: each title gets \"original ≈ translation\" under the question, no hidden description", () => {
            expect(of(onboardingHeadingTexts(dropdown, true))).toEqual({ lines: ["Was spielst du?"], pairs: ["Rollenspiele", "Shooter"] });
            expect(of(onboardingHeadingTexts(dropdown, false))).toEqual({ lines: ["Was spielst du?"], pairs: ["Rollenspiele", "Shooter"] });
        });

        it("option cards that are not patched (Discord moved them): every option under the question, with its original", () => {
            expect(of(onboardingHeadingTexts(cards, false))).toEqual({ lines: ["Was spielst du?"], pairs: ["Rollenspiele", "Lange Abende", "Shooter"] });
        });

        it("an unknown type, or missing data, is read as option cards and never throws", () => {
            expect(of(onboardingHeadingTexts({ ...cards, type: 7 }, true))).toEqual({ lines: ["Was spielst du?"], pairs: [] });
            expect(of(onboardingHeadingTexts({ type: 1, title: "Frage", options: "nope" }, true))).toEqual({ lines: ["Frage"], pairs: [] });
            expect(of(onboardingHeadingTexts(null, false))).toEqual({ lines: [], pairs: [] });
        });
    });
});

/* ----------------------------------------------------------------- ui --- */

/** Every string in a rendered tree. */
function text(node: any): string {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    return text(node.children);
}

describe("surface rendering", () => {
    beforeEach(() => setSurfaceService(null));

    it("shows ✦ when it has it, and nothing else, ever (0.2.9: no ≈)", () => {
        expect(displayFor({ at: 0, quality: { lang: "de", text: " Hi " } }, "Hallo")).toEqual({ glyph: "✦", lang: "de", text: "Hi" });
        // An older entry's ≈ line (should one reach memory) is never shown.
        expect(displayFor({ at: 0, fast: { lang: "de", text: "Hi", conf: 0.99 } } as any, "Hallo")).toBeNull();
        expect(displayFor({ at: 0, skip: true }, "Hallo")).toBeNull();
        expect(displayFor(null, "x")).toBeNull();
    });

    it("renders nothing with no service (stopped plugin), and a small line per text with one", async () => {
        expect(SurfaceLines({ texts: [{ kind: "embed-title", label: "Embed", text: "Titel" }] })).toBeNull();
        const { service, c } = setup();
        setSurfaceService(service);
        const texts = [{ kind: "reply" as const, label: "Reply", text: "Titel des Artikels" }];
        SurfaceLines({ texts });
        await c.advance(2_000);
        const out = text(SurfaceLines({ texts }));
        expect(out).toContain("✦ ");
        expect(out).toContain("Q:Titel des Artikels");
    });

    it("with the original: \"original ✦ translation\", for options whose original is not on screen", async () => {
        const { service, c } = setup();
        setSurfaceService(service);
        const texts = [{ kind: "onboarding" as const, label: "Option", text: "Rollenspiele" }];
        expect(SurfaceLines({ texts, withOriginal: true })).toBeNull();
        await c.advance(2_000);
        const root: any = SurfaceLines({ texts, withOriginal: true });
        expect(text(root)).toBe("Rollenspiele ✦ Q:Rollenspiele");
        // The plain form is unchanged.
        expect(text(SurfaceLines({ texts }))).toBe("✦ Q:Rollenspiele");
    });

    it("every kind of line is just the glyph and the translation: no kind word, no language code", async () => {
        const { service, c } = setup();
        setSurfaceService(service);
        const kinds = [
            "embed-title", "embed-description", "embed-field", "poll-question", "poll-answer", "reply", "forward",
            "status", "bio", "topic", "thread-title", "forum-tag", "event", "voice-status", "stage-topic",
            "rule", "guidelines", "onboarding"
        ] as const;
        const texts = kinds.map(k => ({ kind: k, label: `Label-${k}`, text: `Ein Text für ${k}` }));
        SurfaceLines({ texts });
        await c.advance(2_000);
        const root: any = SurfaceLines({ texts });
        const lines: any[] = [root.children].flat(2);
        expect(lines).toHaveLength(kinds.length);
        for (let i = 0; i < kinds.length; i++) {
            expect(text(lines[i])).toBe(`✦ Q:Ein Text für ${kinds[i]}`);
        }
        const all = text(root);
        expect(all).not.toContain("Label-");
        expect(all).not.toContain(" de ");
        expect(all).not.toContain(" · ");
    });

    it("the tight form shows Discord's original until ✦ lands, then \"✦ translation\" in its place, the original as its tooltip", async () => {
        const { service, c, calls } = setup();
        setSurfaceService(service);
        const original = { type: "discord", props: {}, children: [] };
        // Pending: Discord's own child, the very same value.
        expect(TightSwap({ original, text: "Bin müde" })).toBe(original);
        await c.advance(2_000);
        expect(calls).toHaveLength(1);
        const el: any = TightSwap({ original, text: "Bin müde" });
        const shown: any = el.type(el.props);
        expect(shown.props.title).toBe("Bin müde");
        expect(text(shown)).toBe("✦ Q:Bin müde");
    });

    it("a skipped or failed tight text keeps Discord's original", async () => {
        const skip = setup({ translate: async texts => texts.map(() => "skip" as const) });
        setSurfaceService(skip.service);
        const original = "Hallo";
        TightSwap({ original, text: "Wir sehen uns morgen" });
        await skip.c.advance(5_000);
        expect(TightSwap({ original, text: "Wir sehen uns morgen" })).toBe(original);

        const fail = setup({ translate: async texts => texts.map(() => "fail" as const) });
        setSurfaceService(fail.service);
        TightSwap({ original, text: "Wir sehen uns morgen" });
        await fail.c.advance(5_000);
        expect(TightSwap({ original, text: "Wir sehen uns morgen" })).toBe(original);
    });

    it("a throwing surface renders nothing and never breaks the tree", () => {
        const log = vi.fn();
        const render = safe("boom", () => { throw new Error("Discord changed"); }, log);
        expect(render({})).toBeNull();
        expect(log).toHaveBeenCalledTimes(1);
    });
});

describe("surface cost units", () => {
    it("costs 1 + one unit per started 1,000 characters", async () => {
        const { surfaceCost } = await import("../surfaces/service");
        expect(surfaceCost("Bin müde")).toBe(2);
        expect(surfaceCost("x".repeat(1000))).toBe(2);
        expect(surfaceCost("x".repeat(1001))).toBe(3);
        expect(surfaceCost("x".repeat(2000))).toBe(3);
    });
});

describe("without ✦ (✦ off for this account)", () => {
    it("asks for nothing: every surface keeps Discord's original (0.2.9, no Google)", async () => {
        const { service, calls, c } = setup({ quality: () => false });
        expect(service.want("Hallo zusammen", { tight: true })).toBeNull();
        expect(service.want("Guten Morgen")).toBeNull();
        await c.advance(5_000);
        expect(calls).toEqual([]);
        expect(service.qualityAllowed()).toBe(false);
        expect(service.canAskQuality()).toBe(false);
    });

    it("sends a batch that was queued before ✦ went away to nobody", async () => {
        let quality = true;
        const { service, calls, c } = setup({ quality: () => quality });
        service.want("Hallo zusammen", { tight: true });
        quality = false;
        await c.advance(5_000);
        expect(calls).toEqual([]);
    });
});
