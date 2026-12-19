import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn();
    const relayChannels = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayChannels } },
        native: { openExternal: vi.fn() }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayChannels };
});

import plugin from "../index";
import { accountKeyFor } from "../account";
import { channelHash, PUSH_DEBOUNCE_MS } from "../channelSync";
import { channelsKeyFor, isChannelEnabled, LEGACY_ENABLED_KEY } from "../channels";
import { __resetEntitlement } from "../entitlement";
import type { NativeResponse } from "../native";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import { __resetWebpackCommon, __stubMarkAsDm, __stubSetCurrentUser, __stubSetSelectedChannel, FluxDispatcher, stubMessages } from "./stubs/webpack-common";
import { FOCUS_EVERY_MS } from "../channelSync";

/**
 * The 🌐 choices follow the Discord account, end to end through the
 * renderer: the relay's list is read once the status says linked, a choice
 * made on the other app shows in the open channel, a click here is pushed,
 * an unlinked install never asks, and each Discord account has its own lists.
 */

const ANA = "111111111111111111";
const BEA = "222222222222222222";
const HOUR = 60 * 60_000;
const SALT = "00000000000000aa";

/**
 * Hashes in flight: crypto.subtle.digest runs in Node's thread pool, so a
 * fixed number of turns missed it on a loaded machine (the full run on Linux,
 * 2026-12-19). flush() also waits until no hash is in flight.
 */
let digests = 0;
const realDigest = crypto.subtle.digest.bind(crypto.subtle);

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
    for (let i = 0; (i < 40 || digests > 0) && i < 200_000; i++) await new Promise(r => setImmediate(r));
}

function status(linked: boolean) {
    return {
        ok: true, plan: "", used: 0, cap: 0, automatic: false, ai: true, linked,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s"
    };
}

/** The relay's list for the linked account, and what the plugin sent it. */
let relayList: Record<string, { s: string; at: number; }>;
let posted: { salt: string; changes: { h: string; s: string; at: number; }[]; }[];

const globe = (channelId: string) => {
    const node: any = plugin.messagePopoverButton!.render({ id: "m", channel_id: channelId, content: "hola", author: { id: "u1" } } as any)!.icon();
    return node.type(node.props).props["data-subline-channel-icon"];
};

beforeEach(() => {
    digests = 0;
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...a: Parameters<SubtleCrypto["digest"]>) => {
        digests++;
        try { return await realDigest(...a); } finally { digests--; }
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 16, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayStatus.mockResolvedValue(status(true));
    native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => {
        const p = JSON.parse(payload);
        return { ok: true, results: p.messages.map((m: { id: string; }) => ({ id: m.id, lang: "es", text: "hello", skip: false })) };
    });
    relayList = {};
    posted = [];
    native.relayChannels.mockImplementation(async (_c: string, _i: string, json?: string) => {
        if (json === undefined) return { ok: true, salt: SALT, ch: structuredClone(relayList), now: Date.now() };
        const body = JSON.parse(json);
        posted.push(body);
        for (const c of body.changes) relayList[c.h] = { s: c.s, at: c.at };
        return { ok: true, salt: SALT, now: Date.now() };
    });
    clearStore();
    __resetTaste();
    __resetEntitlement();
    __resetSettings();
    __resetWebpackCommon();
    __resetNotices();
    __resetMessagePopover();
    DataStore.__reset();
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    settings.store.engine = "relay";
    __stubSetCurrentUser({ id: ANA, username: "ana" });
    // This computer's install id, bound to ana by her confirmed link (account.ts rule 2).
    settings.store.installId = "fedcba9876543210fedcba9876543210";
    settings.store.installBinding = { account: accountKeyFor(ANA), id: "fedcba9876543210fedcba9876543210" };
    __stubMarkAsDm("dm1");
});

