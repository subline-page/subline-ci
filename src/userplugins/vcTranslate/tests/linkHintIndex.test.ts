import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The same hoisted native stand-in as linking028.test.ts, plus relayEvent.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayLink = vi.fn();
    const relayLinkPoll = vi.fn();
    const relayEvent = vi.fn().mockResolvedValue(true);
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayLink, relayLinkPoll, relayEvent } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayLink, relayLinkPoll, relayEvent, openExternal };
});

import plugin from "../index";
import { __resetEntitlement, linkState } from "../entitlement";
import { __resetEventsForTests } from "../events";
import { LINK_REDIRECT_URI } from "../link";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { LINK_COPY } from "../upgradeCopy";
import { toggleChannelOptOut } from "../channels";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import {
    __resetWebpackCommon, __stubMarkAsDm, __stubSetCurrentUser, __stubSetSelectedChannel, FluxDispatcher, OAuth2AuthorizeModal, openedModals, stubMessages
} from "./stubs/webpack-common";
import { lastModalOpened } from "./helpers/modals";

/**
 * THE LINK LINE (0.2.11): while the account is not linked, the newest
 * message in the open channel that Subline would translate carries
 * "Link your Discord account to translate · Link". Local detection only;
 * its Link is the bar's Link.
 */

const CHANNEL = "c1";
const HOUR = 60 * 60_000;
const ANA = { id: "111111111111111111", username: "ana" };
const SPANISH = "hola amigo, ¿cómo estás hoy? quiero ir a la playa mañana";
const ENGLISH = "hello friend, how are you doing today? I want to go to the beach tomorrow";
const AUTHORIZED = `${LINK_REDIRECT_URI}?code=discordcode123`;
const msg = (id: string, content: string, authorId = "u1", channelId = CHANNEL) =>
    ({ id, channel_id: channelId, content, author: { id: authorId, username: "x" } });

async function flush() {
    for (let i = 0; i < 60; i++) await Promise.resolve();
}

function v3(fields: { automatic: boolean; linked: boolean; }) {
    return {
        ok: true, plan: "", used: 0, cap: 0,
        automatic: fields.automatic, ai: false, linked: fields.linked,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s"
    };
}

const render = (message: unknown) => {
    const el: any = plugin.renderMessageAccessory!({ message } as any);
    return el.type(el.props);
};
const text = (node: any): string => {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    return text(node.children);
};
function clickables(node: any, out: { label: string; click: () => void; }[] = []) {
    if (node === null || typeof node !== "object") return out;
    if (Array.isArray(node)) { for (const c of node) clickables(c, out); return out; }
    if (typeof node.props?.onClick === "function") out.push({ label: text(node), click: () => node.props.onClick({ preventDefault() { } }) });
    clickables(node.children, out);
    return out;
}
const hasHint = (message: unknown) => text(render(message)).includes(LINK_COPY.hint);
const authorizeWindows = () => openedModals.length;

function setMessages(list: unknown[], channelId = CHANNEL) {
    stubMessages.set(channelId, list);
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 10, 6, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayEvent.mockResolvedValue(true);
    clearStore();
    __resetTaste();
    __resetEntitlement();
    __resetSettings();
    __resetWebpackCommon();
    __resetNotices();
    __resetMessagePopover();
    __resetEventsForTests();
    DataStore.__reset();
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    settings.store.engine = "google";
    settings.store.installId = "0123456789abcdef0123456789abcdef";
    __stubSetSelectedChannel(CHANNEL);
    __stubSetCurrentUser({ ...ANA });
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
});

async function start(linked: boolean, automatic = false) {
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic, linked }));
    await plugin.start!();
    await flush();
    // The silent link (a new install) found no code: the bar and the line show.
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
}

