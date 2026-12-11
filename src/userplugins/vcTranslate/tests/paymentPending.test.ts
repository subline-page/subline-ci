import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same hoisted native stand-in as planIndex.test.ts: index.tsx reads it at import.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayCheckout = vi.fn();
    const relayRedeem = vi.fn();
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayCheckout, relayRedeem } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayCheckout, relayRedeem, openExternal };
});

import plugin, { FORCE_QUALITY_POPOVER_ID } from "../index";
import { PENDING_SHOWN_FOR_MS, POLL_EVERY_MS } from "../checkout";
import { accountKeyFor } from "../account";
import { __resetEntitlement, ENTITLEMENT_REFRESH_MS, setEntitlement } from "../entitlement";
import type { NativeResponse } from "../native";
import settings, { PlanCard } from "../settings";
import { clearStore, makeKey, setTranslation } from "../store";
import { __resetTaste } from "../taste";
import { isPaymentPending, openUpgrade } from "../upgradeBridge";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __getPopoverButton, __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import {
    __resetWebpackCommon, __stubSetSelectedChannel, closedModals, openedModals, shownToasts
} from "./stubs/webpack-common";
import { confirmAccount, lastModalOpened } from "./helpers/modals";

/**
 * P4: while a payment is on its way, every place that sells says "Payment
 * being confirmed" and offers no second purchase. P5: when AI (or Automatic)
 * switches on, a panel selling it closes.
 */

const CHANNEL = "c1";
const HOUR = 60 * 60_000;
const ROMANIZED = "ana bghit nmchi l dar daba";
const SESSION = "https://checkout.dodopayments.com/session/cks_1";
const PENDING = "Payment on its way";
const msg = (id: string, content: string) => ({ id, channel_id: CHANNEL, content, author: { id: "u1", username: "ana" } });

async function flush() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
}

/**
 * A status answer for a computer linked to the signed-in Discord account
 * (0.2.8: an install whose link state is not known is asked about before
 * anything is sold; linking028 tests that path).
 */
function v2(fields: { automatic: boolean; ai?: boolean; code?: string; previews?: { used: number; cap: number }; }) {
    return {
        ok: true, plan: "", used: 0, cap: 0, linked: true,
        automatic: fields.automatic, ai: fields.ai === true,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s",
        ...(fields.code !== undefined ? { code: fields.code } : {}),
        ...(fields.previews !== undefined ? { previews: fields.previews } : {})
    };
}

const text = (node: any): string => {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    return text(node.children);
};
function clickables(node: any, out: { label: string }[] = []) {
    if (node === null || typeof node !== "object") return out;
    if (Array.isArray(node)) { for (const c of node) clickables(c, out); return out; }
    if (typeof node.props?.onClick === "function") out.push({ label: text(node) });
    clickables(node.children, out);
    return out;
}
const render = (message: unknown) => {
    const el: any = plugin.renderMessageAccessory!({ message } as any);
    return el.type(el.props);
};
const card = () => PlanCard() as any;
const cardLinks = () => clickables(card()).map(c => c.label);

/** Render the modal opened last, as Discord would (inside its ErrorBoundary: this is the window). */
function lastModal() {
    return lastModalOpened().el;
}

const INSTALL_ID = "0123456789abcdef0123456789abcdef";

