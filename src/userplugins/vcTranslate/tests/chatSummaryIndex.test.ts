import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Must exist before index.tsx's module body runs (see index.test.ts).
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relaySummary = vi.fn();
    const relayEvent = vi.fn().mockResolvedValue(true);
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relaySummary, relayEvent } }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relaySummary, relayEvent };
});

import plugin, { loadedMessageIds, setSummaryDecisionSink, SUMMARY_BAR_FIND, SUMMARY_DONE_KEY_PREFIX, SUMMARY_SIGHT_ACCESSORY_ID, summaryAckIsMarkAsRead } from "../index";
import { SUMMARY_COPY, type SummaryDecision } from "../chatSummary";
import { __resetEntitlement } from "../entitlement";
import { __resetEventsForTests } from "../events";
import settings from "../settings";
import { __beaconSnapshot } from "../statusBeacon";
import { clearStore } from "../store";
import { SURFACE_PATCHES } from "../surfaces/patches";
import { SUMMARY_SIGHT_DWELL_MS, subscribeSummary } from "../summaryUi";
import { __resetTaste } from "../taste";
import * as DataStore from "./stubs/api-datastore";
import { accessories } from "./stubs/api-messageaccessories";
import { __resetSettings } from "./stubs/api-settings";
import {
    __resetWebpackCommon, __stubReadStateThrows, __stubRest, __stubSetChannel, __stubSetCurrentUser, __stubSetSelectedChannel, __stubStoreHandler, FluxDispatcher, React as StubReact, openedModals, restCalls, stubMessages, stubReadStates
} from "./stubs/webpack-common";

/**
 * CHAT SUMMARY, wired into the plugin (the field fix): the button goes into
 * Discord's new messages bar through the patch, else next to ✦; the unread
 * state is read from Discord whenever it can change (not only at a switch);
 * the offer lives as long as Discord's own count (its bar); the plan and the owner's off switch come
 * from the status answer; and status.json says what happened. A Discord
 * lookup that fails shows nothing and breaks nothing.
 */

const HOUR = 3_600_000;
const CH = "500", GUILD = "400", ME = "42";
const id = (n: number) => String(2_000_000 + n);

const status = (state: string, extra: Record<string, unknown> = {}) => ({
    ok: true, plan: "", used: 0, cap: 0, linked: true, automatic: false, ai: state === "subscribed" || state === "buyer" || state === "on",
    tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s",
    access: { state, boosts: { used: 0, cap: 5, left: 5 }, paused: false, paymentPending: false },
    ...extra
});

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}
async function settle(ms = 5_000) {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
}

