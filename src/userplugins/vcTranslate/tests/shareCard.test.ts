import { describe, expect, it } from "vitest";

import type { MarkupResolvers } from "../discordMarkup";
import { anonymize, isRtlText, layoutLines, MAX_BLOCK_LINES, MAX_SHARE_TEXT_CHARS, resolvedNames, shareCard, type ShareInput } from "../shareCard";
import { SHARE_COPY } from "../upgradeCopy";

/**
 * THE SHARE IMAGE'S DATA, worst case first: every way a name, an id, a
 * server or a link could reach the image, and every text the layout could
 * choke on.
 */

const USER = "123456789012345678";
const USER2 = "223456789012345678";
const ROLE = "323456789012345678";
const CHANNEL = "423456789012345678";
const EMOJI = "523456789012345678";

const NAMES: Record<string, string> = { [USER]: "deniz", [USER2]: "Ayşe Kaya", [ROLE]: "Moderators", [CHANNEL]: "secret-plans" };
const resolvers: MarkupResolvers = {
    user: id => NAMES[id],
    role: id => NAMES[id],
    channel: id => NAMES[id]
};

function input(over: Partial<ShareInput> = {}): ShareInput {
    return {
        original: "hola <@123456789012345678>, ¿vienes?",
        translation: "hi @deniz, are you coming?",
        sourceLang: "es",
        targetLang: "en",
        resolvers,
        names: ["ana_99", "Ana", "Ana la Grande"],
        ...over
    };
}

/** Everything on the card, as one string. */
const dump = (c: unknown) => JSON.stringify(c);
const SNOWFLAKE = /\d{17,20}/;

