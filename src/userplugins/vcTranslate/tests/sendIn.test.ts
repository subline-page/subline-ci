import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { languageNameRows } from "../languages";
import {
    __resetSendIn, boxHolds, channelLanguages, splitSilent, typedMeanwhile, chooseSendInLang, hasTranslatableText, isTranslatable, loadSendIn, noteChannelLanguage, type OutgoingResult, PANEL_SEARCH_MAX,
    panelLanguages, type PreSendDecision, addsPings, protectTokens, restoreTokens, SEND_IN_CACHE_SIZE, SEND_IN_KEY, SEND_IN_MAX_QUEUE, type SendInBlock, type SendInDeps,
    SendInQueue, sendInLang, sendInOn, searchLanguages, TALLY_HALVE_AT, TranslationCache, turnSendInOff, PANEL_COMMON, PANEL_RECENT_MAX, panelSections, RECENT_KEPT,
    recentLanguages, SEND_IN_RECENT_KEY
} from "../sendIn";
import { SEND_IN_COPY } from "../upgradeCopy";
import {
    __resetYouWrote, __youWroteSize, expectSent, forgetExpected, loadYouWrote, noteMessageCreated, YOU_WROTE_EXPECT_MS, YOU_WROTE_KEY, YOU_WROTE_MAX, youWroteEntry,
    youWroteFor
} from "../youWrote";
import * as DataStore from "./stubs/api-datastore";

/**
 * "Send in [language]" (0.2.11): the rules, worst cases first. One Enter:
 * the box empties at once, the translation is sent to the channel it was
 * typed in, in order; any failure sends nothing and keeps the text.
 */

const CH = "c1";
const OTHER = "c2";
const PASS: PreSendDecision = { action: "pass" };
const CANCEL: PreSendDecision = { action: "cancel" };

/** A relay answer the test settles by hand. */
interface Pending { masked: string; lang: string; resolve(r: OutgoingResult): void; signal: { cancelled: boolean; }; }

interface Harness {
    q: SendInQueue;
    calls: Pending[];
    sent: { channelId: string; content: string; carry: unknown; }[];
    youWrote: { channelId: string; content: string; original: string; lang: string; }[];
    cleared: string[];
    on: Map<string, string>;
    block: { value: SendInBlock | null; };
    clearWorks: { value: boolean; };
    sendThrows: { value: boolean; };
    limitNoted: { count: number; };
    /** Every send and every "You wrote" expectation, in the order made. */
    order: string[];
    unsent: { channelId: string; content: string; }[];
    maxSend: { value: number; };
}

/** `auto`: every request is answered at once with this; otherwise the test answers `calls`. */
function harness(auto?: (masked: string, lang: string) => OutgoingResult, check?: (channelId: string, original: string) => Promise<boolean>): Harness {
    const order: string[] = [];
    const unsent: { channelId: string; content: string; }[] = [];
    const maxSend = { value: 2000 };
    const calls: Pending[] = [];
    const sent: Harness["sent"] = [];
    const youWrote: Harness["youWrote"] = [];
    const cleared: string[] = [];
    const on = new Map<string, string>([[CH, "es"]]);
    const block = { value: null as SendInBlock | null };
    const clearWorks = { value: true };
    const sendThrows = { value: false };
    const limitNoted = { count: 0 };
    const deps: SendInDeps = {
        state: id => (on.has(id) ? { kind: "on", lang: on.get(id)! } : { kind: "off" }),
        blocked: () => block.value,
        translate: (masked, lang, signal) => new Promise<OutgoingResult>(resolve => {
            if (auto) resolve(auto(masked, lang));
            else calls.push({ masked, lang, resolve, signal });
        }),
        noteLimit: () => { limitNoted.count++; block.value = { key: "limit:today", note: SEND_IN_COPY.limit }; },
        clearBox: channelId => {
            if (!clearWorks.value) return false;
            cleared.push(channelId);
            return true;
        },
        send: (channelId, content, carry) => {
            order.push(`send:${content}`);
            if (sendThrows.value) throw new Error("no send");
            sent.push({ channelId, content, carry });
        },
        sent: (channelId, content, original, lang) => { youWrote.push({ channelId, content, original, lang }); order.push(`sent:${content}`); },
        unsent: (channelId, content) => { unsent.push({ channelId, content }); },
        maxSendChars: () => maxSend.value,
        ...(check ? { checkCleared: (channelId: string, original: string) => check(channelId, original) } : {}),
        maxChars: 4000,
        timeoutMs: 8_000,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: h => clearTimeout(h as ReturnType<typeof setTimeout>)
    };
    return { q: new SendInQueue(deps, SEND_IN_COPY), calls, sent, youWrote, cleared, on, block, clearWorks, sendThrows, limitNoted, order, unsent, maxSend };
}

const es = (m: string, lang: string): OutgoingResult => ({ kind: "ok", text: `ES:${m}`, lang });
async function flush() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("addsPings", () => {
    it("flags only pings the reader's text did not have", () => {
        expect(addsPings("hi all", "hola @everyone")).toBe(true);
        expect(addsPings("hi all", "hola @here")).toBe(true);
        expect(addsPings("hi", "hola <@123>")).toBe(true);
        expect(addsPings("hi <@123>", "hola <@123>")).toBe(false);
        expect(addsPings("@here look", "@here mira")).toBe(false);
        expect(addsPings("hi <@123>", "hola <@123> <@123>")).toBe(true);
        expect(addsPings("hi", "hola amigos")).toBe(false);
    });
});

