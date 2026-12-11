import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Send in [language]" wired into the plugin (0.2.11): the ✦ click and its
 * panel, the label next to ✦, Vencord's pre-send hook (one Enter: the box
 * empties at once, Subline sends the translation with the reply), messages
 * with files (Discord's own send, held), the relay request (one message,
 * forced, `sendIn: true`), the relay's daily limit, and "You wrote". The
 * rules themselves are tests/sendIn.test.ts.
 */
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus } }
    };
    return { translateBatch, readStagedBuildId, relayStatus };
});

import plugin, {
    floatHost, IN_PLACE_ACCESSORY_ID, panelCodes, panelMousedownCloses, panelStep, panelView, SEND_IN_CSS, SEND_IN_ENTER_CHECK_MS, SEND_IN_LIMIT_KEY, SEND_IN_TIMEOUT_MS,
    SendInLabel, sendInLabelReason, SendInPanel, sendInPanelChannel, sendInQueue, sendInStatusAction, sendInStatusParts, sparkButtonOf, sparkHidden
} from "../index";
import { __resetSwap } from "../inPlace";
import { ChatBarButton } from "./stubs/api-chatbuttons";
import ErrorBoundary from "./stubs/components-errorboundary";
import { __resetEntitlement } from "../entitlement";
import { __resetSendIn, chooseSendInLang, noteChannelLanguage, PANEL_COMMON, sendInOn, turnSendInOff } from "../sendIn";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { SEND_IN_COPY } from "../upgradeCopy";
import { __resetYouWrote } from "../youWrote";
import { __resetSettings } from "./stubs/api-settings";
import * as DataStore from "./stubs/api-datastore";
import { accessories } from "./stubs/api-messageaccessories";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import {
    __resetWebpackCommon, __stubComponentDispatchThrows, __stubSetCurrentUser, __stubSetSelectedChannel, __stubSetUser, componentDispatches, FluxDispatcher, openedModals, sentMessages,
    shownToasts, React
} from "./stubs/webpack-common";

const CH = "c1";
const OTHER = "c2";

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

async function settle(ms = 1_000) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** The relay translates every message into `text`. */
function answer(fn: (input: string) => string, lang = "en") {
    native.translateBatch.mockImplementation(async (_e: string, _k: unknown, payload: string) => ({
        ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang, text: fn(m.text), skip: false }))
    }));
}

const sendRequests = () => native.translateBatch.mock.calls.map(c => JSON.parse(c[2])).filter(r => r.messages.some((m: any) => m.id === "send"));

const renderSpark = (channelId = CH): any => plugin.chatBarButton!.render({ isMainChat: true, isAnyChat: true, channel: { id: channelId } } as any);
/** The ✦ button node (the root, or inside the fragment while Send in shows something). */
const sparkNode = (root: any): any => (root?.type === "Fragment" ? flat(root).find(n => typeof n?.props?.onClick === "function" && n.props.tooltip !== undefined) : root);

function preSend(content: string, channelId = CH, options: Record<string, unknown> = {}, props: Record<string, unknown> = {}) {
    const messageObj = { content, validNonShortcutEmojis: [], invalidEmojis: [], tts: false };
    const result = (plugin as any).onBeforeMessageSend(channelId, messageObj, options, props) as Promise<unknown>;
    return { result, messageObj };
}

function panel(channelId = CH, onClose = vi.fn()) {
    return { nodes: flat(SendInPanel({ channelId, anchor: { current: null }, onClose })), onClose };
}
/** The panel's rows (languages, then Off), in order. */
const rows = (nodes: any[]) => nodes.filter(n => n.props?.role === "option");
const langRow = (nodes: any[], code: string) => rows(nodes).find(n => n.props["data-code"] === code);
const offRow = (nodes: any[]) => rows(nodes).find(n => String(n.props.className).includes("subline-sendin-off"));
const press = () => ({ preventDefault: vi.fn(), stopPropagation: vi.fn() });

/** Function components drawn as React would (the stub only builds elements). */
function expand(node: any, depth = 0): any {
    if (depth > 60) throw new Error("too deep");
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(n => expand(n, depth + 1));
    // Vencord's ErrorBoundary is kept in the tree (a test reads its fallback).
    if (typeof node.type === "function" && node.type !== ErrorBoundary) {
        const kids = node.children ?? [];
        const props = { ...(node.props ?? {}), ...(kids.length === 0 ? {} : { children: kids.length === 1 ? kids[0] : kids }) };
        return expand(node.type(props), depth + 1);
    }
    return { ...node, children: expand(node.children ?? [], depth + 1) };
}

beforeEach(async () => {
    vi.useFakeTimers();
    native.translateBatch.mockReset();
    answer(t => `ES:${t}`);
    clearStore();
    __resetTaste();
    __resetSettings();
    __resetWebpackCommon();
    __resetMessagePopover();
    __resetSendIn();
    __resetYouWrote();
    __resetSwap();
    __resetEntitlement();
    DataStore.__reset();
    delete (globalThis as any).Vencord;
    settings.store.globalAuto = false;
    settings.store.targetLang = "en";
    settings.store.engine = "relay";
    __stubSetSelectedChannel(CH);
    await plugin.start!();
    await settle(10);
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    delete (globalThis as any).Vencord;
    vi.useRealTimers();
});

