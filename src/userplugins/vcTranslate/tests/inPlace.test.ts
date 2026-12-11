import { afterEach, describe, expect, it, vi } from "vitest";

import {
    __resetSwap, canSwap, carryThrough, isLongOriginal, isShowingOriginal, isSnowflake, keepsCodeBlocks, keepsContent, lineCount, placeCustomEmoji, noteMessageEdited, redrawSwaps, subscribeMessageEdit,
    subscribeSwap, SWAP_ATTR, SWAP_MAX_CHARS, SWAP_MAX_LINES, swapCss, toggleOriginal, visibleLength
} from "../inPlace";

/**
 * A LONG MESSAGE IN PLACE (owner, 0.2.11): the threshold at its exact
 * boundaries, the CSS that hides Discord's text (and nothing else), the
 * browser check, and the per-message choice. Worst case first.
 */

afterEach(() => {
    __resetSwap();
    delete (globalThis as any).CSS;
});

const chars = (n: number, unit = "a") => unit.repeat(n);
const linesOf = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("the threshold: 280 characters and 4 lines", () => {
    it("280 characters stays under the message; 281 is swapped", () => {
        expect(SWAP_MAX_CHARS).toBe(280);
        expect(isLongOriginal(chars(280))).toBe(false);
        expect(isLongOriginal(chars(281))).toBe(true);
    });

    it("4 lines stays; 5 lines is swapped, however short", () => {
        expect(SWAP_MAX_LINES).toBe(4);
        expect(lineCount(linesOf(4))).toBe(4);
        expect(isLongOriginal(linesOf(4))).toBe(false);
        expect(isLongOriginal(linesOf(5))).toBe(true);
        expect(isLongOriginal("a\nb\nc\nd\ne")).toBe(true);
        // Empty lines are lines.
        expect(isLongOriginal("a\n\n\n\ne")).toBe(true);
    });

    it("both at once: 4 lines of 280 characters in all stays", () => {
        const text = ["a".repeat(70), "b".repeat(70), "c".repeat(70), "d".repeat(67)].join("\n");
        expect([...text].length).toBe(280);
        expect(isLongOriginal(text)).toBe(false);
        expect(isLongOriginal(text + "x")).toBe(true);
    });

    it("the edges Discord trims never count: spaces and line breaks around the text, \\r\\n as one break", () => {
        expect(isLongOriginal(`\n\n${linesOf(4)}\n\n  `)).toBe(false);
        expect(lineCount("a\r\nb\r\nc\r\nd\r\ne")).toBe(5);
        expect(lineCount("a\rb")).toBe(2);
        expect(isLongOriginal(`  ${chars(280)}   `)).toBe(false);
    });

    it("characters as the reader sees them: an emoji is one, not two UTF-16 units", () => {
        expect(visibleLength("😀".repeat(140))).toBe(140);
        expect(isLongOriginal("😀".repeat(280))).toBe(false);
        expect(isLongOriginal("😀".repeat(281))).toBe(true);
    });

    it("a mention, custom emoji, channel, role, timestamp or command token is one character", () => {
        const tokens = ["<@123456789012345678>", "<@!123456789012345678>", "<@&123456789012345678>", "<#123456789012345678>", "<:blob:123456789012345678>", "<a:party:123456789012345678>", "<t:1700000000:R>", "<t:1700000000>", "</ban user:123456789012345678>"];
        for (const t of tokens) {
            expect(visibleLength(chars(279) + t), t).toBe(280);
            expect(isLongOriginal(chars(279) + t), t).toBe(false);
        }
        // Many custom emoji: what shows is short, so it stays under.
        expect(isLongOriginal("<:blob:123456789012345678>".repeat(50))).toBe(false);
    });

    it("CJK, Arabic, Hebrew: counted by character, the same rule", () => {
        expect(isLongOriginal("日".repeat(280))).toBe(false);
        expect(isLongOriginal("日".repeat(281))).toBe(true);
        expect(isLongOriginal("ب".repeat(281))).toBe(true);
        expect(isLongOriginal("ש".repeat(280))).toBe(false);
    });

    it("2,000 characters, many paragraphs: swapped; nothing, or not text: never", () => {
        expect(isLongOriginal(chars(2000))).toBe(true);
        expect(isLongOriginal(Array.from({ length: 20 }, () => "para").join("\n\n"))).toBe(true);
        for (const v of ["", "   ", "\n\n", null, undefined, 5, {}]) expect(isLongOriginal(v), String(v)).toBe(false);
    });
});