describe("one Enter", () => {
    it("the box empties at once, the translation is sent to the channel it was typed in, with its carry", async () => {
        const h = harness();
        const carry = { reply: "m1" };
        expect(await h.q.onPreSend(CH, "hello friends", carry, false)).toEqual(CANCEL);
        // Cancelled at once, the box emptied before any answer.
        expect(h.cleared).toEqual([CH]);
        expect(h.sent).toEqual([]);
        expect(h.q.view(CH)).toEqual({ kind: "sending", lang: "es" });
        expect(h.calls.map(c => [c.masked, c.lang])).toEqual([["hello friends", "es"]]);
        h.calls[0]!.resolve({ kind: "ok", text: "hola amigos", lang: "en" });
        await flush();
        expect(h.sent).toEqual([{ channelId: CH, content: "hola amigos", carry }]);
        // The language it went out in (the channel's Send in language), for "(sent in Spanish)".
        expect(h.youWrote).toEqual([{ channelId: CH, content: "hola amigos", original: "hello friends", lang: "es" }]);
        expect(h.q.view(CH)).toBeNull();
    });

    it("the same text twice while the first is on its way: one request, both sent in order", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "thanks", {}, false);
        await h.q.onPreSend(CH, "thanks", {}, false);
        expect(h.calls).toHaveLength(1);
        h.calls[0]!.resolve({ kind: "ok", text: "gracias", lang: "en" });
        await flush();
        expect(h.sent.map(m => m.content)).toEqual(["gracias", "gracias"]);
    });

    it("a translation that pings someone the reader did not is never sent", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "hello friends", {}, false);
        h.calls[0]!.resolve({ kind: "ok", text: "@everyone hola amigos", lang: "en" });
        await flush();
        expect(h.sent).toEqual([]);
        expect(h.q.view(CH)).toMatchObject({ kind: "failed" });
    });

    it("Send in off: Discord sends it, nothing is asked, the box is not touched", async () => {
        const h = harness(es);
        expect(await h.q.onPreSend(OTHER, "hello", {}, false)).toEqual(PASS);
        expect(h.calls).toEqual([]);
        expect(h.cleared).toEqual([]);
    });

    it("slash commands, empty messages, only emoji, links, mentions or code: sent as written, no AI", async () => {
        const h = harness(es);
        for (const text of ["/giphy cat", "", "   ", "😂😂", "<@123> <#45>", "https://example.com/a", "`npm i`", "```\nls -la\n```", "<:blob:1> 123 !!"]) {
            expect(await h.q.onPreSend(CH, text, {}, false)).toEqual(PASS);
        }
        expect(h.cleared).toEqual([]);
        expect(h.sent).toEqual([]);
        expect(isTranslatable("hi <@1>")).toBe(true);
    });

    it("text the relay gives back as it is (already in the language) is sent as written, with no 'You wrote' line", async () => {
        const h = harness(m => ({ kind: "ok", text: m, lang: "es" }));
        await h.q.onPreSend(CH, "hola amigos", {}, false);
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["hola amigos"]);
        expect(h.youWrote).toEqual([]);
        const same = harness(() => ({ kind: "same" }));
        await same.q.onPreSend(CH, "hola", {}, false);
        await flush();
        expect(same.sent.map(s => s.content)).toEqual(["hola"]);
    });

    it("the message goes to the channel it was typed in, whatever is open later", async () => {
        const h = harness();
        h.on.set(OTHER, "fr");
        await h.q.onPreSend(CH, "one", "c-carry", false);
        await h.q.onPreSend(OTHER, "two", "o-carry", false);
        h.calls[1]!.resolve({ kind: "ok", text: "deux", lang: "en" });
        h.calls[0]!.resolve({ kind: "ok", text: "uno", lang: "en" });
        await flush();
        expect(h.sent).toEqual([
            { channelId: OTHER, content: "deux", carry: "o-carry" },
            { channelId: CH, content: "uno", carry: "c-carry" }
        ]);
    });
});

describe("order: messages of a channel go out in the order typed", () => {
    it("a later message answered first waits for the earlier one", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", {}, false);
        await h.q.onPreSend(CH, "second message", {}, false);
        await h.q.onPreSend(CH, "third message", {}, false);
        expect(h.calls).toHaveLength(3);
        h.calls[2]!.resolve({ kind: "ok", text: "tercero", lang: "en" });
        h.calls[1]!.resolve({ kind: "ok", text: "segundo", lang: "en" });
        await flush();
        expect(h.sent).toEqual([]);
        h.calls[0]!.resolve({ kind: "ok", text: "primero", lang: "en" });
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["primero", "segundo", "tercero"]);
    });

    it("a message with nothing to translate typed meanwhile waits its turn too", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "see this", {}, false);
        expect(await h.q.onPreSend(CH, "😂", {}, false)).toEqual(CANCEL);
        expect(h.cleared).toEqual([CH, CH]);
        h.calls[0]!.resolve({ kind: "ok", text: "mira esto", lang: "en" });
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["mira esto", "😂"]);
    });

    it("an earlier failure is kept, and a message typed with it is kept behind it: never sent ahead of it", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", { n: 1 }, false);
        await h.q.onPreSend(CH, "second message", { n: 2 }, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.timeout });
        h.calls[1]!.resolve({ kind: "ok", text: "segundo", lang: "en" });
        await flush();
        expect(h.sent).toEqual([]);
        expect(h.q.offered(CH).map(o => [o.original, o.note])).toEqual([
            ["first message", SEND_IN_COPY.timeout], ["second message", SEND_IN_COPY.heldBehind]
        ]);
        expect(h.q.view(CH)).toEqual({ kind: "failed", note: SEND_IN_COPY.timeout, count: 2 });
        // Try again: both, in the order typed; the second from the cache (no second request).
        h.q.retry(CH);
        expect(h.calls).toHaveLength(3);
        expect(h.calls[2]!.masked).toBe("first message");
        h.calls[2]!.resolve({ kind: "ok", text: "primero", lang: "en" });
        await flush();
        expect(h.sent.map(s => [s.content, s.carry])).toEqual([["primero", { n: 1 }], ["segundo", { n: 2 }]]);
    });

    it("held behind a kept message: Send as written sends both in the order typed", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", {}, false);
        await h.q.onPreSend(CH, "second message", {}, false);
        await h.q.onPreSend(CH, "😂", {}, false);
        h.calls[1]!.resolve({ kind: "ok", text: "segundo", lang: "en" });
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        expect(h.sent).toEqual([]);
        h.q.sendAsWritten(CH);
        expect(h.sent.map(s => s.content)).toEqual(["first message", "second message", "😂"]);
    });

    it("a message typed once 'Not sent' is on screen goes normally", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", {}, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        await h.q.onPreSend(CH, "next one", {}, false);
        h.calls[1]!.resolve({ kind: "ok", text: "siguiente", lang: "en" });
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["siguiente"]);
        expect(h.q.offered(CH).map(o => o.original)).toEqual(["first message"]);
    });

    it("Send in turned off with a message still on its way: the next message waits behind it", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "hello there", {}, false);
        h.on.delete(CH);
        expect(await h.q.onPreSend(CH, "plain now", {}, false)).toEqual(CANCEL);
        h.calls[0]!.resolve({ kind: "ok", text: "hola", lang: "en" });
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["hola", "plain now"]);
        expect(h.calls).toHaveLength(1);
    });
});