describe("the ✦ click and its panel", () => {
    it("with AI on: opens Subline's own panel for this channel (no Discord menu, no plan window); a second click closes it", () => {
        const node = renderSpark();
        node.props.onClick();
        expect(sendInPanelChannel()).toBe(CH);
        expect(openedModals).toHaveLength(0);
        node.props.onClick();
        expect(sendInPanelChannel()).toBeNull();
    });

    it("without AI: the click shows the plan as before, no panel", async () => {
        plugin.stop!();
        __resetEntitlement();
        await DataStore.set("VcTranslate_entitlement", { automatic: false, ai: false, tokenExpiresAt: Number.MAX_SAFE_INTEGER, checkedAt: 0 });
        await plugin.start!();
        await settle(10);
        renderSpark().props.onClick();
        await settle(10);
        expect(sendInPanelChannel()).toBeNull();
    });

    it("on open, languages AT ONCE: the search on top, then this channel's (4 most used), then the ones chosen before, then common ones; never the reader's own; no heading box", () => {
        for (const [code, n] of [["my", 5], ["es", 4], ["fr", 3], ["de", 2], ["ja", 1], ["en", 9]] as const) {
            for (let i = 0; i < n; i++) noteChannelLanguage(CH, code, "en");
        }
        // Chosen before in other channels (newest first), Send in now off there.
        chooseSendInLang(OTHER, "ko");
        chooseSendInLang("c3", "sw");
        turnSendInOff(OTHER);
        const { nodes } = panel();
        // The search is the first thing in the panel; no heading.
        const panelDiv = nodes.find(n => n.props?.className === "subline-sendin-panel");
        expect(panelDiv.children[0].type).toBe("input");
        expect(panelDiv.children[0].props.placeholder).toBe(SEND_IN_COPY.search);
        expect(nodes.some(n => String(n.props?.className ?? "").includes("heading"))).toBe(false);
        expect(nodes.filter(n => n.props?.className === "subline-sendin-section").map(text)).toEqual(["In this channel", "Recent", "Common"]);
        const codes = rows(nodes).map(n => n.props["data-code"]);
        expect(codes.slice(0, 6)).toEqual(["my", "es", "fr", "de", "sw", "ko"]);
        // Common: in the owner's order, without any already listed, never English (the reader's).
        expect(codes.slice(6)).toEqual(PANEL_COMMON.filter(c => !["my", "es", "fr", "de", "sw", "ko", "en"].includes(c)));
        expect(codes).toContain("ja");
        expect(codes).not.toContain("en");
        expect(new Set(codes).size).toBe(codes.length);
        // English name, native name beside it.
        expect(text(langRow(nodes, "es"))).toBe("SpanishEspañol");
        // Not on yet: no Off, no check.
        expect(offRow(nodes)).toBeUndefined();
        expect(rows(nodes).some(n => n.props["data-on"] === "true")).toBe(false);
        // The list scrolls (Discord's menu look), the panel uses Discord's menu tokens.
        expect(nodes.find(n => n.props?.role === "listbox").props.className).toBe("subline-sendin-list");
        for (const rule of ["max-height: 300px", "--background-surface-higher", "--shadow-high", "--border-subtle", "border-radius: 4px", "min-height: 32px", "--interactive-background-hover", "font-size: 12px"]) {
            expect(SEND_IN_CSS, rule).toContain(rule);
        }
    });

    it("nothing known in the channel and nothing chosen before: the common languages still show at once", () => {
        const { nodes } = panel();
        expect(nodes.filter(n => n.props?.className === "subline-sendin-section").map(text)).toEqual(["Common"]);
        expect(rows(nodes).map(n => n.props["data-code"])).toEqual(PANEL_COMMON.filter(c => c !== "en"));
    });

    it("the reader's own language is never listed, whichever section would have it", () => {
        settings.store.targetLang = "tr";
        noteChannelLanguage(CH, "tr", "en");
        noteChannelLanguage(CH, "es", "en");
        chooseSendInLang(OTHER, "tr");
        const codes = rows(panel().nodes).map(n => n.props["data-code"]);
        expect(codes).not.toContain("tr");
        expect(codes[0]).toBe("es");
        expect(codes.length).toBeGreaterThan(10);
    });

    it("one click on any row turns Send in on and closes; the press never takes the focus from the search (the first click lands)", () => {
        noteChannelLanguage(CH, "my", "en");
        const { nodes, onClose } = panel();
        for (const row of rows(nodes)) {
            const e = press();
            row.props.onMouseDown(e);
            expect(e.preventDefault).toHaveBeenCalled();
        }
        // A row deep in the list (a common one) works on the first click too.
        langRow(nodes, "vi").props.onClick();
        expect(sendInOn(CH)).toBe(true);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(componentDispatches.map(d => d.event)).toContain("TEXTAREA_FOCUS");
    });

    it("while on: the current language has a check, and Off (last, after a line) turns it off", () => {
        noteChannelLanguage(CH, "es", "en");
        chooseSendInLang(CH, "es");
        const { nodes, onClose } = panel();
        const es = langRow(nodes, "es");
        expect(es.props["data-on"]).toBe("true");
        expect(flat(es).some(n => typeof n.type === "function" && n.type.name === "PanelCheck")).toBe(true);
        expect(rows(nodes).filter(n => n.props["data-on"] === "true")).toHaveLength(1);
        const all = rows(nodes);
        expect(all[all.length - 1]).toBe(offRow(nodes));
        expect(text(offRow(nodes))).toBe(SEND_IN_COPY.off);
        expect(nodes.some(n => n.props?.className === "subline-sendin-sep")).toBe(true);
        offRow(nodes).props.onClick();
        expect(sendInOn(CH)).toBe(false);
        expect(onClose).toHaveBeenCalled();
    });

    it("the current language is listed even when no section would have it", () => {
        chooseSendInLang(CH, "sw");
        __resetSendIn();
        // Memory of choices lost (a fresh store), but Send in is on in Swahili here again.
        chooseSendInLang(CH, "sw");
        const view = panelView(CH, "", "en", "sw");
        expect(view.items.some(i => i.kind === "lang" && i.code === "sw")).toBe(true);
        expect(view.items[view.items.length - 1]).toEqual({ kind: "off" });
    });

    it("the search filters ALL languages by English or native name (no section labels); nothing found says so", () => {
        noteChannelLanguage(CH, "fr", "en");
        const search = (q: string) => panelView(CH, q, "en", null);
        expect(search("turk").sections).toEqual([{ key: "search", codes: ["tr", ...search("turk").sections[0]!.codes.slice(1)] }]);
        expect(search("Türkçe").items[0]).toEqual({ kind: "lang", code: "tr" });
        expect(search("日本").items[0]).toEqual({ kind: "lang", code: "ja" });
        expect(search("swah").items[0]).toEqual({ kind: "lang", code: "sw" });
        expect(search("english").items).toEqual([]);
        expect(search("zzzz").sections).toEqual([]);
        // While on: Off is not a search result, so Enter after a search that found nothing changes nothing.
        chooseSendInLang(CH, "es");
        expect(panelView(CH, "zzzz", "en", "es").items).toEqual([]);
        expect(panelView(CH, "fre", "en", "es").items).toEqual([{ kind: "lang", code: "fr" }]);
        expect(panelView(CH, "", "en", "es").items.at(-1)).toEqual({ kind: "off" });
        // The rendered panel says "No language found" only for a search (the stub cannot type; the empty case is what it draws).
        expect(panel().nodes.some(n => n.props?.className === "subline-sendin-empty")).toBe(false);
    });

    it("the ✦ hover text is gone while the panel is open (it never sits over the panel), and back once it closes", () => {
        // One ✦ button drawn again and again: its refs (the panel's owner) stay, as React keeps them.
        const refs: { current: unknown; }[][] = [[], []];
        let at = 0;
        let box = 0;
        const spy = vi.spyOn(React, "useRef").mockImplementation((init: unknown) => {
            const k = at++;
            return (refs[box]![k] ??= { current: init }) as any;
        });
        const draw = (channelId = CH, which = 0) => { at = 0; box = which; return renderSpark(channelId); };
        const button = (root: any) => (root?.type === ChatBarButton ? root : flat(root).find(n => n.type === ChatBarButton));
        try {
            const closed = draw();
            expect(button(closed).props.tooltip).toBeTruthy();
            button(closed).props.onClick();
            expect(sendInPanelChannel()).toBe(CH);
            const open = draw();
            expect(button(open).props.tooltip).toBeUndefined();
            expect(flat(open).some(n => n.type === SendInPanel)).toBe(true);
            // Another box (the side panel's) keeps its hover text.
            expect(button(draw(OTHER, 1)).props.tooltip).toBeTruthy();
            button(open).props.onClick();
            expect(sendInPanelChannel()).toBeNull();
            expect(button(draw()).props.tooltip).toBeTruthy();
        } finally {
            spy.mockRestore();
        }
    });

    it("(the old check, kept) a fresh button with no panel has its hover text", () => {
        const button = (root: any) => flat(root).find(n => n.type === ChatBarButton) ?? (root?.type === ChatBarButton ? root : undefined);
        const closed = renderSpark();
        expect(button(closed).props.tooltip).toBeTruthy();
    });

    it("Enter in the search picks the highlighted language", () => {
        noteChannelLanguage(CH, "fr", "en");
        const { nodes } = panel();
        const input = nodes.find(n => n.type === "input");
        input.props.onKeyDown({ key: "Enter", preventDefault() { }, stopPropagation() { } });
        expect(sendInOn(CH)).toBe(true);
    });

    it("Vencord's pre-send hook missing from Discord: never turned on, the reader is told", () => {
        const patch = { find: ".handleSendMessage,onResize:" };
        (globalThis as any).Vencord = { Plugins: { plugins: { MessageEventsAPI: { patches: [patch] } } }, WebpackPatcher: { patches: [patch] } };
        noteChannelLanguage(CH, "es", "en");
        const { nodes, onClose } = panel();
        langRow(nodes, "es").props.onClick();
        expect(sendInOn(CH)).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
        expect(shownToasts.map(t => t.text)).toContain(SEND_IN_COPY.unavailable);
    });
});

