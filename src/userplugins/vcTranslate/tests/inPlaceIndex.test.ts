import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same bootstrap as index.test.ts: index.tsx reads VencordNative at import.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus } }
    };
    return { translateBatch, readStagedBuildId, relayStatus };
});

import plugin, { FORCE_QUALITY_POPOVER_ID, IN_PLACE_ACCESSORY_ID, inPlaceView } from "../index";
import { __resetSwap, isShowingOriginal, subscribeMessageEdit } from "../inPlace";
import settings from "../settings";
import { clearStore, getTranslation, loadPersistedTranslations, makeKey, PERSIST_KEY, setTranslation } from "../store";
import { __resetTaste } from "../taste";
import { MESSAGE_SWAP_COPY } from "../upgradeCopy";
import { __resetSettings } from "./stubs/api-settings";
import * as DataStore from "./stubs/api-datastore";
import { accessories } from "./stubs/api-messageaccessories";
import { __getPopoverButton, __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import ErrorBoundary from "./stubs/components-errorboundary";
import { __resetLogCalls } from "./stubs/utils-logger";
import { __resetWebpackCommon, __stubSetSelectedChannel, __stubSetUser, FluxDispatcher, Parser, stubMessageById } from "./stubs/webpack-common";

/**
 * A LONG MESSAGE'S TRANSLATION IN ITS PLACE (owner, 0.2.11), through the
 * plugin: the two accessories (the in-place one, FIRST, and the line under
 * the message) never both show a translation, never neither when one is
 * there, and Discord's text is hidden only while the in-place one draws.
 * Worst case first: the exact boundaries, waiting, failed and skipped
 * messages, a parser that throws, a model answer with raw tokens, lost code
 * fences, a browser without :has(), an edit, RTL, CJK, emoji, mentions.
 */

const CHANNEL = "c1";
const ID = "1234567890";
const msg = (content: string, extra: Record<string, unknown> = {}, id = ID) => ({ id, channel_id: CHANNEL, content, author: { id: "u1", username: "ana" }, ...extra });
const LONG = "Bugün hava çok güzel ve arkadaşlarla parka gitmeyi düşünüyoruz. ".repeat(10).trim();

const flat = (node: any): any[] => {
    if (node === null || node === undefined || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(flat);
    return [node, ...flat(node.children)];
};
const text = (node: any): string => {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    return text(node.children);
};
/** Function components drawn as React would (the stub only builds elements). Vencord's ErrorBoundary is kept in the tree. */
function expand(node: any, depth = 0): any {
    if (depth > 60) throw new Error("too deep");
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(n => expand(n, depth + 1));
    if (typeof node.type === "function" && node.type !== ErrorBoundary) {
        const kids = node.children ?? [];
        const props = { ...(node.props ?? {}), ...(kids.length === 0 ? {} : { children: kids.length === 1 ? kids[0] : kids }) };
        return expand(node.type(props), depth + 1);
    }
    return { ...node, children: expand(node.children ?? [], depth + 1) };
}
/** The in-place accessory (first among the message's accessories). */
const inPlace = (message: unknown, extra: Record<string, unknown> = {}) => expand(accessories.get(IN_PLACE_ACCESSORY_ID)!.render({ message, ...extra }));
/** The line under the message (the plugin's own accessory). */
const under = (message: unknown) => expand(plugin.renderMessageAccessory!({ message } as any));
const swapBox = (node: any) => flat(node).find(n => n.props?.["data-subline-swap"] !== undefined);
const mark = (node: any) => flat(node).find(n => n.props?.["data-subline-swap-mark"] === "");
const toggle = (node: any) => flat(node).find(n => n.props?.["data-subline-swap-toggle"] === "");
const ev = () => ({ stopPropagation: vi.fn(), preventDefault: vi.fn() });
const translate = (content: string, t: string, lang = "tr", id = ID) => setTranslation(makeKey(id, "en"), { lang, text: t, via: "relay" });

beforeEach(async () => {
    vi.useFakeTimers();
    native.translateBatch.mockReset();
    native.translateBatch.mockImplementation(() => new Promise(() => { }));
    clearStore();
    __resetTaste();
    __resetSettings();
    __resetWebpackCommon();
    __resetMessagePopover();
    __resetSwap();
    DataStore.__reset();
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    settings.store.engine = "relay";
    __stubSetSelectedChannel(CHANNEL);
    (globalThis as any).CSS = { supports: () => true };
    await plugin.start!();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    __resetLogCalls();
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    delete (globalThis as any).CSS;
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("the boundary: 280 characters, 4 lines", () => {
    it("280 characters: the translation stays under the message (as before), nothing hidden", () => {
        const content = "a".repeat(280);
        translate(content, "short translation");
        expect(inPlace(msg(content))).toBeNull();
        expect(text(under(msg(content)))).toContain("short translation");
    });

    it("281 characters: the translation takes the original's place; nothing under it", () => {
        const content = "a".repeat(281);
        translate(content, "the translation");
        const out = inPlace(msg(content));
        expect(text(swapBox(out))).toContain("<md:the translation|c1>");
        expect(text(under(msg(content)))).toBe("");
    });

    it("4 lines stays; 5 lines is swapped", () => {
        translate("", "one\ntwo");
        expect(inPlace(msg("a\nb\nc\nd"))).toBeNull();
        expect(text(under(msg("a\nb\nc\nd")))).toContain("one\ntwo");
        expect(swapBox(inPlace(msg("a\nb\nc\nd\ne")))).toBeDefined();
        expect(text(under(msg("a\nb\nc\nd\ne")))).toBe("");
    });

    it("a 2,000-character message of many paragraphs", () => {
        const content = Array.from({ length: 25 }, (_, i) => `Paragraf ${i}: ${"kelime ".repeat(10)}`).join("\n\n").slice(0, 2000);
        translate(content, "Paragraph one.\n\nParagraph two.");
        const box = swapBox(inPlace(msg(content)));
        expect(text(box)).toContain("Paragraph one.\n\nParagraph two.");
        // Line breaks show: Discord's own white-space rule for message text.
        expect(box.props.style.whiteSpace).toBe("break-spaces");
    });
});

describe("what the swap looks like", () => {
    beforeEach(() => translate(LONG, "The weather is lovely today and we are thinking of going to the park with friends."));

    it("normal message text (not italic, the message colour and size), parsed as Discord parses a message, FIRST among the accessories", () => {
        const parse = vi.spyOn(Parser, "parse");
        const box = swapBox(inPlace(msg(LONG)));
        expect(accessories.get(IN_PLACE_ACCESSORY_ID)!.position).toBe(0);
        expect(box.props.style.fontStyle).toBeUndefined();
        expect(box.props.style.fontSize).toBe("1rem");
        expect(box.props.style.color).toContain("--custom-message-content-color");
        expect(box.props.style.color).toContain("--text-default");
        // Discord's options for a message's text (formatInline off: a code block draws as a block), this channel and message.
        expect(parse).toHaveBeenCalledWith(expect.any(String), true, expect.objectContaining({ channelId: CHANNEL, messageId: ID, allowLinks: true, allowList: true, allowHeading: true, formatInline: false }));
    });

    it("the marker after the text, like Discord's \"(edited)\": \"✦ Turkish · Show original\", small and muted", () => {
        const out = inPlace(msg(LONG));
        const m = mark(out);
        expect(text(m)).toBe("✦ Turkish · Show original");
        expect(m.props.style.fontSize).toBe("0.625rem");
        expect(m.props.style.color).toContain("--text-muted");
        expect(m.props.dir).toBe("ltr");
        // The marker sits inside the text's own block (inline after it), not on a line of its own.
        expect(flat(swapBox(out))).toContain(m);
        expect(flat(m).find(n => n.props?.title)?.props.title).toBe("Translated by Subline · Turkish");
    });

    it("hides Discord's text of THIS message only, in its own article", () => {
        const css = text(flat(inPlace(msg(LONG))).find(n => n.type === "style"));
        expect(css).toContain(`[role="article"]:has([data-subline-swap="${ID}"]) [id="message-content-${ID}"]{display:none !important}`);
        expect(css).toContain(`[role="article"]:not(:has([id="message-content-${ID}"])) [data-subline-swap="${ID}"]{display:none !important}`);
        expect(css).not.toContain("message-content-999");
    });

    it("an unknown source language: \"✦ · Show original\"", () => {
        translate(LONG, "x y z", "und");
        expect(text(mark(inPlace(msg(LONG))))).toBe(`${MESSAGE_SWAP_COPY.fromUnknown} · Show original`);
    });

    it("compact mode, the thread side panel, a search result: the same accessory, the same swap", () => {
        expect(text(swapBox(inPlace(msg(LONG), { compact: true })))).toContain("The weather is lovely");
    });
});

describe("Show original / Show translation", () => {
    beforeEach(() => translate(LONG, "The weather is lovely today."));

    it("a click shows Discord's original (nothing hidden) with \"✦ Show translation\" under it; a click back swaps again; per message", () => {
        const e = ev();
        toggle(inPlace(msg(LONG))).props.onClick(e);
        expect(e.stopPropagation).toHaveBeenCalled();
        expect(isShowingOriginal(ID)).toBe(true);
        const original = inPlace(msg(LONG));
        expect(swapBox(original)).toBeUndefined();
        expect(flat(original).some(n => n.type === "style" && text(n).includes("display:none"))).toBe(false);
        expect(text(toggle(original))).toBe(MESSAGE_SWAP_COPY.showTranslation);
        expect(original.props["data-subline-in-place"]).toBe("original");
        // Never a second copy of the translation under it.
        expect(text(under(msg(LONG)))).toBe("");
        // Another long message is untouched.
        translate(LONG, "Another one.", "tr", "999");
        expect(swapBox(inPlace(msg(LONG, {}, "999")))).toBeDefined();
        toggle(original).props.onClick(ev());
        expect(swapBox(inPlace(msg(LONG)))).toBeDefined();
    });

    it("Enter or Space on the marker flips it (keyboard); its press never reaches the message", () => {
        const t = toggle(inPlace(msg(LONG)));
        expect(t.props.role).toBe("button");
        expect(t.props.tabIndex).toBe(0);
        const down = ev();
        t.props.onMouseDown(down);
        expect(down.stopPropagation).toHaveBeenCalled();
        t.props.onKeyDown({ key: "Enter", ...ev() });
        expect(isShowingOriginal(ID)).toBe(true);
        toggle(inPlace(msg(LONG))).props.onKeyDown({ key: " ", ...ev() });
        expect(isShowingOriginal(ID)).toBe(false);
        toggle(inPlace(msg(LONG))).props.onKeyDown({ key: "a", ...ev() });
        expect(isShowingOriginal(ID)).toBe(false);
    });
});

describe("waiting, failed, skipped: the original stays, no marker", () => {
    it("no translation yet: nothing in place; when it arrives, the swap", () => {
        expect(inPlace(msg(LONG))).toBeNull();
        expect(text(under(msg(LONG)))).toBe("");
        translate(LONG, "Arrived.");
        expect(text(swapBox(inPlace(msg(LONG))))).toContain("Arrived.");
    });

    it("⏳ waiting: the original and the existing waiting line, no swap", () => {
        setTranslation(makeKey(ID, "en"), { deferred: true });
        expect(inPlace(msg(LONG))).toBeNull();
        expect(flat(under(msg(LONG))).some(n => n.props?.["data-subline-waiting"] === "")).toBe(true);
    });

    it("⚠ failed, a skip (already the reader's language), ⚡'s \"nothing to translate\": no swap, no marker", () => {
        setTranslation(makeKey(ID, "en"), { failed: true });
        expect(inPlace(msg(LONG))).toBeNull();
        expect(flat(under(msg(LONG))).some(n => n.props?.["data-subline-failed"] === "")).toBe(true);
        setTranslation(makeKey(ID, "en"), { skipped: true, via: "relay" });
        expect(inPlace(msg(LONG))).toBeNull();
        expect(text(under(msg(LONG)))).toBe("");
        setTranslation(makeKey(ID, "en"), { lang: "en", text: LONG, via: "relay", same: true });
        expect(inPlace(msg(LONG))).toBeNull();
        expect(flat(under(msg(LONG))).some(n => n.props?.["data-subline-same"] === "")).toBe(true);
    });
});

describe("fail safe: anything wrong, and Discord's text stays (with the line under it, as before)", () => {
    beforeEach(() => translate(LONG, "The weather is lovely today."));

    function stillAsBefore() {
        expect(inPlace(msg(LONG))).toBeNull();
        expect(inPlaceView(msg(LONG) as any)).toBeNull();
        expect(text(under(msg(LONG)))).toContain("The weather is lovely today.");
    }

    it("a browser without :has(), or no CSS at all", () => {
        (globalThis as any).CSS = { supports: () => false };
        stillAsBefore();
        delete (globalThis as any).CSS;
        stillAsBefore();
    });

    it("Discord's parser throws, or gives nothing", () => {
        vi.spyOn(Parser, "parse").mockImplementation(() => { throw new Error("Discord changed"); });
        stillAsBefore();
        vi.spyOn(Parser, "parse").mockImplementation(() => [] as any);
        stillAsBefore();
        vi.spyOn(Parser, "parse").mockImplementation(() => null as any);
        stillAsBefore();
    });

    it("the model answered with a raw Discord token of its own", () => {
        translate(LONG, "hello <@999999999999999999> friends");
        expect(inPlace(msg(LONG))).toBeNull();
        expect(text(under(msg(LONG)))).toContain("hello");
    });

    it("the translation lost the code block's fences", () => {
        const content = `${"Bu kodu dene lütfen, çalışmıyor. ".repeat(10)}\n\`\`\`js\nconst a = 1;\n\`\`\``;
        expect(content.length).toBeGreaterThan(300);
        // With its fences the same text swaps (the control for the case below).
        translate(content, "Try this code please.\n\`\`\`js\nconst a = 1;\n\`\`\`");
        expect(swapBox(inPlace(msg(content)))).toBeDefined();
        translate(content, "Try this code please, it does not work. const a = 1;");
        expect(inPlace(msg(content))).toBeNull();
        expect(text(under(msg(content)))).toContain("Try this code please");
        // Kept: code stays code.
        translate(content, "Try this code please.\n```js\nconst a = 1;\n```");
        expect(text(swapBox(inPlace(msg(content))))).toContain("```js\nconst a = 1;\n```");
    });

    it("an empty translation, an id that is not a Discord id, a hidden suspended user's message", () => {
        translate(LONG, "   ");
        expect(inPlace(msg(LONG))).toBeNull();
        translate(LONG, "fine", "tr", "m1");
        expect(inPlace(msg(LONG, {}, "m1"))).toBeNull();
        translate(LONG, "fine");
        expect(inPlace(msg(LONG, { flags: 1 << 17 }))).toBeNull();
    });

    it("the owner's off switch for messages; a channel that is off", () => {
        settings.store.remoteOff = ["messages"];
        expect(inPlace(msg(LONG))).toBeNull();
        settings.store.remoteOff = [];
        expect(inPlace(msg({ ...msg(LONG), channel_id: "c-off" } as any))).toBeNull();
    });

    it("Discord's parts throw while the text draws: the plain translation, never nothing (the boundary's fallback)", () => {
        const out = inPlace(msg(LONG));
        const boundary = flat(out).find(n => n.type === ErrorBoundary && n.props?.wrappedProps?.text !== undefined);
        expect(boundary.props.wrappedProps.text).toBe("The weather is lovely today.");
        expect(boundary.props.fallback({ wrappedProps: boundary.props.wrappedProps })).toBe("The weather is lovely today.");
    });

    it("the plugin stops: the in-place text draws nothing (Discord's text shows), and is gone", () => {
        expect(swapBox(inPlace(msg(LONG)))).toBeDefined();
        const render = accessories.get(IN_PLACE_ACCESSORY_ID)!.render;
        plugin.stop!();
        expect(expand(render({ message: msg(LONG) }))).toBeNull();
        expect(accessories.has(IN_PLACE_ACCESSORY_ID)).toBe(false);
    });

    it("the reader's own message is never translated: nothing in place (Send in's own marker aside)", () => {
        const own = { ...msg(LONG), author: { id: "me" } };
        expect(inPlace(own)).toBeNull();
    });
});

describe("an edit", () => {
    it("Discord does not redraw accessories for a new text: the in-place text redraws on MESSAGE_UPDATE, reads Discord's current record, and swaps again when the new translation lands", () => {
        translate(LONG, "Old translation.");
        const redraw = vi.fn();
        subscribeMessageEdit(ID, redraw);
        const edited = `${LONG} Yarın da gidelim mi?`;
        const newer = msg(edited, { editedTimestamp: new Date(2026, 10, 6, 9, 30) });
        stubMessageById.set(`${CHANNEL}:${ID}`, newer);
        FluxDispatcher.dispatch("MESSAGE_UPDATE", { message: newer });
        expect(redraw).toHaveBeenCalled();
        // The old line describes text that is gone: the original shows (Discord's, with its own "(edited)").
        expect(getTranslation(makeKey(ID, "en"))).toBeUndefined();
        expect(inPlace(msg(LONG))).toBeNull();
        translate(edited, "New translation.");
        // The accessory's own prop is the OLD record; the current one is read.
        const out = inPlace(msg(LONG));
        expect(text(swapBox(out))).toContain("New translation.");
        // Discord's "(edited)" lived in the hidden text: said again.
        expect(text(flat(out).find(n => n.props?.["data-subline-edited"] === ""))).toBe("(edited)");
    });
});

describe("direction, scripts, emoji, mentions, links", () => {
    it("an RTL reader (Arabic): the text right to left, the English marker kept left to right", () => {
        settings.store.targetLang = "ar";
        setTranslation(makeKey(ID, "ar"), { lang: "tr", text: "الطقس جميل اليوم", via: "relay" });
        const out = inPlace(msg(LONG));
        expect(swapBox(out).props.dir).toBe("rtl");
        expect(mark(out).props.dir).toBe("ltr");
    });

    it("an RTL source (Hebrew) read in English: the text takes its own direction (auto), not the source's", () => {
        const hebrew = "ש".repeat(300);
        setTranslation(makeKey(ID, "en"), { lang: "he", text: "Hello there.", via: "relay" });
        const out = inPlace(msg(hebrew));
        expect(swapBox(out).props.dir).toBe("auto");
        expect(text(mark(out))).toBe("✦ Hebrew · Show original");
    });

    it("CJK at the boundary: 280 stays, 281 swaps", () => {
        setTranslation(makeKey(ID, "en"), { lang: "ja", text: "Translated.", via: "relay" });
        expect(inPlace(msg("日".repeat(280)))).toBeNull();
        expect(text(mark(inPlace(msg("日".repeat(281)))))).toBe("✦ Japanese · Show original");
    });

    it("emoji count as one: 280 stays, 281 swaps; emoji in the translation reach Discord's parser", () => {
        setTranslation(makeKey(ID, "en"), { lang: "tr", text: "😀 happy 😀", via: "relay" });
        expect(inPlace(msg("😀".repeat(280)))).toBeNull();
        expect(text(swapBox(inPlace(msg(`${"😀".repeat(270)} çok mutluyum`))))).toContain("😀 happy 😀");
    });

    it("mentions and links come back as Discord's tokens, so Discord draws them", () => {
        __stubSetUser("123456789012345678", { globalName: "Deniz" });
        const content = `<@123456789012345678> ${"bak şuna ".repeat(40)} https://example.com/x`;
        setTranslation(makeKey(ID, "en"), { lang: "tr", text: "@Deniz look at this https://example.com/x", via: "relay" });
        expect(text(swapBox(inPlace(msg(content))))).toContain("<md:<@123456789012345678> look at this https://example.com/x|c1>");
    });
});

describe("⚡ on a swapped message", () => {
    it("asking again shows \"⚡ translating…\" in the marker, and the swapped text stays readable meanwhile", async () => {
        translate(LONG, "The weather is lovely today.");
        const button = __getPopoverButton(FORCE_QUALITY_POPOVER_ID)!;
        const item = button.render(msg(LONG) as any) as any;
        void item.onClick();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        const out = inPlace(msg(LONG));
        expect(text(swapBox(out))).toContain("The weather is lovely today.");
        expect(text(mark(out))).toContain("⚡ translating…");
    });
});

describe("nothing of the original is lost: custom emoji carried through, or no swap", () => {
    const E = "<:blob:111111111111111111>";
    const A = "<a:dance:222222222222222222>";
    const PARA = "Bugün hava çok güzel ve arkadaşlarla parka gitmeyi düşünüyoruz";

    it("emoji at the ends of lines and on their own line reach Discord's parser in place", () => {
        const content = `${PARA} ${E}\n${A}\n${PARA.repeat(5)} ${A}`;
        translate(content, "The weather is lovely.\n\nWe are thinking of the park.");
        const out = inPlace(msg(content));
        expect(text(swapBox(out))).toContain(`<md:The weather is lovely. ${E}\n${A}\nWe are thinking of the park. ${A}|c1>`);
        expect(text(under(msg(content)))).toBe("");
    });

    it("an emoji between words: the original stays, the translation under it (as before), nothing hidden", () => {
        const content = `${PARA} ${E} ${PARA.repeat(5)}`;
        translate(content, "The weather is lovely and we are thinking of the park.");
        const out = inPlace(msg(content));
        expect(swapBox(out)).toBeUndefined();
        expect(flat(out).some(n => n.type === "style")).toBe(false);
        expect(text(under(msg(content)))).toContain("The weather is lovely");
    });

    it("a mention the translator changed (a transliterated name): no swap, the line under it", () => {
        __stubSetUser("123456789012345678", { globalName: "Deniz" });
        const content = `<@123456789012345678> ${PARA.repeat(6)}`;
        translate(content, "@Дениз the weather is lovely");
        expect(inPlace(msg(content))).toBeNull();
        expect(text(under(msg(content)))).toContain("the weather is lovely");
    });

    it("a lost spoiler, timestamp or link: no swap", () => {
        for (const [extra, t] of [
            ["||sonunda ölüyor||", "the end: he dies"],
            ["<t:1700000000:R>", "see you then"],
            ["[burası](https://example.com/b)", "look here"]
        ] as const) {
            const content = `${PARA.repeat(5)} ${extra}`;
            translate(content, t);
            expect(inPlace(msg(content)), extra).toBeNull();
            expect(text(under(msg(content))), extra).toContain(t);
        }
    });

    it("kept ones swap: a spoiler, a timestamp, a masked link", () => {
        const content = `${PARA.repeat(5)} ||sır|| <t:1700000000:R> [burası](https://example.com/b)`;
        translate(content, "the weather ||secret|| <t:1700000000:R> [here](https://example.com/b)");
        expect(text(swapBox(inPlace(msg(content))))).toContain("||secret|| <t:1700000000:R> [here](https://example.com/b)");
    });

    it("a stored line from an earlier session, of a message edited since: never in place", async () => {
        await DataStore.set(PERSIST_KEY, [[makeKey(ID, "en"), { lang: "tr", text: "Old words.", via: "relay" }]]);
        await loadPersistedTranslations();
        expect(swapBox(inPlace(msg(LONG)))).toBeDefined();
        expect(inPlace(msg(LONG, { editedTimestamp: new Date(2026, 10, 1) }))).toBeNull();
        expect(text(under(msg(LONG, { editedTimestamp: new Date(2026, 10, 1) })))).toContain("Old words.");
        // Translated this session: in place, edited or not.
        translate(LONG, "New words.");
        expect(text(swapBox(inPlace(msg(LONG, { editedTimestamp: new Date(2026, 10, 1) }))))).toContain("New words.");
    });

    it("the parser runs once per text, not once per ask (50 long messages redraw on every translation)", () => {
        translate(LONG, "The weather is lovely today.");
        const parse = vi.spyOn(Parser, "parse");
        for (let i = 0; i < 5; i++) {
            inPlace(msg(LONG));
            under(msg(LONG));
        }
        expect(parse.mock.calls.filter(c => String(c[0]).includes("The weather is lovely today."))).toHaveLength(1);
        translate(LONG, "Another translation.");
        inPlace(msg(LONG));
        expect(parse.mock.calls.filter(c => String(c[0]).includes("Another translation."))).toHaveLength(1);
    });
});