describe("a failure sends nothing and keeps the text", () => {
    const cases: [string, OutgoingResult, string][] = [
        ["relay down or refused", { kind: "fail", note: SEND_IN_COPY.failed }, SEND_IN_COPY.failed],
        ["AI paused", { kind: "fail", note: SEND_IN_COPY.paused }, SEND_IN_COPY.paused],
        ["an empty answer", { kind: "ok", text: "   ", lang: "en" }, SEND_IN_COPY.failed],
        ["a dropped mention", { kind: "ok", text: "hola", lang: "en" }, SEND_IN_COPY.tokensLost]
    ];
    for (const [name, answer, note] of cases) {
        it(name, async () => {
            const h = harness(() => answer);
            const text = name === "a dropped mention" ? "hi <@123> there" : "hi there";
            await h.q.onPreSend(CH, text, { r: 1 }, false);
            await flush();
            expect(h.sent).toEqual([]);
            expect(h.q.view(CH)).toEqual({ kind: "failed", note, count: 1 });
            expect(h.q.offered(CH)).toEqual([{ original: text, carry: { r: 1 }, lang: "es", note }]);
        });
    }

    it("timeout (8 s): nothing sent, and a late answer is never sent", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "are you there", {}, false);
        await vi.advanceTimersByTimeAsync(7_999);
        expect(h.q.view(CH)?.kind).toBe("sending");
        await vi.advanceTimersByTimeAsync(1);
        expect(h.calls[0]!.signal.cancelled).toBe(true);
        expect(h.q.view(CH)).toEqual({ kind: "failed", note: SEND_IN_COPY.timeout, count: 1 });
        h.calls[0]!.resolve({ kind: "ok", text: "estás ahí", lang: "en" });
        await flush();
        expect(h.sent).toEqual([]);
    });

    it("the kept text survives new messages; Try again sends the translation; Send as written sends the original", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "good morning", { r: "a" }, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        // The reader types something new meanwhile: the kept one stays.
        await h.q.onPreSend(CH, "anyone here", {}, false);
        h.calls[1]!.resolve({ kind: "ok", text: "alguien", lang: "en" });
        await flush();
        expect(h.q.offered(CH).map(o => o.original)).toEqual(["good morning"]);
        const clearsBefore = h.cleared.length;
        h.q.retry(CH);
        // Try again never touches the box (the reader may be typing).
        expect(h.cleared.length).toBe(clearsBefore);
        h.calls[2]!.resolve({ kind: "ok", text: "buenos días", lang: "en" });
        await flush();
        expect(h.sent.at(-1)).toEqual({ channelId: CH, content: "buenos días", carry: { r: "a" } });
        expect(h.q.view(CH)).toBeNull();

        await h.q.onPreSend(CH, "see you", {}, false);
        h.calls[3]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        h.q.sendAsWritten(CH);
        expect(h.sent.at(-1)).toMatchObject({ content: "see you" });
        expect(h.youWrote.map(y => y.original)).not.toContain("see you");
        expect(h.q.view(CH)).toBeNull();
    });

    it("several kept: the line counts them; the actions take them all, in order", async () => {
        const h = harness(() => ({ kind: "fail", note: SEND_IN_COPY.failed }));
        await h.q.onPreSend(CH, "one thing", {}, false);
        await h.q.onPreSend(CH, "two things", {}, false);
        await flush();
        expect(h.q.view(CH)).toEqual({ kind: "failed", note: SEND_IN_COPY.failed, count: 2 });
        h.q.sendAsWritten(CH);
        expect(h.sent.map(s => s.content)).toEqual(["one thing", "two things"]);
    });

    it("too long: never asked, kept", async () => {
        const h = harness(es);
        await h.q.onPreSend(CH, "a".repeat(4001), {}, false);
        expect(h.calls).toEqual([]);
        expect(h.q.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.tooLong });
    });

    it("the box could not be emptied: nothing is asked or sent, the text stays in the box", async () => {
        const h = harness(es);
        h.clearWorks.value = false;
        expect(await h.q.onPreSend(CH, "hello", {}, false)).toEqual(CANCEL);
        await flush();
        expect(h.sent).toEqual([]);
        expect(h.q.offered(CH)).toEqual([]);
        expect(h.q.view(CH)).toEqual({ kind: "note", text: SEND_IN_COPY.boxNotCleared });
    });

    it("Discord would not take the send: kept, never lost", async () => {
        const h = harness(es);
        h.sendThrows.value = true;
        await h.q.onPreSend(CH, "hello", {}, false);
        await flush();
        expect(h.q.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.sendFailed });
        expect(h.q.offered(CH)[0]!.original).toBe("hello");
    });

    it("too many at once: the extra one is kept, never sent untranslated", async () => {
        const h = harness();
        for (let i = 0; i < SEND_IN_MAX_QUEUE; i++) await h.q.onPreSend(CH, `message ${i}`, {}, false);
        await h.q.onPreSend(CH, "one more", {}, false);
        expect(h.calls).toHaveLength(SEND_IN_MAX_QUEUE);
        expect(h.q.offered(CH)).toMatchObject([{ original: "one more", note: SEND_IN_COPY.tooMany }]);
    });

    it("the plugin stops: nothing on its way is sent", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "hello", {}, false);
        h.q.reset();
        h.calls[0]!.resolve({ kind: "ok", text: "hola", lang: "en" });
        await flush();
        expect(h.sent).toEqual([]);
    });
});