describe("the label next to ✦", () => {
    it("shows only while Send in is on: '→ Spanish', and ✕ turns it off", () => {
        expect(renderSpark().type).not.toBe("Fragment");
        chooseSendInLang(CH, "es");
        const root = renderSpark();
        expect(root.type).toBe("Fragment");
        const label = flat(root).find(n => n.type === SendInLabel);
        expect(label.props.channelId).toBe(CH);
        const parts = flat(SendInLabel({ channelId: CH, onOpen: () => { } }));
        expect(text(parts.find(n => n.props?.className === "subline-sendin-name"))).toBe("→ Spanish");
        parts.find(n => n.props?.className === "subline-sendin-x").props.onClick({ stopPropagation() { } });
        expect(sendInOn(CH)).toBe(false);
        // The ✦ button itself is unchanged.
        expect(sparkNode(root).props.tooltip).toBeTruthy();
    });

    it("clicking the name opens the panel", () => {
        chooseSendInLang(CH, "es");
        const onOpen = vi.fn();
        flat(SendInLabel({ channelId: CH, onOpen })).find(n => n.props?.className === "subline-sendin-name").props.onClick({ stopPropagation() { } });
        expect(onOpen).toHaveBeenCalled();
    });
});

describe("Enter with Send in on", () => {
    beforeEach(() => { chooseSendInLang(CH, "es"); });

    it("one Enter: the box empties at once; one forced request for one message, marked sendIn; the translation is sent with the reply", async () => {
        const dispatched: unknown[] = [];
        const realDispatch = FluxDispatcher.dispatch;
        (FluxDispatcher as any).dispatch = (e: unknown, p?: unknown) => { dispatched.push(e); return realDispatch(e as string, p); };
        try {
            const reply = { messageReference: { channel_id: CH, message_id: "m9" }, allowedMentions: { parse: ["users"], replied_user: true } };
            const { result } = preSend("hi <@123>, see https://x.y/z", CH, reply);
            expect(await result).toEqual({ cancel: true });
            expect(componentDispatches).toEqual([{ event: "CLEAR_TEXT" }]);
            expect(dispatched).toContainEqual({ type: "DELETE_PENDING_REPLY", channelId: CH });
            await settle(10);
            const reqs = sendRequests();
            expect(reqs).toHaveLength(1);
            expect(reqs[0]).toMatchObject({ targetLang: "es", force: true, sendIn: true, context: [], messages: [{ id: "send", text: "hi {0}, see {1}" }] });
            expect(sentMessages).toHaveLength(1);
            expect(sentMessages[0]).toMatchObject({ channelId: CH, message: { content: "ES:hi <@123>, see https://x.y/z", tts: false }, options: reply });
        } finally {
            (FluxDispatcher as any).dispatch = realDispatch;
        }
    });

    it("the reader switched channel meanwhile: it still goes to the channel it was typed in", async () => {
        let release!: (v: unknown) => void;
        native.translateBatch.mockImplementation(() => new Promise(r => { release = r; }));
        await preSend("hello").result;
        await settle(10);
        __stubSetSelectedChannel(OTHER);
        release({ ok: true, results: [{ id: "send", lang: "en", text: "hola", skip: false }] });
        await settle(10);
        expect(sentMessages.map(m => [m.channelId, m.message.content])).toEqual([[CH, "hola"]]);
    });

    it("slash commands and channels without Send in are never touched", async () => {
        expect(await preSend("/shrug").result).toBeUndefined();
        expect(await preSend("hello", OTHER).result).toBeUndefined();
        await settle(10);
        expect(sendRequests()).toHaveLength(0);
        expect(componentDispatches).toEqual([]);
    });

    it("relay down: nothing is sent; the status line offers Try again and Send as written", async () => {
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        expect(await preSend("hello").result).toEqual({ cancel: true });
        await settle(10);
        expect(sentMessages).toEqual([]);
        const view = sendInQueue.view(CH)!;
        expect(sendInStatusParts(view)).toEqual({ text: SEND_IN_COPY.failed, actions: ["tryAgain", "sendAsWritten"] });
        // The status line is drawn with the ✦ button.
        expect(renderSpark().type).toBe("Fragment");
        sendInStatusAction(CH, view.kind, "sendAsWritten");
        expect(sentMessages.map(m => m.message.content)).toEqual(["hello"]);
    });

    it("no answer within 8 s: nothing is sent, and the late answer is not used", async () => {
        expect(SEND_IN_TIMEOUT_MS).toBe(8_000);
        let release!: (v: unknown) => void;
        native.translateBatch.mockImplementation(() => new Promise(r => { release = r; }));
        await preSend("hello").result;
        await settle(SEND_IN_TIMEOUT_MS + 10);
        expect(sendInQueue.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.timeout });
        release({ ok: true, results: [{ id: "send", lang: "en", text: "hola", skip: false }] });
        await settle(10);
        expect(sentMessages).toEqual([]);
    });

    it("the relay's Send in limit: kept with the note, the label turns grey, later messages go as written; translation of messages is not held", async () => {
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 429 send_in_limit", errorCode: "send_in_limit", retryAfterMs: 3_600_000 });
        await preSend("hello").result;
        await settle(10);
        expect(sendInQueue.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.limit });
        expect(await DataStore.get(SEND_IN_LIMIT_KEY)).toBe(new Date().toISOString().slice(0, 10));
        const label = flat(SendInLabel({ channelId: CH, onOpen: () => { } }));
        expect(label[0].props["data-grey"]).toBe("true");
        expect(text(label)).toContain(SEND_IN_COPY.labelLimit);
        // Next message: as written, no request.
        expect(await preSend("how are you").result).toBeUndefined();
        expect(sendRequests()).toHaveLength(1);
        // Not a cooldown: incoming messages still translate.
        answer(t => `EN:${t}`);
        settings.store.globalAuto = true;
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: { id: "77", channel_id: CH, content: "bonjour tout le monde", author: { id: "u1", username: "ana" } } });
        await settle(21_000);
        expect(native.translateBatch.mock.calls.some(c => JSON.parse(c[2]).messages.some((m: any) => m.id === "77"))).toBe(true);
    });

    it("the day ceiling (ai_paused): kept with the paused note", async () => {
        native.translateBatch.mockResolvedValue({ ok: false, error: "HTTP 429", errorCode: "ai_paused", retryAfterMs: 3_600_000 });
        await preSend("hello").result;
        await settle(10);
        expect(sendInQueue.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.paused });
        expect(sentMessages).toEqual([]);
    });

    it("Discord's message box events broke: nothing asked or sent, the text stays in the box", async () => {
        __stubComponentDispatchThrows();
        expect(await preSend("hello").result).toEqual({ cancel: true });
        await settle(10);
        expect(sendRequests()).toHaveLength(0);
        expect(sentMessages).toEqual([]);
        expect(sendInQueue.view(CH)).toEqual({ kind: "note", text: SEND_IN_COPY.boxNotCleared });
    });
});