describe("the link line", () => {
    it("shows under the newest foreign message while not linked, with a Link action", async () => {
        const list = [msg("1", SPANISH), msg("2", SPANISH)];
        setMessages(list);
        await start(false);
        expect(linkState()).toBe("unlinked");
        const node = render(list[1]);
        expect(text(node)).toBe(`${LINK_COPY.hint} · ${LINK_COPY.button}`);
        expect(clickables(node).map(c => c.label)).toEqual([LINK_COPY.button]);
        // At most one per channel: the older foreign message has none.
        expect(hasHint(list[0])).toBe(false);
        // No request of any kind for it.
        expect(native.translateBatch).not.toHaveBeenCalled();
    });

    it("never under a message in the reader's language, nor the reader's own", async () => {
        const list = [msg("1", SPANISH), msg("2", ENGLISH), msg("3", SPANISH, ANA.id)];
        setMessages(list);
        await start(false);
        expect(hasHint(list[1])).toBe(false);
        expect(hasHint(list[2])).toBe(false);
        // The newest foreign message that is not the reader's own carries it.
        expect(hasHint(list[0])).toBe(true);
    });

    it("nothing when the channel holds only the reader's language", async () => {
        const list = [msg("1", ENGLISH), msg("2", ENGLISH)];
        setMessages(list);
        await start(false);
        expect(list.some(hasHint)).toBe(false);
    });

    it("hidden once linked, and never for a linked account", async () => {
        const list = [msg("1", SPANISH)];
        setMessages(list);
        await start(true, true);
        expect(hasHint(list[0])).toBe(false);
    });

    it("goes as soon as the link is done", async () => {
        const list = [msg("1", SPANISH)];
        setMessages(list);
        await start(false);
        expect(hasHint(list[0])).toBe(true);
        native.relayLink.mockResolvedValue({ ...v3({ automatic: true, linked: true }) });
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        clickables(render(list[0]))[0]!.click();
        const { el } = lastModalOpened();
        expect(el.type).toBe(OAuth2AuthorizeModal);
        el.props.callback({ location: AUTHORIZED });
        await flush();
        await vi.advanceTimersByTimeAsync(1_000);
        await flush();
        expect(linkState()).toBe("linked");
        expect(hasHint(list[0])).toBe(false);
    });

    it("not in a channel the reader switched off, nor in a DM not opted in, nor a channel not on screen", async () => {
        setMessages([msg("1", SPANISH)]);
        setMessages([msg("d1", SPANISH, "u1", "dm")], "dm");
        setMessages([msg("o1", SPANISH, "u1", "other")], "other");
        __stubMarkAsDm("dm");
        await start(false);
        expect(hasHint(msg("1", SPANISH))).toBe(true);
        expect(hasHint(msg("o1", SPANISH, "u1", "other"))).toBe(false);
        __stubSetSelectedChannel("dm");
        expect(hasHint(msg("d1", SPANISH, "u1", "dm"))).toBe(false);
        __stubSetSelectedChannel(CHANNEL);
        await toggleChannelOptOut(CHANNEL);
        await flush();
        expect(hasHint(msg("1", SPANISH))).toBe(false);
    });

    it("moves to a newer foreign message when one arrives", async () => {
        const list: any[] = [msg("1", SPANISH)];
        setMessages(list);
        await start(false);
        expect(hasHint(list[0])).toBe(true);
        list.push(msg("2", SPANISH));
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: list[1] });
        await vi.advanceTimersByTimeAsync(1);
        expect(hasHint(list[0])).toBe(false);
        expect(hasHint(list[1])).toBe(true);
    });

    it("its Link opens Discord's window once for a double click, and counts link_prompt at most once", async () => {
        const list = [msg("1", SPANISH)];
        setMessages(list);
        await start(false);
        const before = authorizeWindows();
        const link = clickables(render(list[0]))[0]!;
        link.click();
        link.click();
        expect(authorizeWindows()).toBe(before + 1);
        expect(lastModalOpened().el.type).toBe(OAuth2AuthorizeModal);
        for (let i = 0; i < 5; i++) render(list[0]);
        await flush();
        const prompts = native.relayEvent.mock.calls.filter(c => c[2] === "link_prompt");
        expect(prompts).toHaveLength(1);
    });
});