/** Function components drawn as React would (the stub only builds elements). */
function render(node: any, depth = 0): any {
    if (depth > 60) throw new Error("too deep");
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(n => render(n, depth + 1));
    if (typeof node.type === "function") {
        const kids = node.children ?? [];
        const props = { ...(node.props ?? {}), ...(kids.length === 0 ? {} : { children: kids.length === 1 ? kids[0] : kids }) };
        return render(node.type(props), depth + 1);
    }
    return { ...node, children: render(node.children ?? [], depth + 1) };
}
const flat = (node: any): any[] => {
    if (node === null || node === undefined || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(flat);
    return [node, ...flat(node.children)];
};
const text = (n: any) => JSON.stringify(n ?? null);
const summaryButtons = (tree: any) => flat(tree).filter(n => (n?.type === "button" || n?.type === "span") && typeof n.props?.["data-subline-summary"] === "string");
const summaryPanels = (tree: any) => flat(tree).filter(n => typeof n?.props?.["data-subline-summary-panel"] === "string");
/** A page for the box above the message box (floatHost reads document). */
function withDocument(): void {
    vi.stubGlobal("document", { body: { tag: "body" }, defaultView: { requestAnimationFrame: () => 0, cancelAnimationFrame: () => { }, innerHeight: 800, innerWidth: 1200 } });
}

/** Discord drawing its new messages bar: the patched-in call, as Discord makes it. */
const blueBar = (channelId = CH) => render((plugin as any).newMessagesBarSummary({ content: "139 new messages since 4:55 PM", channelId }));
/** The ✦ button in the message box of `channelId`. */
const spark = (channelId = CH) => render(plugin.chatBarButton!.render({ isMainChat: true, isAnyChat: true, channel: { id: channelId } } as any));

/** Discord: 60 messages loaded, the reader read up to #19 (40 unread). */
function discordChannel(): void {
    __stubSetChannel(CH, { id: CH, guild_id: GUILD, name: "general", type: 0 });
    stubMessages.set(CH, Array.from({ length: 60 }, (_, i) => ({ id: id(i), channel_id: CH, content: `m${i}`, author: { id: "u1", username: "tom" } })));
    stubReadStates.set(CH, { ack: id(19), count: 40, unread: true });
    __stubRest(async call => ({ body: call.url === `/channels/${CH}/messages` ? Array.from({ length: 60 }, (_, i) => ({ id: id(59 - i), type: 0, content: `m${59 - i}`, author: { id: "u1", username: "tom" } })) : [] }));
}

async function startWith(answer: unknown) {
    native.relayStatus.mockResolvedValue(answer);
    await plugin.start!();
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 3, 12)));
    native.relayStatus.mockReset();
    native.relaySummary.mockReset();
    native.translateBatch.mockReset();
    native.translateBatch.mockResolvedValue({ ok: true, results: [] });
    native.relayEvent.mockClear();
    clearStore();
    __resetTaste();
    __resetSettings();
    __resetWebpackCommon();
    __resetEntitlement();
    __resetEventsForTests();
    DataStore.__reset();
    settings.store.targetLang = "fr";
    settings.store.engine = "relay";
    discordChannel();
    __stubSetSelectedChannel("1");
    // A Discord account (the summary keeps its done book per account).
    __stubSetCurrentUser({ id: ME, username: "reader" });
});