describe("the cache", () => {
    it("the same text into the same language is never asked twice; each message keeps its own mentions", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "thanks <@1>", {}, false);
        h.calls[0]!.resolve({ kind: "ok", text: "gracias {0}", lang: "en" });
        await flush();
        await h.q.onPreSend(CH, "thanks  <@2>", {}, false);
        await flush();
        expect(h.calls).toHaveLength(1);
        expect(h.sent.map(s => s.content)).toEqual(["gracias <@1>", "gracias <@2>"]);
        // Another language is another request.
        h.on.set(CH, "fr");
        await h.q.onPreSend(CH, "thanks <@1>", {}, false);
        expect(h.calls).toHaveLength(2);
    });

    it("a failure is never cached", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "hello", {}, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        await h.q.onPreSend(CH, "hello", {}, false);
        expect(h.calls).toHaveLength(2);
    });

    it("LRU, capped", () => {
        const c = new TranslationCache(3);
        c.set("es", "a", "A");
        c.set("es", "b", "B");
        c.set("es", "c", "C");
        expect(c.get("es", "a")).toBe("A");
        c.set("es", "d", "D");
        expect(c.get("es", "b")).toBeUndefined();
        expect(c.get("es", "a")).toBe("A");
        expect(c.size).toBe(3);
        expect(SEND_IN_CACHE_SIZE).toBeGreaterThan(0);
    });
});

describe("the daily limit and no AI", () => {
    it("the relay says send_in_limit: that message is kept and the reader told once; then messages go as written, no AI", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "hello friends", {}, false);
        h.calls[0]!.resolve({ kind: "limit" });
        await flush();
        expect(h.limitNoted.count).toBe(1);
        expect(h.sent).toEqual([]);
        expect(h.q.view(CH)).toEqual({ kind: "failed", note: SEND_IN_COPY.limit, count: 1 });
        // Next message: as written, no request.
        expect(await h.q.onPreSend(CH, "how are you", {}, false)).toEqual(PASS);
        expect(h.calls).toHaveLength(1);
        // Try again at the limit asks nothing; the text stays kept.
        h.q.retry(CH);
        expect(h.calls).toHaveLength(1);
        expect(h.q.offered(CH)).toHaveLength(1);
        // A new day is a new reason: told again once.
        h.block.value = { key: "limit:tomorrow", note: SEND_IN_COPY.limit };
        expect(await h.q.onPreSend(CH, "still here", {}, false)).toEqual(CANCEL);
        expect(h.q.offered(CH).map(o => o.original)).toEqual(["hello friends", "still here"]);
    });

    it("no AI: the first message is kept with the reason; the next go as written", async () => {
        const h = harness(es);
        h.block.value = { key: "noAi", note: SEND_IN_COPY.noAi };
        expect(await h.q.onPreSend(CH, "hello", {}, false)).toEqual(CANCEL);
        expect(h.q.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.noAi });
        expect(await h.q.onPreSend(CH, "bye", {}, false)).toEqual(PASS);
        expect(h.sent).toEqual([]);
    });
});

describe("messages with files (Discord's own send, held)", () => {
    it("the translation is put in the message Discord sends; the box waits for it", async () => {
        const h = harness();
        const p = h.q.onPreSend(CH, "look at this", {}, true);
        await flush();
        expect(h.cleared).toEqual([]);
        expect(h.q.view(CH)).toEqual({ kind: "sending", lang: "es" });
        h.calls[0]!.resolve({ kind: "ok", text: "mira esto", lang: "en" });
        expect(await p).toEqual({ action: "pass", content: "mira esto" });
        expect(h.sent).toEqual([]);
        expect(h.youWrote).toEqual([{ channelId: CH, content: "mira esto", original: "look at this", lang: "es" }]);
    });

    it("a failure cancels: text and files stay in the box; Enter again tries again; Send as written arms the next Enter", async () => {
        const h = harness();
        const p = h.q.onPreSend(CH, "look at this", {}, true);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        expect(await p).toEqual(CANCEL);
        expect(h.q.view(CH)).toEqual({ kind: "boxFailed", note: SEND_IN_COPY.failed });
        // Enter again: translated again.
        const again = h.q.onPreSend(CH, "look at this", {}, true);
        await flush();
        h.calls[1]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        expect(await again).toEqual(CANCEL);
        expect(h.q.armBypass(CH)).toBe(true);
        expect(await h.q.onPreSend(CH, "look at this", {}, true)).toEqual(PASS);
        expect(h.calls).toHaveLength(2);
        expect(h.q.view(CH)).toBeNull();
    });

    it("Enter again while it is on its way: cancelled, no second request", async () => {
        const h = harness();
        const p = h.q.onPreSend(CH, "look at this", {}, true);
        await flush();
        expect(await h.q.onPreSend(CH, "look at this", {}, true)).toEqual(CANCEL);
        expect(h.calls).toHaveLength(1);
        h.calls[0]!.resolve({ kind: "ok", text: "mira", lang: "en" });
        await p;
    });

    it("held behind earlier text messages of the channel, so the order holds", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", {}, false);
        const files = h.q.onPreSend(CH, "📎", {}, true);
        let done = false;
        void files.then(() => { done = true; });
        await flush();
        expect(done).toBe(false);
        h.calls[0]!.resolve({ kind: "ok", text: "primero", lang: "en" });
        expect(await files).toEqual(PASS);
        expect(h.sent.map(s => s.content)).toEqual(["primero"]);
    });
});

describe("protected tokens", () => {
    const SAMPLE = "hey <@123> and <@!45> in <#678> for <@&9>, see https://ex.com/a_(b)?q=1. "
        + "<:blob:111> <a:dance:222> <t:1700000000:R> </ping:333> <https://no.embed> @everyone `npm i` ```\ncode https://in.code\n``` {0}";

    it("every mention, emoji, link, code and placeholder-looking text is masked, in order", () => {
        const { masked, tokens } = protectTokens(SAMPLE);
        expect(tokens).toEqual([
            "<@123>", "<@!45>", "<#678>", "<@&9>", "https://ex.com/a_(b)?q=1", "<:blob:111>", "<a:dance:222>", "<t:1700000000:R>",
            "</ping:333>", "<https://no.embed>", "@everyone", "`npm i`", "```\ncode https://in.code\n```", "{0}"
        ]);
        expect(masked).toBe("hey {0} and {1} in {2} for {3}, see {4}. {5} {6} {7} {8} {9} {10} {11} {12} {13}");
    });

    it("survive a translation that moves them, exactly as written", async () => {
        const h = harness(masked => ({ kind: "ok", text: `ES ${masked.split(" ").reverse().join(" ")}`, lang: "en" }));
        await h.q.onPreSend(CH, SAMPLE, {}, false);
        await flush();
        const out = h.sent[0]!.content;
        for (const t of protectTokens(SAMPLE).tokens) expect(out).toContain(t);
    });

    it("a dropped, doubled or invented placeholder is refused", () => {
        const tokens = ["<@1>", "<@2>"];
        expect(restoreTokens("{1} y {0}", tokens)).toBe("<@2> y <@1>");
        expect(restoreTokens("{0} solo", tokens)).toBeNull();
        expect(restoreTokens("{0} {0} {1}", tokens)).toBeNull();
        expect(restoreTokens("{0} {1} {2}", tokens)).toBeNull();
        expect(restoreTokens("sin nada", [])).toBe("sin nada");
    });

    it("a link's closing punctuation stays text", () => {
        expect(protectTokens("look: https://a.b/c.").tokens).toEqual(["https://a.b/c"]);
    });

    it("anything translatable at all: letters left after the tokens", () => {
        expect(hasTranslatableText("<@1> ok")).toBe(true);
        expect(hasTranslatableText("<@1> <#2> 😂 123")).toBe(false);
        expect(hasTranslatableText("привет")).toBe(true);
    });
});