describe("code blocks", () => {
    it("a translation that kept every ``` fence may be swapped; one that lost or added a fence never", () => {
        const original = "look:\n```js\nconst a = 1;\n```\nand\n```\nb\n```";
        expect(keepsCodeBlocks(original, "mira:\n```js\nconst a = 1;\n```\ny\n```\nb\n```")).toBe(true);
        expect(keepsCodeBlocks(original, "mira: const a = 1; y b")).toBe(false);
        expect(keepsCodeBlocks(original, "mira:\n```js\nconst a = 1;\n```\ny b```")).toBe(false);
        expect(keepsCodeBlocks("no code", "sin código")).toBe(true);
        expect(keepsCodeBlocks("no code", "```sin código```")).toBe(false);
    });
});

describe("the CSS that hides Discord's text", () => {
    it("hides only this message's text, only in the article that holds this accessory; hides the swap where Discord shows no text (its edit box)", () => {
        const css = swapCss("1234567890")!;
        expect(css).toBe(
            '[role="article"]:has([data-subline-swap="1234567890"]) [id="message-content-1234567890"]{display:none !important}'
            + '[role="article"]:not(:has([id="message-content-1234567890"])) [data-subline-swap="1234567890"]{display:none !important}'
        );
        expect(SWAP_ATTR).toBe("data-subline-swap");
        // Never a bare id rule (that would hide every copy, in search too), never a rule outside an article.
        expect(css).not.toMatch(/(^|\})#message-content/);
        expect(css.split("}").filter(Boolean).every(rule => rule.startsWith('[role="article"]'))).toBe(true);
    });

    it("an id that is not a Discord id never reaches CSS (no injection, no swap)", () => {
        for (const id of ["", "abc", "12a", '1"]{}body{display:none}', "1 2", "-1", "1".repeat(26), "１２３"]) {
            expect(swapCss(id), id).toBeNull();
            expect(isSnowflake(id), id).toBe(false);
        }
        expect(isSnowflake("1234567890123456789")).toBe(true);
        expect(isSnowflake(123 as unknown)).toBe(false);
    });

    it("canSwap: only where :has() and :not(:has()) are supported; no CSS, no supports(), or a throw: no", () => {
        expect(canSwap()).toBe(false);
        (globalThis as any).CSS = {};
        expect(canSwap()).toBe(false);
        (globalThis as any).CSS = { supports: () => false };
        expect(canSwap()).toBe(false);
        (globalThis as any).CSS = { supports: (q: string) => q === "selector(:has(a))" };
        expect(canSwap()).toBe(false);
        (globalThis as any).CSS = { supports: () => { throw new Error("odd"); } };
        expect(canSwap()).toBe(false);
        const supports = vi.fn((_q: string) => true);
        (globalThis as any).CSS = { supports };
        expect(canSwap()).toBe(true);
        expect(supports.mock.calls.map(c => c[0])).toEqual(["selector(:has(a))", "selector(:not(:has(a)))"]);
    });
});

describe("Show original / Show translation", () => {
    it("per message, flips both ways, tells every listener", () => {
        const fn = vi.fn();
        const off = subscribeSwap(fn);
        expect(isShowingOriginal("1")).toBe(false);
        toggleOriginal("1");
        expect(isShowingOriginal("1")).toBe(true);
        expect(isShowingOriginal("2")).toBe(false);
        toggleOriginal("1");
        expect(isShowingOriginal("1")).toBe(false);
        expect(fn).toHaveBeenCalledTimes(2);
        off();
        toggleOriginal("2");
        expect(fn).toHaveBeenCalledTimes(2);
    });

    it("an edit of one message redraws that message's texts only; a listener that throws stops nobody", () => {
        const one = vi.fn(() => { throw new Error("own trouble"); });
        const one2 = vi.fn();
        const two = vi.fn();
        subscribeMessageEdit("1", one);
        const off = subscribeMessageEdit("1", one2);
        subscribeMessageEdit("2", two);
        noteMessageEdited("1");
        expect(one).toHaveBeenCalledTimes(1);
        expect(one2).toHaveBeenCalledTimes(1);
        expect(two).not.toHaveBeenCalled();
        off();
        noteMessageEdited("1");
        expect(one2).toHaveBeenCalledTimes(1);
        noteMessageEdited(undefined);
        noteMessageEdited(5);
    });

    it("redrawSwaps (stop) reaches every text; the reset forgets every choice", () => {
        const a = vi.fn();
        const b = vi.fn();
        subscribeSwap(a);
        subscribeMessageEdit("9", b);
        redrawSwaps();
        expect(a).toHaveBeenCalledTimes(1);
        expect(b).toHaveBeenCalledTimes(1);
        toggleOriginal("9");
        __resetSwap();
        expect(isShowingOriginal("9")).toBe(false);
    });
});