afterEach(() => {
    plugin.stop!();
    __stubSetCurrentUser({ id: "me", username: "me" });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("the chat summary in the plugin", () => {
    it("no button under a message any more; Discord's events heard from start, not after stop; the patch ships", async () => {
        await startWith(status("subscribed"));
        expect(accessories.has("SublineSummary")).toBe(false);
        for (const ev of ["MESSAGE_CREATE", "CHANNEL_ACK", "WINDOW_FOCUS", "CHANNEL_DELETE", "THREAD_DELETE"]) expect(FluxDispatcher.isSubscribed(ev)).toBe(true);
        expect(SURFACE_PATCHES.map(p => p.find)).toContain(SUMMARY_BAR_FIND);
        plugin.stop!();
        expect(FluxDispatcher.isSubscribed("CHANNEL_ACK")).toBe(false);
    });

    it("a subscriber in a channel with 40 unread: the button INSIDE Discord's blue bar; Summarize sends French and opens the panel in the chat, never a window", async () => {
        withDocument();
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        const [button] = summaryButtons(blueBar());
        expect(button.props["data-subline-summary"]).toBe("bluebar");
        expect(text(button)).toContain(SUMMARY_COPY.barShort);
        native.relaySummary.mockResolvedValue({ ok: true, summary: { gist: "g", topics: [{ name: "n", text: "t", people: [], start: id(25) }] } });
        const stop = vi.fn();
        button.props.onClick({ stopPropagation: stop });
        expect(stop).toHaveBeenCalled();
        await flush();
        await settle(10);
        expect(native.relaySummary).toHaveBeenCalledTimes(1);
        const body = JSON.parse(native.relaySummary.mock.calls[0]![2]);
        expect(body.lang).toBe("fr");
        expect(body.messages).toHaveLength(40);
        expect(restCalls[0]).toMatchObject({ method: "get", url: `/channels/${CH}/messages`, query: { limit: 100 } });
        expect(openedModals).toHaveLength(0);
        // No host at the top here (the stub runs no effects): the same panel above the message box.
        const panel = summaryPanels(spark());
        expect(panel).toHaveLength(1);
        expect(panel[0].props["data-subline-summary-panel"]).toBe("popout");
        expect(text(panel[0])).toContain("✦ g");
        const events = native.relayEvent.mock.calls.map(c => c[2]);
        expect(events).toEqual(expect.arrayContaining(["sum_bar", "sum_click"]));
        expect(events).not.toContain("sum_copy");
    });

    it("ROUND 3: Discord's messages answer is not a list: an error with a retry, never 'the channel starts here', nothing sent", async () => {
        withDocument();
        await startWith(status("subscribed"));
        __stubRest(async call => ({ body: call.url === `/channels/${CH}/messages` ? { messages: [] } : [] }));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        summaryButtons(blueBar())[0].props.onClick({ stopPropagation() { } });
        await flush();
        await settle(10);
        expect(native.relaySummary).not.toHaveBeenCalled();
        const panel = summaryPanels(spark());
        expect(panel).toHaveLength(1);
        expect(text(panel[0])).toContain(SUMMARY_COPY.failed);
    });

    it("the panel's host at the top of the chat: a guarded child of the messages wrapper, for any channel; Discord's own value on junk or the off switch", async () => {
        await startWith(status("subscribed"));
        const el = (plugin as any).chatSummaryPanel({ id: CH, guild_id: GUILD });
        expect(el).not.toBeNull();
        expect(flat(el).some(n => n?.props?.channelId === CH)).toBe(true);
        expect(summaryPanels(render(el))).toHaveLength(0); // closed: draws nothing
        expect((plugin as any).chatSummaryPanel(undefined)).toBeNull();
        expect((plugin as any).chatSummaryPanel({ id: 5 })).toBeNull();
        plugin.stop!();
        await startWith(status("subscribed", { off: ["chat-summary"] }));
        expect((plugin as any).chatSummaryPanel({ id: CH })).toBeNull();
    });

    it("the blue bar going away keeps the panel; ✕ leaves \"✦ Summary\"; leaving ends it; back, the summarised messages are never offered again; Mark As Read drops a new offer", async () => {
        withDocument();
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        native.relaySummary.mockResolvedValue({ ok: true, summary: { gist: "g", topics: [{ name: "n", text: "t", people: [], start: id(25) }] } });
        summaryButtons(blueBar())[0].props.onClick({ stopPropagation() { } });
        await flush();
        await settle(10);
        expect(summaryPanels(spark())).toHaveLength(1);
        // Discord marks it read (the reader scrolled to the bottom): the bar goes, the panel stays.
        stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
        FluxDispatcher.dispatch("CHANNEL_ACK", { channelId: CH });
        expect(summaryPanels(spark())).toHaveLength(1);
        // The summary was drawn: its messages are done, on disk per account.
        await settle(10);
        expect(await DataStore.get(SUMMARY_DONE_KEY_PREFIX + ME)).toMatchObject({ v: 1, marks: [[CH, id(59)]] });
        // Leaving closes it for good.
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: "777", guildId: GUILD });
        expect(summaryPanels(spark())).toHaveLength(0);
        // Back while Discord still says the 40 are unread (the reader never scrolled): nothing is offered.
        stubReadStates.set(CH, { ack: id(19), count: 40, unread: true });
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(summaryButtons(blueBar())).toHaveLength(0);
        expect(summaryButtons(spark())).toHaveLength(0);
        expect(__beaconSnapshot()!.summary).toMatchObject({ reason: "summarized" });
        // 30 newer ones: the offer is back; Mark As Read (no message id) drops it.
        stubMessages.set(CH, Array.from({ length: 90 }, (_, i) => ({ id: id(i), channel_id: CH, content: `m${i}`, author: { id: "u1", username: "tom" } })));
        stubReadStates.set(CH, { ack: id(19), count: 70, unread: true });
        expect(text(summaryButtons(spark())[0])).toContain("30");
        stubReadStates.set(CH, { ack: id(89), count: 0, unread: false });
        FluxDispatcher.dispatch("CHANNEL_ACK", { channelId: CH, location: { section: "New Messages Banner", object: "Mark Channel As Read Button", objectType: "ack_manual" } });
        expect(summaryButtons(spark())).toHaveLength(0);
    });

    it("a restart of Discord: the done book is read back, nothing summarised is offered again", async () => {
        await DataStore.set(SUMMARY_DONE_KEY_PREFIX + ME, { v: 1, marks: [[CH, id(59)]] });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(summaryButtons(blueBar())).toHaveLength(0);
        expect(summaryButtons(spark())).toHaveLength(0);
        // Another account on this computer has its own book: the same chat is new to it.
        plugin.stop!();
        __stubSetCurrentUser({ id: "43", username: "other" });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(summaryButtons(blueBar())).toHaveLength(1);
        // Corrupt data on disk: ignored, the plugin draws as usual.
        plugin.stop!();
        await DataStore.set(SUMMARY_DONE_KEY_PREFIX + "43", "garbage");
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(summaryButtons(blueBar())).toHaveLength(1);
    });

    it("ROW 16: the reader's own loaded messages never count (Discord never counts them: sending marks the chat read); no count from Discord is no bar, so no offer", async () => {
        stubMessages.set(CH, [
            ...Array.from({ length: 20 }, (_, i) => ({ id: id(i), channel_id: CH, author: { id: "u1" } })),
            ...Array.from({ length: 31 }, (_, i) => ({ id: id(20 + i), channel_id: CH, author: { id: i < 2 ? ME : "u1" } }))
        ]);
        expect(loadedMessageIds(CH)).toHaveLength(49);
        expect(loadedMessageIds(CH)).not.toContain(id(20));
        // Discord has no count (only "unread"): Discord draws no bar, so no offer (2026-12-19; the loaded count is used only after a mark).
        stubReadStates.set(CH, { ack: id(19), count: 0, unread: true });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(summaryButtons(spark())).toHaveLength(0);
        expect(__beaconSnapshot()!.summary).toMatchObject({ unread: 0, source: "none", reason: "no-unread" });
    });

    it("Mark As Read is a manual ack with no message id; a manual ack of one message (or an Undo) is not", () => {
        const manual = { section: "New Messages Banner", object: "Mark Channel As Read Button", objectType: "ack_manual" };
        expect(summaryAckIsMarkAsRead({ channelId: CH, location: manual })).toBe(true);
        expect(summaryAckIsMarkAsRead({ channelId: CH, location: { object: "Mark Channel As Read Keybind", objectType: "ack_manual" } })).toBe(true);
        expect(summaryAckIsMarkAsRead({ channelId: CH, messageId: id(3), location: { object: "Undo Mark As Read", objectType: "ack_manual" } })).toBe(false);
        expect(summaryAckIsMarkAsRead({ channelId: CH, location: { objectType: "ack_automatic" } })).toBe(false);
        expect(summaryAckIsMarkAsRead({ channelId: CH })).toBe(false);
        expect(summaryAckIsMarkAsRead(undefined)).toBe(false);
    });

    it("a chat deleted: its mark leaves the book; the delete events (chats and messages: Discord's count drops with deleted unread ones) are heard from start, not after stop", async () => {
        await DataStore.set(SUMMARY_DONE_KEY_PREFIX + ME, { v: 1, marks: [[CH, id(59)], ["501", id(9)]] });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        for (const ev of ["CHANNEL_DELETE", "THREAD_DELETE", "MESSAGE_DELETE", "MESSAGE_DELETE_BULK"]) expect(FluxDispatcher.isSubscribed(ev)).toBe(true);
        FluxDispatcher.dispatch("CHANNEL_DELETE", { channel: { id: CH } });
        await settle(10);
        expect(await DataStore.get(SUMMARY_DONE_KEY_PREFIX + ME)).toEqual({ v: 1, marks: [["501", id(9)]] });
        FluxDispatcher.dispatch("THREAD_DELETE", { channel: undefined }); // junk: nothing breaks
        plugin.stop!();
        expect(FluxDispatcher.isSubscribed("THREAD_DELETE")).toBe(false);
        expect(FluxDispatcher.isSubscribed("MESSAGE_DELETE")).toBe(false);
    });

    it("unread messages deleted: Discord's count drops, the open chat is read again at once (the badge on ✦ redraws, then goes under 30)", async () => {
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        const redraw = vi.fn();
        const unsub = subscribeSummary(redraw);
        for (const [ev, left] of [["MESSAGE_DELETE", 25], ["MESSAGE_DELETE_BULK", 10]] as const) {
            redraw.mockClear();
            stubReadStates.set(CH, { ack: id(19), count: left, unread: true });
            FluxDispatcher.dispatch(ev, { id: id(30), ids: [id(30)], channelId: CH });
            expect(redraw, ev).toHaveBeenCalled();
        }
        unsub();
        expect(summaryButtons(spark())).toHaveLength(0);
    });

    it("another device reads the chat (MESSAGE_ACK, Discord's payload { channelId, messageId, manual, newMentionCount, version }) while it is not open here: a read, nothing offered on return; in the open chat it is Discord's ack (2026-12-21)", async () => {
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        // The open chat: maybe Discord's own ack echoed back; the missed 40 stay.
        stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
        FluxDispatcher.dispatch("MESSAGE_ACK", { channelId: CH, messageId: id(59), manual: false, newMentionCount: 0, version: 7 });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        // Left without reading; 40 more come; another device reads them all: back, nothing.
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: "777", guildId: GUILD });
        stubReadStates.set(CH, { ack: id(59), count: 40, unread: true });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { channelId: CH, message: { id: id(99), channel_id: CH } });
        stubReadStates.set(CH, { ack: id(99), count: 0, unread: false });
        const redraw = vi.fn();
        const unsub = subscribeSummary(redraw);
        FluxDispatcher.dispatch("MESSAGE_ACK", { channelId: CH, messageId: id(99), manual: false, newMentionCount: 0, version: 8 });
        unsub();
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(summaryButtons(spark())).toHaveLength(0);
        plugin.stop!();
        FluxDispatcher.dispatch("MESSAGE_ACK", { channelId: CH, messageId: id(59) }); // after stop: nothing breaks
    });

    it("a chat not open here (review): a voice join's ack (VOICE_CHANNEL_SELECT) is kept; a read point moved unheard (a reconnect) and then seen by a new message is a read, nothing offered", async () => {
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: "777", guildId: GUILD });
        // Nothing heard for the voice chat this session (40 unread from before the start). Discord's VOICE_CHANNEL_SELECT
        // handler acks it before any subscriber: Subline's interceptor looked first.
        __stubStoreHandler((ev, p) => { if (ev === "VOICE_CHANNEL_SELECT" && p?.channelId === CH) stubReadStates.set(CH, { ack: id(59), count: 0, unread: false }); });
        FluxDispatcher.dispatch("VOICE_CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        __stubStoreHandler(null);
        expect(stubReadStates.get(CH)).toMatchObject({ count: 0 });
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        // Left unread; the laptop sleeps; the phone reads it; a full reconnect moves Discord's read point (not heard).
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: "777", guildId: GUILD });
        stubReadStates.set(CH, { ack: id(99), count: 1, unread: true });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { channelId: CH, message: { id: id(100), channel_id: CH } });
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(summaryButtons(spark())).toHaveLength(0);
    });

    it("read by hand through the plugin (review): the mark under the read point's message stays on screen, Discord at the newest: the offer stays until the chat is away from its newest (UPDATE_CHANNEL_DIMENSIONS, Discord's isAtBottom), then goes", async () => {
        await startWith(status("subscribed"));
        const seen: SummaryDecision[] = [];
        setSummaryDecisionSink(r => { seen.push(JSON.parse(JSON.stringify(r))); });
        vi.useFakeTimers();
        try {
            FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
            stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
            FluxDispatcher.dispatch("TRY_ACK", { channelId: CH }); // Discord at the newest
            expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
            let cb!: (entries: Array<{ target: unknown; isIntersecting: boolean; }>) => void;
            vi.stubGlobal("IntersectionObserver", class { constructor(f: typeof cb) { cb = f; } observe() { } unobserve() { } disconnect() { } });
            const el = { tag: "span" };
            const effects: Array<() => unknown> = [];
            vi.spyOn(StubReact, "useRef").mockReturnValue({ current: el } as any);
            vi.spyOn(StubReact, "useEffect").mockImplementation(((fn: () => unknown) => { effects.push(fn); }) as any);
            const acc = accessories.get(SUMMARY_SIGHT_ACCESSORY_ID)!.render as (p: any) => any;
            const node = acc({ message: { id: id(19), channel_id: CH } }); // the reader's read point: right above the first missed
            node.type(node.props);
            effects[0]!();
            cb([{ target: el, isIntersecting: true }]);
            vi.advanceTimersByTime(SUMMARY_SIGHT_DWELL_MS);
            expect(seen.some(r => r.event === "first-seen")).toBe(true);
            expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false)); // all in view, never moved
            FluxDispatcher.dispatch("UPDATE_CHANNEL_DIMENSIONS", { channelId: CH, timestamp: 1, scrollTop: 900, scrollHeight: 1500, offsetHeight: 600 });
            expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false)); // at the bottom (900 === 1500 - 600)
            FluxDispatcher.dispatch("UPDATE_CHANNEL_DIMENSIONS", { channelId: CH, timestamp: 2, scrollTop: 700, scrollHeight: 1500, offsetHeight: 600 });
            expect(summaryButtons(spark())).toHaveLength(0);
            expect(seen.at(-1)).toMatchObject({ event: "offer", diag: { reason: "no-unread" } });
        } finally {
            vi.unstubAllGlobals();
            vi.useRealTimers();
            setSummaryDecisionSink(null);
        }
    });

    it("the Flux interceptor (review): added at start, before every store; always false (never cancels Discord's action); taken out at stop", async () => {
        await startWith(status("subscribed"));
        const list = (FluxDispatcher as any)._interceptors as Array<(a: any) => unknown>;
        expect(list).toHaveLength(1);
        for (const a of [{ type: "CHANNEL_SELECT", channelId: CH }, { type: "VOICE_CHANNEL_SELECT", channelId: null }, { type: "MESSAGE_CREATE" }, null, undefined, { type: "CHANNEL_SELECT", channelId: 5 }]) {
            expect(list[0]!(a)).toBe(false);
        }
        plugin.stop!();
        expect(list).toHaveLength(0);
        expect(() => FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH })).not.toThrow();
    });