describe("shareCard: who wrote it never reaches the image", () => {
    it("the author is Someone; mentions at the start, middle and end are @someone in both texts", () => {
        const card = shareCard(input({
            original: "<@123456789012345678> mira <@!223456789012345678> y <@123456789012345678>",
            translation: "@deniz look @Ayşe Kaya and @deniz"
        }))!;
        expect(card.author).toBe("Someone");
        expect(card.original).toBe("@someone mira @someone y @someone");
        expect(card.translation).toBe("@someone look @someone and @someone");
        expect(dump(card)).not.toMatch(/deniz|Ayşe|Kaya/i);
    });

    it("a resolved name the translator wrote without its @ is gone too", () => {
        const card = shareCard(input({ translation: "Deniz, are you coming? deniz!" }))!;
        expect(card.translation).toBe("someone, are you coming? someone!");
    });

    it("the author's own names go, in either text, without eating other words", () => {
        const card = shareCard(input({
            original: "soy Ana la Grande, o ana_99. Ananas!",
            translation: "I am Ana la Grande, or ana_99. Pineapples! Banana"
        }))!;
        expect(card.original).toBe("soy someone, o someone. Ananas!");
        expect(card.translation).toBe("I am someone, or someone. Pineapples! Banana");
    });

    it("role and channel mentions, @everyone and @here", () => {
        const card = shareCard(input({
            original: "<@&323456789012345678> <#423456789012345678> @everyone @here",
            translation: "@Moderators #secret-plans @everyone @here"
        }))!;
        expect(card.original).toBe("@someone #channel @someone @someone");
        expect(card.translation).toBe("@someone #channel @someone @someone");
        expect(dump(card)).not.toMatch(/Moderators|secret-plans|everyone|here\b/);
    });

    it("a mention whose name cannot be resolved still never shows its id", () => {
        const card = shareCard(input({ original: "hey <@999999999999999999>", translation: "hey @user" }))!;
        expect(card.original).toBe("hey @someone");
        expect(dump(card)).not.toMatch(SNOWFLAKE);
    });

    it("a resolver that throws is no names learned, not a crash", () => {
        const broken: MarkupResolvers = { user: () => { throw new Error("store gone"); }, role: () => undefined, channel: () => undefined };
        const card = shareCard(input({ resolvers: broken }))!;
        expect(card.original).toBe("hola @someone, ¿vienes?");
        expect(resolvedNames("<@1>", broken)).toEqual({ users: [], roles: [], channels: [] });
    });

    it("a custom emoji is its :name:, a timestamp and a slash command lose their ids", () => {
        const card = shareCard(input({
            original: `jaja <:kek:${EMOJI}> <a:party:${EMOJI}> <t:1700000000:R> </ask me:${EMOJI}>`,
            translation: "haha :kek: :party:"
        }))!;
        expect(card.original).toBe("jaja :kek: :party:  /ask me");
        expect(dump(card)).not.toMatch(SNOWFLAKE);
    });

    it("links never show: an invite or a message link names the server", () => {
        const card = shareCard(input({
            original: `mira https://discord.com/channels/${USER}/${CHANNEL}/${USER2} y discord.gg/abcdef <https://example.com/a?b=c>`,
            translation: "look https://discord.com/channels/1/2/3 and discord.gg/abcdef"
        }))!;
        expect(card.original).toBe("mira [link] y [link] [link]");
        expect(card.translation).toBe("look [link] and [link]");
    });

    it("whatever the text holds, no id-length number survives", () => {
        const card = shareCard(input({ original: `my id is ${USER} ok`, translation: `id ${USER2}${USER}` }))!;
        expect(dump(card)).not.toMatch(SNOWFLAKE);
        // A short number (a time, a price) stays.
        expect(anonymize("at 10:30, $25, 2026")).toBe("at 10:30, $25, 2026");
    });

    it("property: across a mix of hostile inputs, no snowflake and no name of this message's people ever reaches the card", () => {
        // The names are known: the mentions resolve them, the author's are passed.
        const mentions = ` <@${USER}> <@!${USER2}> <@&${ROLE}> <#${CHANNEL}>`;
        const parts = [
            `<@${USER}>`, `<@!${USER2}>`, `<@&${ROLE}>`, `<#${CHANNEL}>`, `<:x:${EMOJI}>`, "@deniz", "Deniz", "@Ayşe Kaya",
            "#secret-plans", "ana_99", USER, `https://discord.com/channels/${USER}/${CHANNEL}`, "hola", "日本語", "مرحبا", "😂", "\n", "**bold**", "||spoiler||"
        ];
        let seed = 7;
        const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
        for (let n = 0; n < 300; n++) {
            const pick = () => Array.from({ length: 1 + Math.floor(rand() * 12) }, () => parts[Math.floor(rand() * parts.length)]).join(" ");
            const card = shareCard(input({ original: pick() + " hola" + mentions, translation: pick() + " hi" }));
            if (card === null) continue;
            const all = dump(card);
            expect(all).not.toMatch(SNOWFLAKE);
            expect(all).not.toMatch(/deniz|Ayşe|secret-plans|ana_99|Moderators|discord\.com/i);
            // A spoiler's word never shows.
            expect(all).not.toMatch(/spoiler/);
        }
    });

    it("a spoiler's hidden text never reaches the image, in the message or in the translation", () => {
        expect(anonymize("the killer is ||the butler|| ok")).toBe("the killer is ▇▇▇ ok");
        // Two spoilers stay two; one over lines is hidden whole; a lone "||" is only a mark.
        expect(anonymize("||a|| and ||b\nc|| end ||")).toBe("▇▇▇ and ▇▇▇ end");
        // A link or a name inside a spoiler is hidden with it.
        expect(anonymize("||https://discord.gg/abc ana||", ["ana"])).toBe("▇▇▇");
        // The translation kept the marks: hidden the same way.
        const kept = shareCard(input({ original: "el asesino es ||el mayordomo|| hola", translation: "the killer is ||the butler|| hi" }))!;
        expect(kept.original).toBe("el asesino es ▇▇▇ hola");
        expect(kept.translation).toBe("the killer is ▇▇▇ hi");
        // The translation lost the marks: its hidden words would be in the clear, so none of it shows.
        const lost = shareCard(input({ original: "el asesino es ||el mayordomo|| hola", translation: "the killer is the butler hi" }))!;
        expect(dump(lost)).not.toMatch(/butler|mayordomo/);
        expect(lost.translation).toBe(SHARE_COPY.spoiler);
        // One of two lost: the same.
        const half = shareCard(input({ original: "||uno|| y ||dos|| hola", translation: "||one|| and two hi" }))!;
        expect(half.translation).toBe(SHARE_COPY.spoiler);
    });

    it("formatting marks go, the words stay; control characters never reach the image", () => {
        expect(anonymize("**bold** __under__ ~~gone~~ `code`\u0000\u0007")).toBe("bold under gone code");
        expect(anonymize("```js\nlet a = 1\n```")).toBe("let a = 1");
    });
});