describe("the panel's languages", () => {
    beforeEach(() => {
        __resetSendIn();
        DataStore.__reset();
    });

    it("up to 4 languages Subline translated in this channel, most used first, never the reader's own", () => {
        for (const [code, n] of [["es", 5], ["fr", 4], ["de", 3], ["ja", 2], ["ko", 1], ["en", 9]] as const) {
            for (let i = 0; i < n; i++) noteChannelLanguage(CH, code, "en");
        }
        expect(panelLanguages(CH, "en")).toEqual(["es", "fr", "de", "ja"]);
    });

    it("a thread falls back to its parent's languages; nothing known: no buttons (only the search)", () => {
        noteChannelLanguage("parent", "de", "en");
        noteChannelLanguage("thread", "my", "en");
        expect(panelLanguages("thread", "en", "parent")).toEqual(["my", "de"]);
        expect(panelLanguages("nothing", "en")).toEqual([]);
    });

    it("the search finds a language by its English or own name, accents or not, never the reader's own; every match (the list scrolls)", () => {
        const rows = languageNameRows();
        expect(searchLanguages("burm", rows, "en").map(r => r.code)[0]).toBe("my");
        expect(searchLanguages("espanol", rows, "en").map(r => r.code)).toContain("es");
        expect(searchLanguages("Deutsch", rows, "en").map(r => r.code)[0]).toBe("de");
        expect(searchLanguages("eng", rows, "en").map(r => r.code)).not.toContain("en");
        // Every match, no cap: "a" is in most names.
        expect(PANEL_SEARCH_MAX).toBe(Number.POSITIVE_INFINITY);
        const a = searchLanguages("a", rows, "en").map(r => r.code);
        expect(a.length).toBeGreaterThan(40);
        expect(a).toEqual(expect.arrayContaining(["ar", "es", "ja", "ka"]));
        expect(a).not.toContain("en");
        expect(new Set(a).size).toBe(a.length);
        expect(searchLanguages("  ", rows, "en")).toEqual([]);
        expect(searchLanguages("zzzz", rows, "en")).toEqual([]);
    });
});

describe("the channel's choice", () => {
    beforeEach(() => {
        __resetSendIn();
        DataStore.__reset();
    });

    it("choosing a language turns Send in on there and is remembered across a restart; Off turns it off", async () => {
        expect(chooseSendInLang(CH, "my")).toBe(true);
        expect(chooseSendInLang(CH, "klingon")).toBe(false);
        expect(sendInOn(CH)).toBe(true);
        expect(sendInLang(CH)).toBe("my");
        await vi.advanceTimersByTimeAsync(3_000);
        const stored = await DataStore.get<Record<string, any>>(SEND_IN_KEY);
        expect(stored?.[CH]).toMatchObject({ on: true, lang: "my" });
        __resetSendIn();
        await DataStore.set(SEND_IN_KEY, stored);
        await loadSendIn();
        expect(sendInOn(CH)).toBe(true);
        turnSendInOff(CH);
        expect(sendInOn(CH)).toBe(false);
        expect(sendInLang(CH)).toBe("my");
    });

    it("an old entry on without a language is off", async () => {
        await DataStore.set(SEND_IN_KEY, { [CH]: { on: true, at: 1 } });
        await loadSendIn();
        expect(sendInOn(CH)).toBe(false);
    });

    it("the tally follows the recent chat (halved past its cap)", () => {
        for (let i = 0; i < TALLY_HALVE_AT; i++) noteChannelLanguage(CH, "es", "en");
        for (let i = 0; i < TALLY_HALVE_AT; i++) noteChannelLanguage(CH, "fr", "en");
        expect(channelLanguages(CH, "en")[0]).toBe("fr");
    });
});