describe("a message with files", () => {
    beforeEach(() => { chooseSendInLang(CH, "es"); });

    it("Discord's own send is held and sends the translation with the files; the box is not emptied by Subline", async () => {
        const { result, messageObj } = preSend("look at this", CH, {}, { hasAttachments: true });
        expect(await result).toBeUndefined();
        expect(messageObj.content).toBe("ES:look at this");
        expect(componentDispatches).toEqual([]);
        expect(sentMessages).toEqual([]);
    });

    it("a failure: Discord's send is cancelled, text and files stay; Send as written arms the next Enter", async () => {
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        const { result } = preSend("look at this", CH, {}, { hasAttachments: true });
        expect(await result).toEqual({ cancel: true });
        const view = sendInQueue.view(CH)!;
        expect(sendInStatusParts(view)).toEqual({ text: SEND_IN_COPY.failed, actions: ["tryAgain", "sendAsWritten"] });
        sendInStatusAction(CH, view.kind, "sendAsWritten");
        expect(sendInQueue.view(CH)).toEqual({ kind: "note", text: SEND_IN_COPY.pressEnterAsWritten });
        const again = preSend("look at this", CH, {}, { hasAttachments: true });
        expect(await again.result).toBeUndefined();
        expect(again.messageObj.content).toBe("look at this");
        expect(sendRequests()).toHaveLength(1);
    });

    it("stickers and @silent go the same way", async () => {
        expect(await preSend("hello", CH, { stickerIds: ["1"] }).result).toBeUndefined();
        const silent = preSend("@silent hello there");
        expect(await silent.result).toBeUndefined();
        // @silent never reaches the model and stays first, so Discord still sends it silently.
        expect(silent.messageObj.content).toBe("@silent ES:hello there");
        expect(sendRequests().map(r => r.messages[0].text)).toContain("hello there");
        expect(sentMessages).toEqual([]);
    });
});