describe("shareCard: shape and edges", () => {
    it("names the languages in English, or only the reading language when the source is unknown", () => {
        expect(shareCard(input())!.languages).toBe("Spanish → English");
        expect(shareCard(input({ sourceLang: "und" }))!.languages).toBe("English");
        expect(shareCard(input({ sourceLang: undefined }))!.languages).toBe("English");
        expect(shareCard(input({ sourceLang: "en" }))!.languages).toBe("English");
        expect(shareCard(input({ targetLang: "??" }))!.languages).toBe("");
    });

    it("the footer is the brand line, from the copy", () => {
        expect(shareCard(input())!.footer).toBe("✦ Translated by Subline · subline.page");
        expect(SHARE_COPY.footer).toContain("subline.page");
    });

    it("nothing left to show is no card (a message that was only a mention or an emoji id)", () => {
        expect(shareCard(input({ original: "   ", translation: "x" }))).toBeNull();
        expect(shareCard(input({ original: "x", translation: "" }))).toBeNull();
        expect(shareCard(input({ original: 7 as any }))).toBeNull();
    });

    it("emoji only and a translation with line breaks keep their shape", () => {
        const card = shareCard(input({ original: "😂😂😂", translation: "lol\n\n\n\nseriously" }))!;
        expect(card.original).toBe("😂😂😂");
        expect(card.translation).toBe("lol\n\nseriously");
    });

    it("a 4,000-character message is capped, never cut inside a character", () => {
        const long = "😀".repeat(4_000);
        const card = shareCard(input({ original: long, translation: "a ".repeat(3_000) }))!;
        expect(Array.from(card.original).length).toBeLessThanOrEqual(MAX_SHARE_TEXT_CHARS + 1);
        expect(card.original.endsWith("…")).toBe(true);
        expect(card.original).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    });

    it("right to left is read from the text itself: Arabic, Hebrew, and a Latin name first", () => {
        expect(isRtlText("مرحبا كيف حالك")).toBe(true);
        expect(isRtlText("שלום")).toBe(true);
        expect(isRtlText("hello")).toBe(false);
        expect(isRtlText("123 مرحبا")).toBe(true);
        expect(isRtlText("deniz مرحبا")).toBe(false);
        const card = shareCard(input({ original: "مرحبا يا <@123456789012345678>", translation: "hello @deniz", sourceLang: "ar" }))!;
        expect(card.originalRtl).toBe(true);
        expect(card.translationRtl).toBe(false);
    });
});

/** A fixed-width measure: every character is 10 wide (an emoji too). */
const fixed = (s: string) => Array.from(s).length * 10;

describe("layoutLines", () => {
    it("breaks at word edges, drops the space at a break", () => {
        expect(layoutLines("aaa bbb ccc", fixed, 70)).toEqual(["aaa bbb", "ccc"]);
    });

    it("a word wider than a line breaks between characters, never inside an emoji", () => {
        const lines = layoutLines("👨‍👩‍👧‍👦".repeat(3) + "abcdefgh", fixed, 50);
        for (const l of lines) expect(fixed(l)).toBeLessThanOrEqual(50 + 70);
        expect(lines.join("")).toBe("👨‍👩‍👧‍👦".repeat(3) + "abcdefgh");
        for (const l of lines) expect(l).not.toMatch(/\u200D$/);
    });

    it("Japanese with no spaces fits the width", () => {
        const text = "今日はとても良い天気ですね。明日も晴れるといいですね。".repeat(2);
        const lines = layoutLines(text, fixed, 100);
        expect(lines.join("")).toBe(text);
        for (const l of lines) expect(fixed(l)).toBeLessThanOrEqual(100);
    });

    it("a \"\\n\" starts a new line, a blank line stays", () => {
        expect(layoutLines("a\n\nb", fixed, 100)).toEqual(["a", "", "b"]);
    });

    it("never more than the cap: the last line ends in … and still fits", () => {
        const lines = layoutLines("word ".repeat(2_000), fixed, 100);
        expect(lines).toHaveLength(MAX_BLOCK_LINES);
        expect(lines[MAX_BLOCK_LINES - 1]!.endsWith("…")).toBe(true);
        expect(fixed(lines[MAX_BLOCK_LINES - 1]!)).toBeLessThanOrEqual(100);
        expect(layoutLines("x\n".repeat(50), fixed, 100, 3)).toEqual(["x", "x", "x…"]);
    });

    it("a measure that throws or answers nonsense still ends, one character a line", () => {
        expect(layoutLines("abc", () => { throw new Error("no canvas"); }, 100, 5)).toEqual(["a", "b", "c"]);
        expect(layoutLines("abc", () => Number.NaN, 100, 5)).toEqual(["a", "b", "c"]);
    });

    it("an empty text is one empty line", () => {
        expect(layoutLines("", fixed, 100)).toEqual([""]);
    });
});