it("THE FIELD DEFECT (0.2.18, 2026-12-21): 40 unread, opened, Discord acks at once (TRY_ACK / scroll / focus): the offer STAYS on ✦ with the missed count; Mark server read (BULK_ACK): gone", async () => {
        await startWith(status("subscribed"));
        const seen: SummaryDecision[] = [];
        setSummaryDecisionSink(r => { seen.push(JSON.parse(JSON.stringify(r))); });
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        for (const ev of ["TRY_ACK", "UPDATE_CHANNEL_DIMENSIONS", "ENABLE_AUTOMATIC_ACK", "WINDOW_FOCUS"]) {
            stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
            FluxDispatcher.dispatch(ev, { channelId: CH, windowId: "main", scrollTop: 0, scrollHeight: 10, offsetHeight: 10 });
            const b = summaryButtons(spark())[0];
            expect(text(b)).toContain(SUMMARY_COPY.chip(40, false));
            expect(b.props.title).toBe("✦ Summarize 40 missed messages");
        }
        expect(seen.find(r => r.event === "snapshot")).toEqual({ event: "snapshot", kind: "text", count: 40, estimated: false, source: "discord", ackedBefore: false });
        expect(seen.find(r => r.event === "ack-kept")).toMatchObject({ kept: 40, added: 40 });
        const all = JSON.stringify(seen);
        for (const leak of [CH, GUILD, ME, id(19), id(59), "\"tom\"", "\"m4\""]) expect(all).not.toContain(leak);
        FluxDispatcher.dispatch("BULK_ACK", { channels: [{ channelId: CH, messageId: id(59), readStateType: 0 }], context: "APP" });
        expect(summaryButtons(spark())).toHaveLength(0);
        expect(seen.at(-1)).toMatchObject({ event: "offer", diag: { unread: 0, reason: "no-unread" } });
        setSummaryDecisionSink(null);
    });

    it("the read-by-hand mark under each message, Discord's ack events and the side panel's open are heard from start, not after stop; deleted kept messages lower the count", async () => {
        await startWith(status("subscribed"));
        expect(accessories.has(SUMMARY_SIGHT_ACCESSORY_ID)).toBe(true);
        for (const ev of ["UPDATE_CHANNEL_DIMENSIONS", "TRY_ACK", "ENABLE_AUTOMATIC_ACK", "REGISTER_VISIBLE_INLINE_CHANNEL", "VOICE_CHANNEL_SELECT", "SIDEBAR_VIEW_CHANNEL", "BULK_ACK", "MESSAGE_ACK"]) {
            expect(FluxDispatcher.isSubscribed(ev), ev).toBe(true);
        }
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
        FluxDispatcher.dispatch("TRY_ACK", { channelId: CH });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        // 15 of the missed deleted (#20-#34): 25 left, under 30.
        FluxDispatcher.dispatch("MESSAGE_DELETE_BULK", { channelId: CH, ids: Array.from({ length: 15 }, (_, i) => id(20 + i)) });
        expect(summaryButtons(spark())).toHaveLength(0);
        plugin.stop!();
        expect(accessories.has(SUMMARY_SIGHT_ACCESSORY_ID)).toBe(false);
        for (const ev of ["UPDATE_CHANNEL_DIMENSIONS", "SIDEBAR_VIEW_CHANNEL", "BULK_ACK"]) expect(FluxDispatcher.isSubscribed(ev), ev).toBe(false);
        FluxDispatcher.dispatch("BULK_ACK", { channels: "junk" }); // after stop: nothing breaks
    });

    it("ROW 17: ✦ hidden by the reader (Vencord's right-click hide) and no host at the top: no offer in the bar either", async () => {
        vi.stubGlobal("Vencord", { Settings: { uiElements: { chatBarButtons: { VcTranslate: { enabled: false } } } } });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        await flush();
        expect(summaryButtons(blueBar())).toHaveLength(0);
        expect(__beaconSnapshot()!.summary).toMatchObject({ reason: "no-panel-place" });
    });

    it("(a) THE FIELD CASE: the channel was open before Subline looked, and 139 arrived with no switch: the button is there", async () => {
        stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
        __stubSetSelectedChannel(CH);
        await startWith(status("subscribed"));
        expect(summaryButtons(spark())).toHaveLength(0);
        stubReadStates.set(CH, { ack: id(19), count: 139, unread: true });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { channelId: CH, message: { id: id(60), channel_id: CH } });
        // The patch did not apply here (no Discord bar drawn): next to ✦.
        const chips = summaryButtons(spark());
        expect(chips).toHaveLength(1);
        expect(chips[0].props["data-subline-summary"]).toBe("chatbutton");
        expect(text(chips[0])).toContain(SUMMARY_COPY.chip(139, false));
        expect(chips[0].props.title).toBe(SUMMARY_COPY.bar(139, false));
        // Discord's bar draws it too (the bar already says how many).
        expect(text(summaryButtons(blueBar())[0])).toContain(SUMMARY_COPY.barShort);
    });

    it("(c) Discord acks the chat after opening (an ack that is not Mark As Read): the offer STAYS on ✦ (2026-12-21); an Undo moves the read point back: Discord's 40; Mark As Read: gone", async () => {
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
        FluxDispatcher.dispatch("CHANNEL_ACK", { channelId: CH });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        // Undo (a manual ack WITH a message id): Discord counts the 40 again, its bar is back, so is the offer.
        stubReadStates.set(CH, { ack: id(19), count: 40, unread: true });
        FluxDispatcher.dispatch("CHANNEL_ACK", { channelId: CH, messageId: id(19), location: { object: "Undo Mark As Read", objectType: "ack_manual" } });
        expect(text(summaryButtons(spark())[0])).toContain(SUMMARY_COPY.chip(40, false));
        // Mark As Read (a manual ack of everything): gone.
        stubReadStates.set(CH, { ack: id(59), count: 0, unread: false });
        FluxDispatcher.dispatch("CHANNEL_ACK", { channelId: CH, location: { section: "New Messages Banner", object: "Mark Channel As Read Button", objectType: "ack_manual" } });
        expect(summaryButtons(spark())).toHaveLength(0);
        expect(summaryButtons(blueBar())).toHaveLength(0);
    });

    it("(d) a voice channel's chat: the same button, status.json says voice", async () => {
        __stubSetChannel(CH, { id: CH, guild_id: GUILD, name: "Lounge", type: 2 });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(summaryButtons(blueBar())).toHaveLength(1);
        expect(__beaconSnapshot()!.summary).toMatchObject({ kind: "voice", unread: 40, source: "discord" });
    });

    it("(e) Discord's estimate (175+): the button says 175+", async () => {
        stubReadStates.set(CH, { ack: id(1), count: 175, unread: true, estimated: true });
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        // A badge on ✦ says the number; its tooltip says the words.
        expect(text(summaryButtons(spark())[0])).toContain("175+");
        expect(summaryButtons(spark())[0].props.title).toBe("✦ Summarize 175+ missed messages");
    });

    it("a 7-day period (no paid plan): the plan text instead", async () => {
        await startWith(status("on"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(text(blueBar())).toContain(SUMMARY_COPY.free);
        expect(__beaconSnapshot()!.summary).toMatchObject({ plan: "free" });
    });

    it("status.json: what it saw and where the button went, never text or names", async () => {
        await startWith(status("subscribed"));
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        spark();
        const s = __beaconSnapshot()!.summary!;
        expect(s).toMatchObject({ kind: "text", unread: 40, source: "discord", plan: "paid" });
        expect(["chatbutton", "none", "bluebar"]).toContain(s.placed);
        expect(JSON.stringify(s)).not.toMatch(/general|tom|m\d/);
    });

    it("FAILURE SHOWS NOTHING: ReadStateStore throwing draws nothing, breaks nothing, and says error in status.json", async () => {
        await startWith(status("subscribed"));
        __stubReadStateThrows(true);
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(summaryButtons(blueBar())).toHaveLength(0);
        expect(summaryButtons(spark())).toHaveLength(0);
        expect(__beaconSnapshot()!.summary).toMatchObject({ reason: "error", error: "Error" });
        __stubReadStateThrows(false);
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect(text(blueBar())).toContain("Summarize");
        // Discord handing the bar something new: Discord's bar as it was.
        expect((plugin as any).newMessagesBarSummary(undefined)).toBeNull();
        expect((plugin as any).newMessagesBarSummary({ channelId: 5 })).toBeNull();
    });

    it("the owner's off switch (\"chat-summary\" in the status answer's off list) hides it everywhere", async () => {
        await startWith(status("subscribed", { off: ["chat-summary"] }));
        expect(settings.store.remoteOff).toEqual(["chat-summary"]);
        FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: CH, guildId: GUILD });
        expect((plugin as any).newMessagesBarSummary({ channelId: CH })).toBeNull();
        expect(summaryButtons(spark())).toHaveLength(0);
    });
});