describe("the panel's sections (owner, 0.2.11: languages at once)", () => {
    beforeEach(() => {
        __resetSendIn();
        DataStore.__reset();
    });

    it("this channel's (4 most used), then chosen before (5 newest), then common; each once, never the reader's own, empty sections left out", () => {
        for (const [code, n] of [["my", 5], ["es", 4], ["fr", 3], ["de", 2], ["ja", 1]] as const) {
            for (let i = 0; i < n; i++) noteChannelLanguage(CH, code, "en");
        }
        // Nothing chosen yet: the channel's, then the common ones.
        expect(panelSections(CH, "en").map(sec => sec.key)).toEqual(["channel", "common"]);
        for (const code of ["ko", "sw", "es", "uk", "zu", "am", "hy"]) chooseSendInLang(`other-${code}`, code);
        const sections = panelSections(CH, "en");
        expect(sections.map(sec => sec.key)).toEqual(["channel", "recent", "common"]);
        expect(sections[0]!.codes).toEqual(["my", "es", "fr", "de"]);
        // Newest first, 5 of them, es (already listed) skipped.
        expect(PANEL_RECENT_MAX).toBe(5);
        expect(sections[1]!.codes).toEqual(["hy", "am", "zu", "uk"]);
        expect(sections[2]!.codes).toEqual(PANEL_COMMON.filter(c => !["my", "es", "fr", "de", "hy", "am", "zu", "uk", "en"].includes(c)));
        const all = sections.flatMap(sec => sec.codes);
        expect(new Set(all).size).toBe(all.length);
        expect(panelSections("empty", "en").map(sec => sec.key)).toEqual(["recent", "common"]);
    });

    it("the reader's own language is never in any section; a region tag counts as the language", () => {
        noteChannelLanguage(CH, "pt", "en");
        chooseSendInLang("x", "pt");
        const all = panelSections(CH, "pt-BR").flatMap(sec => sec.codes);
        expect(all).not.toContain("pt");
        expect(all).toContain("es");
    });

    it("the language Send in is on in is always listed (first in Recent when no section has it)", () => {
        const sections = panelSections(CH, "en", null, "yo");
        expect(sections.find(sec => sec.key === "recent")!.codes[0]).toBe("yo");
        // Already in a section: not twice.
        noteChannelLanguage(CH, "es", "en");
        const again = panelSections(CH, "en", null, "es").flatMap(sec => sec.codes);
        expect(again.filter(c => c === "es")).toHaveLength(1);
        // A value that is not a language is ignored.
        expect(panelSections(CH, "en", null, "klingon").flatMap(sec => sec.codes)).not.toContain("klingon");
    });

    it("a thread lists its parent's languages after its own", () => {
        noteChannelLanguage("thread", "my", "en");
        noteChannelLanguage("parent", "de", "en");
        expect(panelSections("thread", "en", "parent")[0]!.codes).toEqual(["my", "de"]);
    });

    it("Recent: newest first, once each, at most 12, stored and read back after a restart", async () => {
        for (let i = 0; i < 15; i++) chooseSendInLang(`c${i}`, ["es", "fr", "de", "ja", "ko", "zh", "it", "id", "vi", "pl", "nl", "uk", "th", "fil", "fa"][i]!);
        chooseSendInLang("again", "fr");
        expect(RECENT_KEPT).toBe(12);
        expect(recentLanguages()).toHaveLength(12);
        expect(recentLanguages()[0]).toBe("fr");
        expect(recentLanguages().filter(c => c === "fr")).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(3_000);
        const stored = await DataStore.get<string[]>(SEND_IN_RECENT_KEY);
        expect(stored).toEqual(recentLanguages());
        __resetSendIn();
        expect(recentLanguages()).toEqual([]);
        await loadSendIn();
        expect(recentLanguages()).toEqual(stored);
    });

    it("nothing stored yet (the first 0.2.11 builds): seeded from the languages chosen in channels, most recent first; junk dropped", async () => {
        await DataStore.set(SEND_IN_KEY, { a: { on: false, lang: "es", at: 1 }, b: { on: true, lang: "my", at: 5 }, c: { at: 9 } });
        await loadSendIn();
        expect(recentLanguages()).toEqual(["my", "es"]);
        __resetSendIn();
        await DataStore.set(SEND_IN_RECENT_KEY, ["fr", "klingon", 5, null, "fr", "de"]);
        await loadSendIn();
        expect(recentLanguages()).toEqual(["fr", "de"]);
    });
});

describe("You wrote (local only)", () => {
    beforeEach(() => {
        __resetYouWrote();
        DataStore.__reset();
    });
    const msg = (id: string, content: string, author = "me", channel_id = CH) => ({ id, channel_id, content, author: { id: author } });

    it("the reader's own message with the sent text gets the line; Discord's local copy and the real one both", () => {
        expectSent(CH, "hola amigos", "hello friends", 1_000);
        expect(noteMessageCreated(msg("nonce1", "hola amigos"), "me", true, 1_100)).toBe(true);
        expect(noteMessageCreated(msg("real1", "hola  amigos"), "me", false, 1_200)).toBe(true);
        expect(youWroteFor("nonce1")).toBe("hello friends");
        expect(youWroteFor("real1")).toBe("hello friends");
        // Used up: the same text again later is not matched.
        expect(noteMessageCreated(msg("real2", "hola amigos"), "me", false, 1_300)).toBe(false);
    });

    it("keeps the language it was sent in (for \"(sent in Turkish)\"), stored and read back; rows from before it are read with no language", async () => {
        expectSent(CH, "merhaba", "hello", 1_000, "tr");
        noteMessageCreated(msg("r1", "merhaba"), "me", false, 1_100);
        expect(youWroteEntry("r1")).toEqual({ original: "hello", lang: "tr" });
        expectSent(CH, "hola", "hi", 1_000);
        noteMessageCreated(msg("r2", "hola"), "me", false, 1_100);
        expect(youWroteEntry("r2")).toEqual({ original: "hi", lang: null });
        await vi.advanceTimersByTimeAsync(3_000);
        const stored = await DataStore.get<unknown[]>(YOU_WROTE_KEY);
        expect(stored).toEqual([["r1", "hello", "tr"], ["r2", "hi"]]);
        __resetYouWrote();
        await DataStore.set(YOU_WROTE_KEY, [["old", "typed"], ["r1", "hello", "tr"], ["bad", "x", 5]]);
        await loadYouWrote();
        expect(youWroteEntry("old")).toEqual({ original: "typed", lang: null });
        expect(youWroteEntry("r1")).toEqual({ original: "hello", lang: "tr" });
        expect(youWroteEntry("bad")).toEqual({ original: "x", lang: null });
        expect(youWroteEntry(undefined)).toBeUndefined();
    });

    it("never someone else's message, another channel's, or after the wait", () => {
        expectSent(CH, "hola", "hi", 0);
        expect(noteMessageCreated(msg("x", "hola", "someone"), "me", false, 10)).toBe(false);
        expect(noteMessageCreated(msg("y", "hola", "me", OTHER), "me", false, 10)).toBe(false);
        expect(noteMessageCreated(msg("z", "hola"), "me", false, YOU_WROTE_EXPECT_MS + 1)).toBe(false);
        expect(youWroteFor("x")).toBeUndefined();
    });

    it("capped at the newest 500, and kept across a restart", async () => {
        for (let i = 0; i < YOU_WROTE_MAX + 20; i++) {
            expectSent(CH, `t${i}`, `o${i}`, i);
            noteMessageCreated(msg(`m${i}`, `t${i}`), "me", false, i);
        }
        expect(__youWroteSize()).toBe(YOU_WROTE_MAX);
        expect(youWroteFor("m0")).toBeUndefined();
        expect(youWroteFor(`m${YOU_WROTE_MAX + 19}`)).toBe(`o${YOU_WROTE_MAX + 19}`);
        await vi.advanceTimersByTimeAsync(3_000);
        const stored = await DataStore.get<unknown[]>(YOU_WROTE_KEY);
        expect(stored).toHaveLength(YOU_WROTE_MAX);
        __resetYouWrote();
        await DataStore.set(YOU_WROTE_KEY, stored);
        await loadYouWrote();
        expect(youWroteFor(`m${YOU_WROTE_MAX + 19}`)).toBe(`o${YOU_WROTE_MAX + 19}`);
        expect(__youWroteSize()).toBe(YOU_WROTE_MAX);
    });
});