afterEach(() => {
    plugin.stop!();
    vi.unstubAllGlobals();
    clearStore();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("the 🌐 choices follow the Discord account", () => {
    it("a DM switched on in the other app is on here: the open DM's 🌐 turns on and its messages are translated", async () => {
        relayList[await channelHash(SALT, "dm1")] = { s: "on", at: Date.now() - 1_000 };
        __stubSetSelectedChannel("dm1");
        await plugin.start!();
        await flush();
        expect(native.relayChannels).toHaveBeenCalled();
        expect(isChannelEnabled("dm1")).toBe(true);
        expect(globe("dm1")).toBe("on");
        native.translateBatch.mockClear();
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: { id: "d1", channel_id: "dm1", content: "hola que tal", author: { id: "u1", username: "x" } } });
        await vi.advanceTimersByTimeAsync(21_000);
        await flush();
        const sent = native.translateBatch.mock.calls.flatMap(c => JSON.parse(c[2] as string).messages.map((m: any) => m.id));
        expect(sent).toContain("d1");
    });

    it("switched on in the other app while this DM is open: what is already on screen is translated at the next focus", async () => {
        vi.stubGlobal("window", new EventTarget());
        __stubSetSelectedChannel("dm1");
        stubMessages.set("dm1", [{ id: "old1", channel_id: "dm1", content: "hola que tal", author: { id: "u1", username: "x" } }]);
        await plugin.start!();
        await flush();
        expect(globe("dm1")).toBe("off");
        relayList[await channelHash(SALT, "dm1")] = { s: "on", at: Date.now() + 1 };
        native.translateBatch.mockClear();
        vi.setSystemTime(Date.now() + FOCUS_EVERY_MS);
        (globalThis as any).window.dispatchEvent(new Event("focus"));
        await flush();
        await vi.advanceTimersByTimeAsync(21_000);
        await flush();
        expect(globe("dm1")).toBe("on");
        const sent = native.translateBatch.mock.calls.flatMap(c => JSON.parse(c[2] as string).messages.map((m: any) => m.id));
        expect(sent).toContain("old1");
    });

    it("a click here goes to the relay 2 s after the last click, as a hash", async () => {
        __stubSetSelectedChannel("dm1");
        await plugin.start!();
        await flush();
        await plugin.messagePopoverButton!.render({ id: "m", channel_id: "dm1", content: "hola", author: { id: "u1" } } as any)!.onClick!();
        expect(posted).toEqual([]);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(posted).toHaveLength(1);
        expect(posted[0]!.salt).toBe(SALT);
        expect(posted[0]!.changes).toEqual([{ h: await channelHash(SALT, "dm1"), s: "on", at: Date.now() - PUSH_DEBOUNCE_MS }]);
        expect(JSON.stringify(native.relayChannels.mock.calls)).not.toContain("dm1");
    });

    it("not linked: the relay is never asked, and the 🌐 works here exactly as before", async () => {
        native.relayStatus.mockResolvedValue(status(false));
        DataStore.clearEntitlementForTest();
        __stubSetSelectedChannel("dm1");
        await plugin.start!();
        await flush();
        expect(native.relayChannels).not.toHaveBeenCalled();
    });

    it("relay down: the click is kept on disk, and the 🌐 stays as clicked", async () => {
        native.relayChannels.mockResolvedValue({ ok: false, error: "unavailable", status: 503 });
        __stubSetSelectedChannel("dm1");
        await plugin.start!();
        await flush();
        await plugin.messagePopoverButton!.render({ id: "m", channel_id: "dm1", content: "hola", author: { id: "u1" } } as any)!.onClick!();
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(globe("dm1")).toBe("on");
        const stored = await DataStore.get<any>(channelsKeyFor(accountKeyFor(ANA)));
        expect(stored.on).toEqual(["dm1"]);
        expect(stored.dirty).toEqual(["dm1"]);
    });

    it("another Discord account on this computer has its own lists; the lists from before went to the first one", async () => {
        await DataStore.set(LEGACY_ENABLED_KEY, ["dm1"]);
        await plugin.start!();
        await flush();
        expect(isChannelEnabled("dm1")).toBe(true);
        __stubSetCurrentUser({ id: BEA, username: "bea" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: BEA } });
        await flush();
        expect(isChannelEnabled("dm1")).toBe(false);
        __stubSetCurrentUser({ id: ANA, username: "ana" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: ANA } });
        await flush();
        expect(isChannelEnabled("dm1")).toBe(true);
    });
});