describe("nothing of the original is lost (carryThrough)", () => {
    const E = "<:blob:111111111111111111>";
    const A = "<a:dance:222222222222222222>";

    it("custom emoji at the end or start of a line, or on a line of their own, are put back where they stood", () => {
        const source = `Merhaba arkadaşlar ${E}\n${A} bugün parka gidiyoruz\n${E}${A}\n\nYarın görüşürüz ${E} ${E}`;
        const shown = "Hello friends\nWe are going to the park today\n\nSee you tomorrow";
        expect(placeCustomEmoji(source, shown)).toBe(`Hello friends ${E}\n${A} We are going to the park today\n${E}${A}\n\nSee you tomorrow ${E} ${E}`);
        expect(carryThrough(source, shown)).toBe(`Hello friends ${E}\n${A} We are going to the park today\n${E}${A}\n\nSee you tomorrow ${E} ${E}`);
    });

    it("an emoji between words has no sure place: not swapped", () => {
        expect(placeCustomEmoji(`çok ${E} güzel`, "very nice")).toBeNull();
        expect(carryThrough(`çok ${E} güzel`, "very nice")).toBeNull();
    });

    it("a translation with another number of lines than the original's lines with words: not swapped", () => {
        expect(carryThrough(`bir ${E}\niki`, "one two")).toBeNull();
        expect(carryThrough(`bir ${E}`, "one\ntwo")).toBeNull();
    });

    it("a text without custom emoji is unchanged; a text of nothing but emoji is never shown empty", () => {
        expect(placeCustomEmoji("merhaba", "hello\n\nthere")).toBe("hello\n\nthere");
        expect(carryThrough(E, "")).toBeNull();
    });

    it("an emoji the translator returned anyway is not doubled: the count must match", () => {
        expect(carryThrough(`selam ${E}`, `hi ${E}`)).toBeNull();
    });

    it("mentions, channels, roles, timestamps, commands: each one still there, or not swapped", () => {
        for (const token of ["<@123456789012345678>", "<@!123456789012345678>", "<@&123456789012345678>", "<#123456789012345678>", "<t:1700000000:R>", "</ping:123456789012345678>", "<https://example.com>"]) {
            expect(keepsContent(`bak ${token} şuna`, `look ${token} at this`), token).toBe(true);
            expect(keepsContent(`bak ${token} şuna`, "look at this"), token).toBe(false);
        }
    });

    it("links, bare and masked: the address must be there (sentence punctuation after it is not part of it)", () => {
        expect(keepsContent("bak https://example.com/a.", "look https://example.com/a")).toBe(true);
        expect(keepsContent("bak [burası](https://example.com/b)", "look [here](https://example.com/b)")).toBe(true);
        expect(keepsContent("bak [burası](https://example.com/b)", "look here")).toBe(false);
        expect(keepsContent("bak https://example.com/a", "look")).toBe(false);
    });

    it("@everyone and @here", () => {
        expect(keepsContent("@everyone toplantı", "meeting")).toBe(false);
        expect(keepsContent("@here toplantı", "@here meeting")).toBe(true);
    });

    it("a spoiler lost would show what the writer hid: not swapped", () => {
        expect(keepsContent("film sonunda ||herkes ölüyor||", "at the end everyone dies")).toBe(false);
        expect(keepsContent("film sonunda ||herkes ölüyor||", "at the end ||everyone dies||")).toBe(true);
    });

    it("inline code, headings, subtext, quotes, lists: the same marks", () => {
        expect(keepsContent("şunu yaz `npm i`", "type npm i")).toBe(false);
        expect(keepsContent("# Başlık\nmetin", "Title\ntext")).toBe(false);
        expect(keepsContent("# Başlık\nmetin", "# Title\ntext")).toBe(true);
        expect(keepsContent("## Başlık", "# Title")).toBe(false);
        expect(keepsContent("-# küçük not", "small note")).toBe(false);
        expect(keepsContent("> alıntı\nmetin", "quote\ntext")).toBe(false);
        expect(keepsContent(">>> alıntı\nmetin", ">>> quote\ntext")).toBe(true);
        expect(keepsContent("- bir\n- iki\n- üç", "- one\n- two")).toBe(false);
        expect(keepsContent("1. bir\n2. iki", "1. one\n2. two")).toBe(true);
        // Inside a code block it is code, not a heading.
        expect(keepsContent("```\n# not\n```", "```\nnot\n```")).toBe(true);
    });

    it("lost code fences: not swapped (as before)", () => {
        expect(carryThrough("```\nkod\n```\nmetin", "code\ntext")).toBeNull();
    });
});