describe("(sent in …) after the reader's own Send in message, its hover \"You wrote\"", () => {
    beforeEach(() => {
        chooseSendInLang(CH, "es");
        (globalThis as any).CSS = { supports: () => true };
    });
    afterEach(() => { delete (globalThis as any).CSS; });

    const own = (id: string, content: string, extra: Record<string, unknown> = {}) => ({ id, channel_id: CH, content, author: { id: "me" }, ...extra });
    const draw = (message: unknown) => expand(accessories.get(IN_PLACE_ACCESSORY_ID)!.render({ message }));

    async function sendOne(id = "900", typed = "hello friends") {
        await preSend(typed).result;
        await settle(10);
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: own(id, `ES:${typed}`) });
    }

    it("no extra line: the text drawn in Discord's place, then a small \"(sent in Spanish)\" inline; its hover says what was typed", async () => {
        await sendOne();
        expect(accessories.get(IN_PLACE_ACCESSORY_ID)!.position).toBe(0);
        const out = draw(own("900", "ES:hello friends"));
        const nodes = flat(out);
        const box = nodes.find(n => n.props?.["data-subline-swap"] === "900");
        expect(box.props["data-subline-in-place"]).toBe("sentIn");
        // Discord's own text of this message is hidden, only in this message's article.
        const css = text(nodes.find(n => n.type === "style"));
        expect(css).toContain('[role="article"]:has([data-subline-swap="900"]) [id="message-content-900"]{display:none !important}');
        // The text, parsed as Discord parses a message, then the marker on the same line.
        expect(text(box)).toContain("<md:ES:hello friends|c1>");
        const tip = nodes.find(n => n.type === "discord-tooltip");
        expect(tip.props.text).toBe("You wrote: hello friends");
        const mark = nodes.find(n => n.props?.["data-subline-sent-in"] === "");
        expect(text(mark)).toBe("(sent in Spanish)");
        expect(mark.props.style.fontSize).toBe("0.625rem");
        // No grey "You wrote:" line anywhere.
        expect(text(out)).not.toMatch(/^You wrote/);
        expect(nodes.some(n => String(n.props?.className ?? "").includes("you-wrote"))).toBe(false);
    });

    it("someone else's message with the same id, a message Send in did not send, Discord's local copy while sending, a failed send: nothing", async () => {
        await sendOne();
        expect(draw({ id: "900", channel_id: CH, content: "x", author: { id: "u1" } })).toBeNull();
        expect(draw(own("901", "typed by hand"))).toBeNull();
        expect(draw(own("900", "ES:hello friends", { state: "SENDING" }))).toBeNull();
        expect(draw(own("900", "ES:hello friends", { state: "SEND_FAILED" }))).toBeNull();
        expect(draw(own("900", "ES:hello friends", { state: "SENT" }))).not.toBeNull();
    });

    it("an edited message keeps Discord's \"(edited)\" (it lived in the hidden text)", async () => {
        await sendOne();
        const nodes = flat(draw(own("900", "ES:hello friends, edited", { editedTimestamp: new Date(2026, 10, 6, 12, 0) })));
        expect(text(nodes.find(n => n.props?.["data-subline-edited"] === ""))).toBe("(edited)");
        expect(text(nodes.find(n => n.props?.["data-subline-swap"] === "900"))).toContain("ES:hello friends, edited");
    });

    it("a long original is cut in the hover (300 characters), mentions read as names", async () => {
        const long = "word ".repeat(100).trim();
        await sendOne("902", long);
        const tip = flat(draw(own("902", `ES:${long}`))).find(n => n.type === "discord-tooltip");
        const shown = [...tip.props.text.slice("You wrote: ".length)];
        expect(shown.length).toBeLessThanOrEqual(301);
        expect(shown.length).toBeGreaterThan(290);
        expect(tip.props.text.endsWith("…")).toBe(true);
        expect(tip.props.text.startsWith("You wrote: word word")).toBe(true);
    });

    it("mentions in what was typed read as names in the hover", async () => {
        __stubSetUser("123456789012345678", { globalName: "Deniz" });
        await sendOne("903", "hi <@123456789012345678> how are you");
        const tip = flat(draw(own("903", "ES:hi <@123456789012345678> how are you"))).find(n => n.type === "discord-tooltip");
        expect(tip.props.text).toBe("You wrote: hi @Deniz how are you");
    });

    it("the darker row (owner screenshot): nothing Subline draws can colour a message row", async () => {
        await sendOne();
        const nodes = flat(draw(own("900", "ES:hello friends")));
        for (const n of nodes) {
            const style = n.props?.style ?? {};
            for (const k of ["background", "backgroundColor", "boxShadow", "outline"]) expect(style[k], k).toBeUndefined();
        }
        // Every rule of the panel's style sheet is Subline's own class; none reaches Discord's message rows.
        const selectors = SEND_IN_CSS.split("}").map(r => r.split("{")[0]!.trim()).filter(Boolean);
        expect(selectors.length).toBeGreaterThan(10);
        for (const sel of selectors) for (const part of sel.split(",")) expect(part.trim(), sel).toMatch(/^\.subline-/);
        // The in-place rules hide Discord's text of one message; they set no colour.
        const css = text(nodes.find(n => n.type === "style"));
        expect(css).not.toMatch(/background|box-shadow|outline/);
    });

    it("Discord's tooltip throws: the same words with a plain hover, never a crash (the boundary's fallback)", async () => {
        await sendOne();
        const nodes = flat(draw(own("900", "ES:hello friends")));
        const boundary = nodes.find(n => n.props?.wrappedProps?.tip === "You wrote: hello friends");
        const fallback = expand({ type: boundary.props.fallback, props: { wrappedProps: boundary.props.wrappedProps }, children: [] });
        expect(fallback.props.title).toBe("You wrote: hello friends");
        expect(text(fallback)).toBe("(sent in Spanish)");
    });

    it("a browser without :has(): nothing hidden, the marker alone under the message (small)", async () => {
        await sendOne();
        (globalThis as any).CSS = { supports: () => false };
        const nodes = flat(draw(own("900", "ES:hello friends")));
        expect(nodes.some(n => n.type === "style")).toBe(false);
        expect(nodes[0].props["data-subline-in-place"]).toBe("sentInLine");
        expect(text(nodes[0])).toBe("(sent in Spanish)");
    });

    it("gone with the plugin", () => {
        plugin.stop!();
        expect(accessories.has(IN_PLACE_ACCESSORY_ID)).toBe(false);
        void plugin.start!();
    });
});