describe("review fixes (0.2.11)", () => {
    it("a translation longer than Discord takes is kept, never sent (2000, or 4000 with Nitro)", async () => {
        const long = (m: string): OutgoingResult => ({ kind: "ok", text: m.repeat(3), lang: "en" });
        const h = harness(long);
        const text = "a long message ".repeat(60).trim(); // 899 chars → 2697
        await h.q.onPreSend(CH, text, { r: 1 }, false);
        await flush();
        expect(h.sent).toEqual([]);
        expect(h.q.offered(CH)).toEqual([{ original: text, carry: { r: 1 }, lang: "es", note: SEND_IN_COPY.tooLongOut }]);
        expect(h.youWrote).toEqual([]);
        // With Nitro's 4000 it goes.
        const n = harness(long);
        n.maxSend.value = 4000;
        await n.q.onPreSend(CH, text, {}, false);
        await flush();
        expect(n.sent).toHaveLength(1);
    });

    it("the limit falls back to 2000 when it cannot be read", async () => {
        const h = harness(m => ({ kind: "ok", text: m.repeat(3), lang: "en" }));
        h.maxSend.value = NaN;
        await h.q.onPreSend(CH, "x".repeat(700), {}, false);
        await flush();
        expect(h.q.offered(CH)[0]?.note).toBe(SEND_IN_COPY.tooLongOut);
    });

    it("@silent never goes to the model and stays in front, so Discord still sends it silently", async () => {
        expect(splitSilent("  @silent  hello")).toEqual({ prefix: "@silent ", body: "hello" });
        expect(splitSilent("hi @silent x")).toEqual({ prefix: "", body: "hi @silent x" });
        const h = harness();
        const p = h.q.onPreSend(CH, "@silent hello there", {}, true);
        expect(h.calls.map(c => c.masked)).toEqual(["hello there"]);
        h.calls[0]!.resolve({ kind: "ok", text: "@silencio hola", lang: "en" });
        await flush();
        expect(await p).toEqual({ action: "pass", content: "@silent @silencio hola" });
        // Only emoji after @silent: nothing to translate, as written.
        expect(isTranslatable("@silent 😂")).toBe(false);
        expect(await harness(es).q.onPreSend(CH, "@silent 😂", {}, true)).toEqual(PASS);
    });

    it("'same' is saved: the same text again costs no request", async () => {
        let n = 0;
        const h = harness(() => { n++; return { kind: "same" }; });
        await h.q.onPreSend(CH, "hola amigos", {}, false);
        await flush();
        await h.q.onPreSend(CH, "hola amigos", {}, false);
        await flush();
        expect(n).toBe(1);
        expect(h.sent.map(s => s.content)).toEqual(["hola amigos", "hola amigos"]);
        expect(h.youWrote).toEqual([]);
    });

    it("an answer that came after the 8 s is saved: Try again sends it with no second request", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "are you there", {}, false);
        await vi.advanceTimersByTimeAsync(8_000);
        h.calls[0]!.resolve({ kind: "ok", text: "estás ahí", lang: "en" });
        await flush();
        expect(h.sent).toEqual([]);
        h.q.retry(CH);
        await flush();
        expect(h.calls).toHaveLength(1);
        expect(h.sent.map(s => s.content)).toEqual(["estás ahí"]);
    });

    it("'You wrote' is expected BEFORE Discord's send (its local copy is made inside it), and forgotten if the send throws", async () => {
        const h = harness(es);
        await h.q.onPreSend(CH, "hello", {}, false);
        await flush();
        expect(h.order).toEqual(["sent:ES:hello", "send:ES:hello"]);
        const t = harness(es);
        t.sendThrows.value = true;
        await t.q.onPreSend(CH, "hello", {}, false);
        await flush();
        expect(t.unsent).toEqual([{ channelId: CH, content: "ES:hello" }]);
    });

    it("the relay paused AI (blocked): this message is kept with the reason, told once; the next go as written", async () => {
        const h = harness(() => ({ kind: "blocked" }));
        h.block.value = null;
        // blocked() says "paused" once the relay answered.
        const p = h.q.onPreSend(CH, "first", {}, false);
        h.block.value = { key: "paused:1", note: SEND_IN_COPY.paused };
        await p;
        await flush();
        expect(h.q.offered(CH).map(o => o.note)).toEqual([SEND_IN_COPY.paused]);
        h.q.sendAsWritten(CH);
        expect(await h.q.onPreSend(CH, "second", {}, false)).toEqual(PASS);
    });

    describe("the box check (Discord's clear goes to the box it subscribed last)", () => {
        it("the text is still in the box: nothing is sent or kept, the line says so", async () => {
            const h = harness(es, async () => false);
            expect(await h.q.onPreSend(CH, "hello", {}, false)).toEqual(CANCEL);
            await flush();
            expect(h.sent).toEqual([]);
            expect(h.q.offered(CH)).toEqual([]);
            expect(h.q.busy(CH)).toBe(false);
            expect(h.q.view(CH)).toEqual({ kind: "note", text: SEND_IN_COPY.boxNotCleared });
        });

        it("a kept message whose box still holds it is not kept twice", async () => {
            const h = harness(es, async () => false);
            h.block.value = { key: "noAi", note: SEND_IN_COPY.noAi };
            await h.q.onPreSend(CH, "hello", {}, false);
            await flush();
            expect(h.q.offered(CH)).toEqual([]);
        });

        it("the box is empty: sent once the check says so, never before", async () => {
            let ok!: (v: boolean) => void;
            const h = harness(es, () => new Promise<boolean>(r => { ok = r; }));
            await h.q.onPreSend(CH, "hello", {}, false);
            await flush();
            expect(h.sent).toEqual([]);
            ok(true);
            await flush();
            expect(h.sent.map(s => s.content)).toEqual(["ES:hello"]);
        });
    });

    it("the plugin stops: the texts already out of the box are given back, oldest first; files stay in their box", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "kept one", {}, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        await h.q.onPreSend(CH, "on its way", {}, false);
        const files = h.q.onPreSend(CH, "with files", {}, true);
        expect(h.q.reset()).toEqual([{ channelId: CH, original: "kept one" }, { channelId: CH, original: "on its way" }]);
        expect(await files).toEqual(CANCEL);
    });

    it("what was typed while a message with files was held", () => {
        expect(typedMeanwhile("hello", "hello")).toBe("");
        expect(typedMeanwhile("", "hello")).toBe("");
        expect(typedMeanwhile("hello and more", "hello")).toBe("and more");
        expect(typedMeanwhile("hxello", "hello")).toBe("hxello");
    });
});

