import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The same hoisted native stand-in as linkIndex.test.ts, plus relayEvent.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayLink = vi.fn();
    const relayLinkPoll = vi.fn();
    const relayCheckout = vi.fn();
    const relayEvent = vi.fn().mockResolvedValue(true);
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayLink, relayLinkPoll, relayCheckout, relayEvent } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayLink, relayLinkPoll, relayCheckout, relayEvent, openExternal };
});

import plugin from "../index";
import { __resetEntitlement } from "../entitlement";
import { __resetEventsForTests } from "../events";
import { LINK_REDIRECT_URI } from "../link";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { LINK_COPY } from "../upgradeCopy";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices, popNotice, shownNotices } from "./stubs/api-notices";
import ErrorBoundary from "./stubs/components-errorboundary";
import * as DataStore from "./stubs/api-datastore";
import { __resetClipboard } from "./stubs/utils-clipboard";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import { __resetWebpackCommon, __stubRest, __stubSetCurrentUser, __stubSetSelectedChannel, OAuth2AuthorizeModal, openedModals } from "./stubs/webpack-common";

/**
 * FUNNEL STEPS, end to end through the renderer: each hook point sends its
 * step once (relay POST /v1/event through the transport), and nothing on
 * screen changes because of it.
 */

const HOUR = 60 * 60_000;
const AUTHORIZED = `${LINK_REDIRECT_URI}?code=discordcode123`;

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

function v3(fields: { automatic: boolean; linked: boolean; code?: string; }) {
    return {
        ok: true, plan: "", used: 0, cap: 0,
        automatic: fields.automatic, ai: false, linked: fields.linked,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR,
        token: "t.s",
        ...(fields.code !== undefined ? { code: fields.code } : {})
    };
}

const linkBars = () => shownNotices.filter(n => n.message === LINK_COPY.notice);
const sent = () => native.relayEvent.mock.calls.map(c => c[2]);

function lastModal() {
    const renderFn = openedModals[openedModals.length - 1]!;
    const top = renderFn({ transitionState: 1, onClose: vi.fn() });
    return top?.type === ErrorBoundary ? top.children[0] : top;
}

function pressLink() {
    linkBars()[0]!.onOkClick();
    popNotice();
    const el = lastModal();
    expect(el.type).toBe(OAuth2AuthorizeModal);
    return el.props;
}

async function startUnlinked() {
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
    await plugin.start!();
    await flush();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 20, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    native.relayEvent.mockResolvedValue(true);
    native.translateBatch.mockResolvedValue({ ok: true, results: [] });
    __resetEventsForTests();
    clearStore();
    __resetTaste();
    __resetEntitlement();
    __resetSettings();
    __resetWebpackCommon();
    __resetNotices();
    __resetMessagePopover();
    __resetClipboard();
    DataStore.__reset();
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    settings.store.engine = "google";
    __stubSetSelectedChannel("c1");
    __stubSetCurrentUser({ id: "111111111111111111", username: "ana" });
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
});

describe("funnel steps", () => {
    it("the Link bar sends link_prompt once, with this install's bearer and only the name", async () => {
        await startUnlinked();
        expect(linkBars()).toHaveLength(1);
        await flush();
        expect(sent()).toEqual(["link_prompt"]);
        const [credential, install, name] = native.relayEvent.mock.calls[0]!;
        expect(install).toMatch(/^free_[0-9a-f]{32}$/);
        expect(credential).toBe(install);
        expect(name).toBe("link_prompt");
        expect(native.relayEvent.mock.calls[0]).toHaveLength(3);
    });

    it("Link opens the window (link_open); Cancel closes it (link_cancel); the bar comes back as before", async () => {
        await startUnlinked();
        const props = pressLink();
        await flush();
        expect(sent()).toEqual(["link_prompt", "link_open"]);
        props.callback({ canceled: true, location: `${LINK_REDIRECT_URI}?error=access_denied` });
        props.onClose();
        await flush();
        expect(sent()).toEqual(["link_prompt", "link_open", "link_cancel"]);
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(linkBars()).toHaveLength(1);
        // A second round in the same session sends nothing again.
        pressLink().onClose();
        await flush();
        expect(native.relayEvent).toHaveBeenCalledTimes(3);
    });

    it("linked with nothing on the account: link_done, then the plan panel with the prices sends price_seen", async () => {
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: false, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        const props = pressLink();
        props.callback({ location: AUTHORIZED });
        props.onClose();
        await flush();
        expect(lastModal().props.title).toBe("AI translation");
        // 0.2.15: the panel says where it was opened from (price_seen_other), then the original step.
        expect(sent()).toEqual(["link_prompt", "link_open", "link_done", "price_seen_other", "price_seen"]);
    });

    it("a silent re-link (no bar, no window) sends no link_done, so the Link step never shows more links than opens", async () => {
        __stubRest(async call => call.method === "get"
            ? { body: { authorized: true } }
            : { body: { location: `${LINK_REDIRECT_URI}?code=silentcode42` } });
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        await startUnlinked();
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(linkBars()).toHaveLength(0);
        expect(sent()).toEqual([]);
    });

    it("linked to an account with a plan: link_done, and no price_seen", async () => {
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true, code: "slp_acct" }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true, code: "slp_acct" }));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(sent()).toEqual(["link_prompt", "link_open", "link_done"]);
    });

    it("Activate while not linked opens the Link, never the price: no price_seen", async () => {
        await startUnlinked();
        const { openUpgrade } = await import("../upgradeBridge");
        openUpgrade();
        await flush();
        expect(lastModal().type).toBe(OAuth2AuthorizeModal);
        expect(sent()).not.toContain("price_seen");
    });

    it("the browser fallback: its authorize page is link_open, and 5 minutes with no link is link_cancel", async () => {
        await startUnlinked();
        const { __stubOAuthModalMissing } = await import("./stubs/webpack-common");
        __stubOAuthModalMissing();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        linkBars()[0]!.onOkClick();
        await flush();
        expect(native.openExternal).toHaveBeenCalledTimes(1);
        expect(sent()).toEqual(["link_prompt", "link_open"]);
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 5_000);
        await flush();
        expect(sent()).toEqual(["link_prompt", "link_open", "link_cancel"]);
    });

    it("a failing event call changes nothing on screen and never stops the link", async () => {
        native.relayEvent.mockRejectedValue(new Error("ipc down"));
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true, code: "slp_acct" }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true, code: "slp_acct" }));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(linkBars()).toHaveLength(0);
    });

    it("an older main process without relayEvent: nothing is sent and nothing breaks", async () => {
        const helpers = (globalThis as any).VencordNative.pluginHelpers.VcTranslate;
        const saved = helpers.relayEvent;
        delete helpers.relayEvent;
        try {
            await startUnlinked();
            expect(linkBars()).toHaveLength(1);
            pressLink().onClose();
            await flush();
            expect(linkBars()).toHaveLength(1);
        } finally {
            helpers.relayEvent = saved;
        }
    });
});