describe("review fixes (0.2.11)", () => {
    /** A tiny DOM: an element with a parent, `closest` by a test, `contains` by ancestry. */
    interface FakeEl { tag: string; role?: string; attrs?: Record<string, string>; parent: FakeEl | null; closest(sel: string): FakeEl | null; contains(n: unknown): boolean; }
    function el(tag: string, parent: FakeEl | null, role?: string, attrs?: Record<string, string>): FakeEl {
        const me: FakeEl = {
            tag, role, attrs, parent,
            closest(sel: string) {
                for (let n: FakeEl | null = me; n; n = n.parent) {
                    if (sel.includes('[role="button"]') && n.role === "button") return n;
                    if (sel.split(",").map(x => x.trim()).includes(n.tag)) return n;
                    if (sel === "[data-subline-sendin-label]" && n.attrs?.["data-subline-sendin-label"] !== undefined) return n;
                }
                return null;
            },
            contains(n: unknown) {
                for (let x = n as FakeEl | null; x; x = x.parent) if (x === me) return true;
                return false;
            }
        };
        return me;
    }

    it("✦ is Discord's Clickable (a div role=button): a mousedown on it never closes the panel, so its click closes it (no close-and-reopen)", () => {
        const page = el("div", null);
        const clickable = el("div", page, "button");
        const wrapper = el("div", clickable);
        const glyph = el("span", wrapper);
        const panelEl = el("div", page);
        const inPanel = el("button", panelEl);
        const label = el("span", page, undefined, { "data-subline-sendin-label": "" });
        const labelName = el("button", label);
        const elsewhere = el("div", page);
        const button = sparkButtonOf(glyph as any);
        expect(button).toBe(clickable);
        expect(panelMousedownCloses(glyph as any, panelEl as any, button as any)).toBe(false);
        expect(panelMousedownCloses(wrapper as any, panelEl as any, button as any)).toBe(false);
        expect(panelMousedownCloses(inPanel as any, panelEl as any, button as any)).toBe(false);
        expect(panelMousedownCloses(labelName as any, panelEl as any, button as any)).toBe(false);
        expect(panelMousedownCloses(elsewhere as any, panelEl as any, button as any)).toBe(true);
        expect(panelMousedownCloses(null, panelEl as any, button as any)).toBe(false);
        // The ✦ click then toggles the panel shut.
        const node = renderSpark();
        node.props.onClick();
        expect(sendInPanelChannel()).toBe(CH);
        node.props.onClick();
        expect(sendInPanelChannel()).toBeNull();
    });

    it("arrow keys wrap round the rows", () => {
        expect(panelStep(0, 3, "ArrowDown")).toBe(1);
        expect(panelStep(2, 3, "ArrowDown")).toBe(0);
        expect(panelStep(0, 3, "ArrowUp")).toBe(2);
        expect(panelStep(-1, 3, "ArrowDown")).toBe(0);
        expect(panelStep(-1, 3, "ArrowUp")).toBe(2);
        expect(panelStep(0, 0, "ArrowDown")).toBe(-1);
    });

    it("typing in the search lists matches from ALL languages (not the channel's), never the reader's own", () => {
        noteChannelLanguage(CH, "fr", "en");
        // Nothing typed: the channel's first, then the common ones.
        expect(panelCodes(CH, "", "en")[0]).toBe("fr");
        expect(panelCodes(CH, "burm", "en")).toEqual(["my"]);
        expect(panelCodes(CH, "españ", "en")).toContain("es");
        expect(panelCodes(CH, "engl", "en")).not.toContain("en");
    });

    it("the AI pause: the label turns grey and says so; the first message is kept, the next go as written", async () => {
        chooseSendInLang(CH, "es");
        native.translateBatch.mockResolvedValue({ ok: false, error: "HTTP 429", errorCode: "ai_paused", retryAfterMs: 3_600_000 });
        await preSend("hello").result;
        await settle(10);
        expect(sendInQueue.view(CH)).toMatchObject({ kind: "failed", note: SEND_IN_COPY.paused });
        expect(sendInLabelReason()).toBe(SEND_IN_COPY.labelPaused);
        const label = flat(SendInLabel({ channelId: CH, onOpen: () => { } }));
        expect(label[0].props["data-grey"]).toBe("true");
        expect(text(label)).toContain(SEND_IN_COPY.labelPaused);
        expect(SEND_IN_COPY.paused).toContain("Next messages go as written");
        const before = sendRequests().length;
        expect(await preSend("how are you").result).toBeUndefined();
        expect(sendRequests()).toHaveLength(before);
    });

    it("Vencord's send hook missing after a Discord update: a Send in already on shows grey with the reason", () => {
        chooseSendInLang(CH, "es");
        expect(sendInLabelReason()).toBe("");
        const patch = { find: ".handleSendMessage,onResize:" };
        (globalThis as any).Vencord = { Plugins: { plugins: { MessageEventsAPI: { patches: [patch] } } }, WebpackPatcher: { patches: [patch] } };
        expect(sendInLabelReason()).toBe(SEND_IN_COPY.labelUnavailable);
        const label = flat(SendInLabel({ channelId: CH, onOpen: () => { } }));
        expect(label[0].props["data-grey"]).toBe("true");
    });

    it("✦ hidden by the reader: Send in acts as off (nothing translated, kept or refused where nobody can see it)", async () => {
        chooseSendInLang(CH, "es");
        (globalThis as any).Vencord = { Settings: { uiElements: { chatBarButtons: { VcTranslate: { enabled: false } } } } };
        expect(sparkHidden()).toBe(true);
        expect(await preSend("hello").result).toBeUndefined();
        await settle(10);
        expect(sendRequests()).toHaveLength(0);
        expect(componentDispatches).toEqual([]);
        (globalThis as any).Vencord.Settings.uiElements.chatBarButtons.VcTranslate.enabled = true;
        expect(sparkHidden()).toBe(false);
    });

    it("a translation past Discord's 2000 is kept, not sent; with Nitro (4000) it goes", async () => {
        chooseSendInLang(CH, "es");
        answer(t => t.repeat(3));
        const typed = "word ".repeat(150).trim(); // 749 → 2249
        await preSend(typed).result;
        await settle(10);
        expect(sentMessages).toEqual([]);
        expect(sendInQueue.offered(CH)[0]).toMatchObject({ original: typed, note: SEND_IN_COPY.tooLongOut });
        sendInQueue.reset();
        __stubSetCurrentUser({ id: "me", username: "me", premiumType: 2 } as any);
        await preSend(typed + " x").result;
        await settle(10);
        expect(sentMessages).toHaveLength(1);
    });

    it("Try again on a message with files presses Enter for the reader; with no box to press in, the line says to press Enter", async () => {
        chooseSendInLang(CH, "es");
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        await preSend("look at this", CH, {}, { hasAttachments: true }).result;
        const view = sendInQueue.view(CH)!;
        expect(view.kind).toBe("boxFailed");
        sendInStatusAction(CH, view.kind, "tryAgain");
        expect(sendInQueue.view(CH)).toEqual({ kind: "note", text: SEND_IN_COPY.pressEnter });
        expect(SEND_IN_ENTER_CHECK_MS).toBeGreaterThan(0);
    });

    it("the plugin stops with a message kept: it is put back in the open channel's box, and the reader is told", async () => {
        chooseSendInLang(CH, "es");
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        await preSend("good morning").result;
        await settle(10);
        componentDispatches.length = 0;
        plugin.stop!();
        expect(componentDispatches).toContainEqual({ event: "INSERT_TEXT", payload: { rawText: "good morning", plainText: "good morning" } });
        expect(shownToasts.map(t => t.text)).toContain(SEND_IN_COPY.lostOnStop.replace("{n}", "1"));
        await plugin.start!();
    });
});