describe("You wrote keeps one row per message", () => {
    beforeEach(() => {
        __resetYouWrote();
        DataStore.__reset();
    });
    const msg = (id: string, content: string, nonce?: string) => ({ id, channel_id: CH, content, author: { id: "me" }, ...(nonce ? { nonce } : {}) });

    it("the real message drops Discord's local copy's row (its nonce), so 500 messages keep their line", () => {
        for (let i = 0; i < YOU_WROTE_MAX; i++) {
            expectSent(CH, `t${i}`, `o${i}`, i);
            noteMessageCreated(msg(`n${i}`, `t${i}`), "me", true, i);
            noteMessageCreated(msg(`m${i}`, `t${i}`, `n${i}`), "me", false, i);
        }
        expect(__youWroteSize()).toBe(YOU_WROTE_MAX);
        expect(youWroteFor("m0")).toBe("o0");
        expect(youWroteFor("n0")).toBeUndefined();
    });

    it("a send that failed at once leaves no expectation", () => {
        expectSent(CH, "hola", "hi", 0);
        forgetExpected(CH, "hola");
        expect(noteMessageCreated(msg("x", "hola"), "me", false, 1)).toBe(false);
    });
});

describe("Try again while a message held behind is still on its way", () => {
    it("the kept message goes first, then the held one, in the order typed", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", {}, false);
        await h.q.onPreSend(CH, "second message", {}, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        // The second is still waiting for the relay; the reader clicks Try again.
        h.q.retry(CH);
        h.calls[2]!.resolve({ kind: "ok", text: "primero", lang: "en" });
        await flush();
        // Now ahead of the held one: it goes at once.
        expect(h.sent.map(s => s.content)).toEqual(["primero"]);
        h.calls[1]!.resolve({ kind: "ok", text: "segundo", lang: "en" });
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["primero", "segundo"]);
        expect(h.q.offered(CH)).toEqual([]);
    });

    it("Send as written likewise", async () => {
        const h = harness();
        await h.q.onPreSend(CH, "first message", {}, false);
        await h.q.onPreSend(CH, "second message", {}, false);
        h.calls[0]!.resolve({ kind: "fail", note: SEND_IN_COPY.failed });
        await flush();
        h.q.sendAsWritten(CH);
        expect(h.sent.map(s => s.content)).toEqual(["first message"]);
        h.calls[1]!.resolve({ kind: "ok", text: "segundo", lang: "en" });
        await flush();
        expect(h.sent.map(s => s.content)).toEqual(["first message", "segundo"]);
    });
});

describe("boxHolds: is the message still in its box (the box draws it, it does not hold the sent form)", () => {
    it("a mention: the box draws @deniz, the message holds <@123>", () => {
        expect(boxHolds("hey <@123> come", ["hey @deniz come"], null)).toBe(true);
        expect(boxHolds("see <#45>", ["see #general"], null)).toBe(true);
    });

    it("several lines: the box's text has no line breaks (one block per line)", () => {
        expect(boxHolds("hey <@123>\nsecond line", ["hey @denizsecond line"], null)).toBe(true);
    });

    it("a custom emoji (a picture in the box) and a unicode one", () => {
        expect(boxHolds("nice <:pog:111> 😄 work", ["nice  work"], null)).toBe(true);
        expect(boxHolds("nice :pog: work", ["nice  work"], null)).toBe(true);
    });

    it("a drawn name with a space, a mention at the end of a line, at the start", () => {
        expect(boxHolds("hey <@123>", ["hey @Deniz K"], null)).toBe(true);
        expect(boxHolds("<@123> hey <@9>\nok", ["@Deniz Khey @Aliok"], null)).toBe(true);
    });

    it("a box text drawn in a way not recognised: Discord's draft (raw form) says it while the box shows text", () => {
        expect(boxHolds("hey <@123> there", ["hey (drawn) ther"], null)).toBe(false);
        expect(boxHolds("hey <@123> there", ["hey (drawn) ther"], "hey <@123>\nthere")).toBe(true);
    });

    it("an empty box is believed over a draft not saved yet: never dropped (it would be lost)", () => {
        expect(boxHolds("hey <@123>", [""], "hey <@123>")).toBe(false);
        expect(boxHolds("hey <@123>", [null], "hey <@123>")).toBe(false);
        expect(boxHolds("hey <@123>", [], "hey <@123>")).toBe(false);
    });

    it("other text in the box, or a box that was cleared: no", () => {
        // New text typed after the clear that starts like the message is not it.
        expect(boxHolds("hi <@123>", ["hi again"], null)).toBe(false);
        expect(boxHolds("<@123> ok", ["so ok"], null)).toBe(false);
        expect(boxHolds("hello friends", ["something new"], "something new")).toBe(false);
        expect(boxHolds("hello friends", ["hello friend"], null)).toBe(false);
        expect(boxHolds("", ["anything"], null)).toBe(false);
    });

    it("plain text still matches as before (white space and zero-width marks aside)", () => {
        expect(boxHolds("hello  friends", ["\u200Bhello friends"], null)).toBe(true);
    });
});