async function startAs(level: "none" | "automatic", previews = { used: 0, cap: 5 }) {
    // The installer's id is the signed-in account's (its confirmed link bound it, account.ts rule 2).
    settings.store.installId = INSTALL_ID;
    settings.store.installBinding = { account: accountKeyFor("me"), id: INSTALL_ID };
    if (level === "none") {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(v2({ automatic: false }));
    } else {
        DataStore.setEntitlementForTest({ automatic: true, ai: false, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
        native.relayStatus.mockResolvedValue(v2({ automatic: true, code: "slp_auto", previews }));
    }
    await plugin.start!();
    await flush();
}

/** Press a plan in the plan panel (0 monthly, 1 annual; "Enter a code" comes first). */
async function buyAi(plan = 0) {
    openUpgrade();
    lastModal().props.actions.filter((a: any) => /^\$/.test(String(a.text)))[plan].onClick();
    // 0.2.8: the account confirm before anything binds.
    confirmAccount();
    await flush();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 8, 25, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    native.relayCheckout.mockResolvedValue({ ok: true, url: SESSION });
    native.translateBatch.mockImplementation(async (engine: string, _k: string, payload: string): Promise<NativeResponse> => ({
        ok: true,
        results: JSON.parse(payload).messages.map((m: { id: string }) => engine === "google"
            ? { id: m.id, lang: "ar", text: "I want to walk", skip: false, conf: 0.4 }
            : { id: m.id, lang: "ar", text: "I want to go home now", skip: false })
    }));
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
    settings.store.engine = "google";
    __stubSetSelectedChannel(CHANNEL);
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
});

/** The relay answers purchase_pending: a payment it has really seen is on its way. */
const PAYING = { ok: false, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 };

describe("P4: a checkout was opened and closed unpaid (0.2.15)", () => {
    it("nothing says a payment is on its way: Subscribe and the prices stay, and a price opens the page again", async () => {
        await startAs("automatic");
        await buyAi();
        expect(native.openExternal).toHaveBeenCalledWith(SESSION);
        expect(isPaymentPending()).toBe(false);
        expect(text(card())).not.toContain(PENDING);
        expect(cardLinks()).toContain("Subscribe");
        await buyAi(1);
        expect(native.openExternal).toHaveBeenCalledTimes(2);
        expect(native.relayCheckout).toHaveBeenCalledTimes(2);
    });

    it("the purchase still switches on by itself from the poll, and the open panel closes", async () => {
        await startAs("automatic");
        await buyAi();
        const opened = openedModals.length;
        openUpgrade();
        native.relayStatus.mockResolvedValue(v2({ automatic: true, ai: true, code: "LK-AI" }));
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        await flush();
        expect(closedModals).toContain(`modal-${opened + 1}`);
        expect(cardLinks()).not.toContain("Subscribe");
    });
});

describe("P4: a payment on its way (the relay said purchase_pending)", () => {
    it("the plan card, ⚡ and the panel say \"Payment on its way\" and sell nothing, until AI lands", async () => {
        await startAs("automatic");
        expect(cardLinks()).toContain("Subscribe");

        native.relayCheckout.mockResolvedValue(PAYING);
        await buyAi();
        expect(isPaymentPending()).toBe(true);

        // Plan card: plain words, no Subscribe link.
        expect(text(card())).toContain(PENDING);
        expect(cardLinks()).not.toContain("Subscribe");

        // The panel: "Payment on its way", Enter a code and OK, and no plan to buy.
        const opened = openedModals.length;
        openUpgrade();
        expect(openedModals.length).toBe(opened + 1);
        const panel = lastModal();
        expect(panel.props.subtitle).toBe(PENDING);
        expect(text(panel.children)).toBe("Your payment is still being confirmed. It switches on by itself.");
        expect(panel.props.actions.map((a: any) => a.text)).toEqual(["Enter a code", "OK"]);
        expect(native.relayCheckout).toHaveBeenCalledTimes(1);

        // AI lands: the poll sees it, the pending panel closes, Subscribe is gone for good.
        native.relayStatus.mockResolvedValue(v2({ automatic: true, ai: true, code: "LK-AI" }));
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        await flush();
        expect(isPaymentPending()).toBe(false);
        expect(closedModals).toContain(`modal-${opened + 1}`);
        expect(text(card())).not.toContain(PENDING);
        expect(cardLinks()).not.toContain("Subscribe");
    });

    it("⚡ with today's previews used offers no Subscribe while paying, and its press says what happens next", async () => {
        await startAs("automatic", { used: 5, cap: 5 });
        setTranslation(makeKey("1", "en"), { lang: "ar", text: "I want to walk", via: "google", conf: 1 } as any);
        const before = __getPopoverButton(FORCE_QUALITY_POPOVER_ID)!.render(msg("1", ROMANIZED) as any)!;
        expect(before.label).toBe("No AI translations left today · Subscribe");

        native.relayCheckout.mockResolvedValue(PAYING);
        await buyAi();
        const during = __getPopoverButton(FORCE_QUALITY_POPOVER_ID)!.render(msg("1", ROMANIZED) as any)!;
        expect(during.label).toBe(PENDING);
        during.onClick!();
        expect(lastModal().props.subtitle).toBe(PENDING);
        expect(native.relayCheckout).toHaveBeenCalledTimes(1);
    });

    it("the ⚡ line carries nothing to buy, before or while paying (decision 6: no \"· Add AI\")", async () => {
        await startAs("automatic");
        setTranslation(makeKey("1", "en"), { lang: "ar", text: "I want to walk", via: "google", conf: 0.4 } as any);
        __getPopoverButton(FORCE_QUALITY_POPOVER_ID)!.render(msg("1", ROMANIZED) as any)!.onClick!();
        await flush();
        expect(text(render(msg("1", ROMANIZED)))).toBe("✦ ar · I want to go home now");
        expect(clickables(render(msg("1", ROMANIZED)))).toEqual([]);

        native.relayCheckout.mockResolvedValue(PAYING);
        await buyAi();
        const line = render(msg("1", ROMANIZED));
        expect(text(line)).toBe("✦ ar · I want to go home now");
        expect(clickables(line)).toEqual([]);
    });

    it("an install with nothing: Subscribe becomes the words while it is paid for; Enter a code stays", async () => {
        await startAs("none");
        expect(cardLinks()).toEqual(["Subscribe", "Enter a code"]);
        native.relayCheckout.mockResolvedValue(PAYING);
        await buyAi(0);
        expect(native.relayCheckout.mock.calls[0]![1]).toBe("monthly");
        expect(text(card())).toContain(PENDING);
        expect(cardLinks()).toEqual(["Enter a code"]);
    });

    it("stops after PENDING_SHOWN_FOR_MS, so a payment that never lands does not hide Subscribe for two days", async () => {
        await startAs("automatic");
        native.relayCheckout.mockResolvedValue(PAYING);
        await buyAi();
        expect(isPaymentPending()).toBe(true);
        await vi.advanceTimersByTimeAsync(PENDING_SHOWN_FOR_MS);
        await flush();
        expect(isPaymentPending()).toBe(false);
        expect(cardLinks()).toContain("Subscribe");
    });
});

describe("P4: the relay says purchase_pending", () => {
    it("opens nothing, and shows \"Payment on its way\" in place of Subscribe", async () => {
        await startAs("automatic");
        native.relayCheckout.mockResolvedValue({ ok: false, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 });
        await buyAi(1);
        expect(native.openExternal).not.toHaveBeenCalled();
        expect(shownToasts.map(t => t.text)).toContain("Your payment is still being confirmed. It switches on by itself.");
        expect(isPaymentPending()).toBe(true);
        expect(cardLinks()).not.toContain("Subscribe");
        openUpgrade();
        expect(lastModal().props.subtitle).toBe(PENDING);
    });
});

describe("P5: what was being sold switched on", () => {
    it("an open plan panel closes when AI switches on, whichever way it arrived", async () => {
        await startAs("automatic");
        openUpgrade();
        const key = `modal-${openedModals.length}`;
        expect(closedModals).not.toContain(key);
        // A status refresh (not the checkout poll) brings AI.
        native.relayStatus.mockResolvedValue(v2({ automatic: true, ai: true, code: "LK-AI" }));
        await vi.advanceTimersByTimeAsync(ENTITLEMENT_REFRESH_MS);
        await flush();
        expect(closedModals).toContain(key);
        // And nothing offers Subscribe any more; the ✦ click still opens the
        // plan panel, with nothing to buy or enter.
        expect(cardLinks()).not.toContain("Subscribe");
        const before = openedModals.length;
        openUpgrade();
        expect(openedModals.length).toBe(before + 1);
        expect(lastModal().props.actions.map((a: any) => a.text)).toEqual(["OK"]);
    });

    it("an open plan panel stays open when ✦ is only off (it still sells), and closes once subscribed", async () => {
        await startAs("none");
        openUpgrade();
        const key = `modal-${openedModals.length}`;
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: Date.now() + HOUR, checkedAt: Date.now() });
        expect(closedModals).not.toContain(key);
        setEntitlement({
            automatic: false, ai: true, tokenExpiresAt: Date.now() + HOUR, checkedAt: Date.now(),
            access: { state: "subscribed", boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false }
        });
        expect(closedModals).toContain(key);
    });

    it("a plan panel left open closes when a payment starts elsewhere", async () => {
        await startAs("automatic");
        openUpgrade();
        const first = `modal-${openedModals.length}`;
        // A second panel's press finds a payment on its way; the first panel is still open.
        native.relayCheckout.mockResolvedValue(PAYING);
        await buyAi();
        expect(closedModals).toContain(first);
    });

    it("a panel the reader closed with its own button is not closed again", async () => {
        await startAs("automatic");
        native.relayCheckout.mockResolvedValue({ ok: false, error: "relay checkout: HTTP 409", errorCode: "already_owned", status: 409 });
        await buyAi();
        setEntitlement({ automatic: true, ai: true, tokenExpiresAt: Date.now() + HOUR, checkedAt: Date.now() });
        expect(closedModals).toEqual([]);
    });
});