describe("review fixes 2 (0.2.11)", () => {
    it("Send in never waits behind incoming batches in the rate gate: its request goes at once", async () => {
        const { acquireSlot, BURST_CAPACITY } = await import("../rateGate");
        for (let i = 0; i < BURST_CAPACITY; i++) await acquireSlot();
        void acquireSlot();
        void acquireSlot();
        chooseSendInLang(CH, "es");
        const { result } = preSend("hello friends");
        expect(await result).toEqual({ cancel: true });
        await settle(10);
        expect(sendRequests()).toHaveLength(1);
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]).toMatchObject({ channelId: CH, message: { content: "ES:hello friends" } });
    });

    function vencordWith(source: string) {
        const patch = { find: ".handleSendMessage,onResize:", replacement: { match: /channel:\w\}\)\.then\(/, replace: () => "y" } };
        const f = function () { };
        f.toString = () => source;
        (globalThis as any).Vencord = {
            Plugins: { plugins: { MessageEventsAPI: { patches: [patch] } } },
            WebpackPatcher: { patches: [] },
            Webpack: { wreq: { m: { 1: f } } }
        };
    }

    it("a Discord update kept the hook's find but moved its code (Vencord dropped the patch from pending): never turned on; a Send in already on shows grey", () => {
        vencordWith("a.handleSendMessage,onResize:b;send({chan:e}).then(x)");
        noteChannelLanguage(CH, "es", "en");
        const { nodes, onClose } = panel();
        langRow(nodes, "es").props.onClick();
        expect(sendInOn(CH)).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
        expect(shownToasts.map(t => t.text)).toContain(SEND_IN_COPY.unavailable);
        chooseSendInLang(CH, "es");
        expect(sendInLabelReason()).toBe(SEND_IN_COPY.labelUnavailable);
    });

    it("the hook's code fits: Send in turns on", () => {
        vencordWith("a.handleSendMessage,onResize:b;send({channel:e}).then(x)");
        noteChannelLanguage(CH, "es", "en");
        langRow(panel().nodes, "es").props.onClick();
        expect(sendInOn(CH)).toBe(true);
        expect(sendInLabelReason()).toBe("");
    });

    const own = (id: string, content: string, extra: Record<string, unknown> = {}) =>
        FluxDispatcher.dispatch("MESSAGE_CREATE", { optimistic: true, message: { id, channel_id: CH, content, author: { id: "me" }, type: 0, ...extra } });

    it("the canary: an own message leaves this Discord in a Send in channel without the hook; Send in stops (grey, told once)", () => {
        chooseSendInLang(CH, "es");
        own("n1", "hello friends");
        expect(sendInLabelReason()).toBe(SEND_IN_COPY.labelUnavailable);
        expect(shownToasts.filter(t => t.text === SEND_IN_COPY.unavailable)).toHaveLength(1);
        own("n2", "again");
        expect(shownToasts.filter(t => t.text === SEND_IN_COPY.unavailable)).toHaveLength(1);
    });

    it("the canary stays quiet: the hook ran, Subline sent it, a forward, someone else, a message from another device, or Send in off", async () => {
        own("n0", "before Send in");
        chooseSendInLang(CH, "es");
        own("n1", "forwarded", { message_snapshots: [{}] });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { optimistic: true, message: { id: "n2", channel_id: CH, content: "x", author: { id: "u1" }, type: 0 } });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: { id: "n3", channel_id: CH, content: "from my phone", author: { id: "me" }, type: 0 } });
        await preSend("hello friends").result;
        await settle(10);
        own("n4", "ES:hello friends");
        expect(sendInLabelReason()).toBe("");
        // A Discord retry of a message Subline sent, much later.
        await settle(60_000);
        own("n5", "ES:hello friends");
        expect(sendInLabelReason()).toBe("");
        expect(shownToasts.map(t => t.text)).not.toContain(SEND_IN_COPY.unavailable);
    });
});

describe("the ✦ panel in a voice channel chat (field report 2026-11-11)", () => {
    /** A page of its own: a call popped out into its own window, or the main one. */
    const page = (full: object | null = null) => {
        const win: any = { innerHeight: 800, innerWidth: 400, requestAnimationFrame: () => 1, cancelAnimationFrame: () => { } };
        const doc: any = { body: { tag: "body" }, fullscreenElement: full, defaultView: win, addEventListener: vi.fn(), removeEventListener: vi.fn() };
        return { doc, win, glyph: { ownerDocument: doc } as any };
    };
    const portalOf = (glyph: any) => flat(expand(SendInPanel({ channelId: CH, anchor: { current: glyph }, onClose: vi.fn() }))).find(n => n.type === "portal");

    it("is drawn in the page that holds ✦, never in another window's page", () => {
        const popout = page();
        expect(floatHost(popout.glyph)).toEqual({ doc: popout.doc, win: popout.win, mount: popout.doc.body });
        expect(portalOf(popout.glyph).props.container).toBe(popout.doc.body);
    });

    it("is drawn inside a call shown full screen (nothing outside it shows)", () => {
        const stage = { tag: "call" };
        const full = page(stage);
        expect(floatHost(full.glyph)!.mount).toBe(stage);
        expect(portalOf(full.glyph).props.container).toBe(stage);
    });

    it("listens for Esc and outside clicks in that same page", () => {
        const popout = page();
        const effects: Array<() => unknown> = [];
        const spy = vi.spyOn(React, "useEffect").mockImplementation(((fn: () => unknown) => { effects.push(fn); }) as any);
        try {
            SendInPanel({ channelId: CH, anchor: { current: popout.glyph }, onClose: vi.fn() });
        } finally { spy.mockRestore(); }
        for (const fn of effects) fn();
        expect(popout.doc.addEventListener.mock.calls.map((c: any[]) => c[0]).sort()).toEqual(["keydown", "mousedown"]);
    });
});
