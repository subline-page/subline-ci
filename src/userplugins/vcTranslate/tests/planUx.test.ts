import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same hoisted native stand-in as planIndex.test.ts: index.tsx reads it at import.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayLink = vi.fn();
    const relayCheckout = vi.fn();
    const relayRedeem = vi.fn();
    const relayEvent = vi.fn().mockResolvedValue(true);
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayLink, relayCheckout, relayRedeem, relayEvent } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayLink, relayCheckout, relayRedeem, relayEvent, openExternal };
});

import plugin, { FORCE_QUALITY_POPOVER_ID, PLAN_NOTES_KEY, SPARK_CSS, UPDATE_PANEL_KEY } from "../index";
import { accountKeyFor } from "../account";
import { POLL_EVERY_MS } from "../checkout";
import { __resetEntitlement, ENTITLEMENT_REFRESH_MS, entitlementLevel, linkState } from "../entitlement";
import { LINK_REDIRECT_URI } from "../link";
import type { NativeResponse } from "../native";
import type { PlanAccess } from "../planAccess";
import settings, { PlanCard } from "../settings";
import { __resetEventsForTests } from "../events";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { PLAN_COPY, UPGRADE_COPY, WHATS_NEW_URL } from "../upgradeCopy";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices, shownNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __getPopoverButton, __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import {
    __resetWebpackCommon, __stubSetCurrentUser, __stubSetSelectedChannel, __userClosesModal, FluxDispatcher, OAuth2AuthorizeModal, openedModals, React, shownToasts, stubMessages
} from "./stubs/webpack-common";
import { confirmAccount, lastModalOpened, renderModal } from "./helpers/modals";

/**
 * THE PLAN UX OF 0.2.9 (spec decisions 5, 6, 11, 12, 13, 15 and the
 * edge-case table), end to end through the renderer, with a fake clock and
 * the relay's answers: the ✦ chat-bar button in every state, the one plan
 * panel, the last-day notice and the ended panel (each once per period, per
 * computer, per Discord account), the update panel (once), ⚡ after a period,
 * and the hidden ceiling's one notice.
 */

const CHANNEL = "c1";
const OTHER = "c2";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const INSTALL_ID = "0123456789abcdef0123456789abcdef";
const BEARER = `free_${INSTALL_ID}`;
const CHECKOUT = "https://checkout.dodopayments.com/session/cks_plan";
const AUTHORIZED = `${LINK_REDIRECT_URI}?code=discordcode123`;
const msg = (id: string, content: string) => ({ id, channel_id: CHANNEL, content, author: { id: "u1", username: "ana" } });

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

type AccessIn = Partial<PlanAccess> & Pick<PlanAccess, "state">;
const ON_STATES = ["not_started", "on", "subscribed", "buyer"];

/** A 0.2.9 /v1/status answer (what native.relayStatus hands the renderer), linked unless said. */
function s029(a: AccessIn, extra: { ai?: boolean; automatic?: boolean; aiUntil?: number; code?: string; linked?: boolean; } = {}) {
    const access: PlanAccess = { boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false, resetsAt: Date.now() + DAY, ...a };
    const ai = extra.ai ?? ON_STATES.includes(a.state);
    const aiUntil = extra.aiUntil ?? (a.state === "on" ? a.endsAt : undefined);
    return {
        ok: true, plan: "", used: 0, cap: 0, linked: extra.linked ?? true,
        automatic: extra.automatic ?? false, ai,
        ...(aiUntil !== undefined ? { aiUntil } : {}),
        ...(extra.code !== undefined ? { code: extra.code } : {}),
        previews: { used: access.boosts.used, cap: access.boosts.cap },
        access, token: "t.s", tokenExpiresAt: Date.now() + 7 * DAY
    };
}

const BOOSTS = { used: 0, cap: 5, left: 5 };
const running = (endsIn: number, kind: "new" | "promo" = "new"): AccessIn => {
    const days = kind === "new" ? 3 : 30;
    return { state: "on", kind, periodDays: days, startedAt: Date.now() + endsIn - days * DAY, endsAt: Date.now() + endsIn };
};
const ended = (endedAgo = DAY, kind: "new" | "promo" = "new"): AccessIn => {
    const days = kind === "new" ? 3 : 30;
    return { state: "ended", kind, periodDays: days, startedAt: Date.now() - endedAgo - days * DAY, endsAt: Date.now() - endedAgo, boosts: BOOSTS };
};

/* ---- the ✦ button ---- */

const renderButton = (props: object = { isMainChat: true, isAnyChat: true }) => plugin.chatBarButton!.render(props as any) as any;
const flat = (node: any): any[] => {
    if (node === null || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(flat);
    return [node, ...flat(node.children)];
};
const text = (node: any): string => {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    return text(node.children);
};
function spark() {
    const node = renderButton();
    const glyph = flat(node).find(n => typeof n?.props?.["data-subline-spark"] === "string");
    return {
        node,
        on: glyph?.props["data-subline-spark"] as string,
        className: glyph?.props.className as string,
        glyph: text(glyph),
        tooltip: node?.props?.tooltip as string,
        click: () => node.props.onClick()
    };
}

/* ---- windows and notices ---- */

const lastModal = () => lastModalOpened().el;
const titles = () => openedModals.map((_, i) => String(renderModal(i).el?.props?.title ?? ""));
const endedPanels = () => titles().filter(t => t.endsWith("days of AI translation have ended."));
const updatePanels = () => openedModals.map((_, i) => renderModal(i).el).filter(el => el?.props?.title === PLAN_COPY.updateTitle || el?.props?.title === PLAN_COPY.welcomeTitle);
const lastDayNotices = () => shownNotices.filter(n => n.buttonText === PLAN_COPY.subscribe);
const pausedNotices = () => shownNotices.filter(n => n.message === UPGRADE_COPY.aiPaused);
const popover = (id = "1", content = "hola que tal") => __getPopoverButton(FORCE_QUALITY_POPOVER_ID)!.render(msg(id, content) as any);
const switchChannel = (id = OTHER) => FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: id });

/** Start with this answer from the relay (and, optionally, a stored answer from before). */
async function startWith(answer: unknown, stored?: Record<string, unknown> | null) {
    if (stored === null) DataStore.clearEntitlementForTest();
    else if (stored !== undefined) DataStore.setEntitlementForTest(stored);
    native.relayStatus.mockResolvedValue(answer);
    await plugin.start!();
    await flush();
}

/** Stop and start again, as a relaunch does; storage stays (this computer). */
async function restart() {
    plugin.stop!();
    clearStore();
    __resetTaste();
    __resetEntitlement();
    __resetNotices();
    await plugin.start!();
    await flush();
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 25, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
    native.relayEvent.mockResolvedValue(true);
    __resetEventsForTests();
    native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => ({
        ok: true,
        results: JSON.parse(payload).messages.map((m: { id: string }) => ({ id: m.id, lang: "es", text: "hello " + m.id, skip: false }))
    }));
    clearStore();
    __resetTaste();
    __resetEntitlement();
    __resetSettings();
    __resetWebpackCommon();
    __resetNotices();
    __resetMessagePopover();
    DataStore.__reset();
    // Most tests are not about the update panel: it was shown on this computer already.
    await DataStore.set(UPDATE_PANEL_KEY, true);
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    settings.store.engine = "relay";
    // The installer's id is the signed-in account's (its confirmed link bound it, account.ts rule 2).
    settings.store.installId = INSTALL_ID;
    settings.store.installBinding = { account: accountKeyFor("me"), id: INSTALL_ID };
    __stubSetSelectedChannel(CHANNEL);
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
});

// ---------------------------------------------------------------------------
describe("the ✦ button in the message box, in every state (decision 11)", () => {
    const cases: [string, unknown, "on" | "off", string][] = [
        ["not started", s029({ state: "not_started", kind: "new", periodDays: 3 }), "on", "AI translation on · 3 days from your first translation"],
        ["a promo not started", s029({ state: "not_started", kind: "promo", periodDays: 30 }), "on", "AI translation on · 30 days from your first translation"],
        // Built inside the test, on its clock (built here, a real clock past 13:00 UTC made it 3 days).
        ["a running period", () => s029(running(2 * DAY - HOUR)), "on", "AI translation on · 2 days left"],
        ["subscribed", s029({ state: "subscribed" }, { aiUntil: Date.now() + 20 * DAY, code: "slp_ai" }), "on", "AI translation on"],
        ["a buyer", s029({ state: "buyer" }, { automatic: true, code: "slp_buy" }), "on", "AI translation on"],
        ["ended", () => s029(ended()), "off", "Translation is off · Subscribe to turn it on"],
        ["a Discord account younger than 30 days", s029({ state: "off", boosts: BOOSTS }), "off", "Translation is off · Subscribe to turn it on"],
        ["payment processing", s029({ state: "pending", kind: "new", periodDays: 3, paymentPending: true, boosts: BOOSTS }), "off", "Payment on its way"],
        ["not linked", s029({ state: "off", linkNeeded: true }, { linked: false }), "off", "Link your Discord account to use Subline"]
    ];
    for (const [name, answer, on, hover] of cases) {
        it(`${name}: ${on === "on" ? "in colour" : "grey"}, "${hover}"`, async () => {
            await startWith(typeof answer === "function" ? answer() : answer, null);
            const s = spark();
            expect(s.on).toBe(on);
            expect(s.tooltip).toBe(hover);
            // Same size always, no text and no number on it: only the ✦.
            expect(s.glyph).toBe("✦");
            expect(s.className).toBe(`subline-spark subline-spark-${on}`);
        });
    }

    it("is VIBRANT when on: a moving gradient and a pulsing glow; a still glow for reduced motion; grey when off", () => {
        // On: colour (a gradient through several hues) and a glow that moves.
        expect(SPARK_CSS).toMatch(/\.subline-spark-on\s*\{[^}]*linear-gradient\(90deg, #ffb020, #ff4fa3, #a855f7, #38bdf8/);
        expect(SPARK_CSS).toMatch(/\.subline-spark-on\s*\{[^}]*animation: subline-spark-flow [^;]*infinite, subline-spark-shine [^;]*infinite/);
        // A soft glow that pulses in place: it never grows (owner, 2026-10-25: too bright, too large).
        expect(SPARK_CSS).toMatch(/@keyframes subline-spark-shine[\s\S]*drop-shadow/);
        expect(SPARK_CSS).not.toMatch(/transform/);
        // prefers-reduced-motion: no animation, but the glow stays (a static drop-shadow).
        const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*)\}\s*$/.exec(SPARK_CSS.trim())?.[1] ?? "";
        expect(reduced).toContain("animation: none");
        expect(reduced).toMatch(/filter: [^;]*drop-shadow\(/);
        // Off: grey, no animation, the same box.
        expect(SPARK_CSS).toMatch(/\.subline-spark-off\s*\{[^}]*grayscale\(1\)/);
        expect(SPARK_CSS).not.toMatch(/\.subline-spark-off\s*\{[^}]*animation/);
        expect(SPARK_CSS).toMatch(/\.subline-spark\s*\{[^}]*width: 24px; height: 24px; font-size: 16px/);
    });

    it("draws its own style with it, so the shine needs nothing else on the page", async () => {
        await startWith(s029({ state: "subscribed" }), null);
        const style = flat(spark().node).find(n => n?.type === "style");
        expect(text(style)).toBe(SPARK_CSS);
    });

    it("a click opens the one plan panel, with Enter a code at every level (decision 15)", async () => {
        const plans: [unknown, string[]][] = [
            [s029({ state: "not_started", kind: "new", periodDays: 3 }), ["Enter a code", "$1.99 a month", "$9.99 a year · Save 58%", "$19.99 once, for good"]],
            [s029(running(DAY * 2)), ["Enter a code", "$1.99 a month", "$9.99 a year · Save 58%", "$19.99 once, for good"]],
            [s029(ended()), ["Enter a code", "$1.99 a month", "$9.99 a year · Save 58%", "$19.99 once, for good"]],
            [s029({ state: "subscribed" }), ["OK"]],
            [s029({ state: "buyer" }, { automatic: true }), ["OK"]],
            [s029({ state: "pending", paymentPending: true, boosts: BOOSTS }), ["Enter a code", "OK"]]
        ];
        for (const [answer, actions] of plans) {
            plugin.stop!();
            __resetEntitlement();
            await startWith(answer, null);
            const s = spark();
            s.click();
            await flush();
            const panel = lastModal();
            expect(panel.props.title).toBe(PLAN_COPY.panelTitle);
            // A paid plan: one plain sentence, not the hover text again (owner, 2026-10-25).
            expect(panel.props.subtitle).toBe(actions.length === 1 ? PLAN_COPY.onPanel : s.tooltip);
            expect(panel.props.actions.map((a: any) => a.text)).toEqual(actions);
        }
    });

    it("not linked: a click links first, never a sale", async () => {
        await startWith(s029({ state: "off", linkNeeded: true }, { linked: false }), null);
        spark().click();
        await flush();
        expect(lastModal().type).toBe(OAuth2AuthorizeModal);
        expect(titles()).not.toContain(PLAN_COPY.panelTitle);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("only in the main and side message boxes", async () => {
        await startWith(s029({ state: "subscribed" }), null);
        expect(renderButton({ isMainChat: false, isAnyChat: false })).toBeNull();
        expect(renderButton({ isMainChat: false, isAnyChat: true })).not.toBeNull();
    });

    it("the relay unreachable: the last known state stays (decision 16), never ended", async () => {
        await startWith({ ok: false, error: "relay: fetch failed" }, {
            automatic: false, ai: true, aiUntil: Date.now() + 2 * DAY - HOUR, tokenExpiresAt: Date.now() + 5 * DAY, checkedAt: Date.now() - DAY,
            access: { ...running(2 * DAY - HOUR), boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false }
        });
        expect(spark()).toMatchObject({ on: "on", tooltip: "AI translation on · 2 days left" });
        await vi.advanceTimersByTimeAsync(10 * MIN);
        await flush();
        expect(spark()).toMatchObject({ on: "on", tooltip: "AI translation on · 2 days left" });
        expect(endedPanels()).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
describe("the ended panel, once per period (decision 12)", () => {
    it("period ends while Discord is open: grey at once, and the panel at once (0.2.15), once", async () => {
        await startWith(s029(running(30 * MIN)), null);
        expect(spark().on).toBe("on");
        native.relayStatus.mockResolvedValue(s029(ended(0)));
        await vi.advanceTimersByTimeAsync(31 * MIN);
        await flush();
        expect(spark()).toMatchObject({ on: "off", tooltip: PLAN_COPY.off });
        // 0.2.15: live, with no channel switch needed.
        expect(endedPanels()).toEqual(["Your 3 days of AI translation have ended."]);
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(1);
        const panel = lastModal();
        expect(panel.props.subtitle).toBe("Subscribe to keep reading every message in your language.");
        expect(panel.props.actions.map((a: any) => a.text)).toEqual(["Not now", "$1.99 a month", "$9.99 a year · Save 58%", "$19.99 once, for good"]);
        panel.props.actions[0].onClick();   // Not now
        await vi.advanceTimersByTimeAsync(5 * MIN);
        await flush();
        expect(endedPanels()).toHaveLength(1);
        switchChannel(CHANNEL);
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(1);
        // Never again on this computer, also after a restart.
        await restart();
        switchChannel(CHANNEL);
        await flush();
        expect(endedPanels()).toHaveLength(1);
    });

    it("the button turns grey at the end itself, not up to a minute later", async () => {
        await startWith(s029(running(10_000)), null);
        expect(spark().on).toBe("on");
        await vi.advanceTimersByTimeAsync(10_001);
        expect(spark().on).toBe("off");
    });

    // The button as React keeps it on screen: drawn once, its effects run
    // once (mounted), and each redraw it asks for is noted with the time.
    async function mountedSpark(periodEndsIn: number) {
        const redraws: number[] = [];
        const cleanups: (() => void)[] = [];
        const reducer = vi.spyOn(React as any, "useReducer").mockImplementation(() => [0, () => redraws.push(Date.now())]);
        const effect = vi.spyOn(React as any, "useEffect").mockImplementation((fn: any) => {
            const out = fn();
            if (typeof out === "function") cleanups.push(out);
        });
        try {
            await startWith(s029(running(periodEndsIn)), null);
            renderButton();
        } finally {
            reducer.mockRestore();
            effect.mockRestore();
        }
        return { redraws, unmount: () => { for (const c of cleanups) c(); } };
    }

    for (const [name, endsIn] of [["2 days", 2 * DAY + 30_000], ["a promo's 30 days", 30 * DAY - 6 * HOUR + 30_000], ["just under a day", DAY - 20]] as const) {
        it(`drawn ${name} before the end and kept open: it redraws at the end itself, not at the next minute`, async () => {
            const endsAt = Date.now() + endsIn;
            const btn = await mountedSpark(endsIn);
            try {
                // The button's timers (the minute redraw, the end steps) are plain timers: the days before the
                // end step synchronously (43,200 minute timers for a promo took 2-16 s async), the last second async.
                vi.advanceTimersByTime(endsIn - 1_000);
                const before = btn.redraws.length;
                await vi.advanceTimersByTimeAsync(1_000 + 200);
                const atEnd = btn.redraws.slice(before).filter(t => t >= endsAt && t <= endsAt + 200);
                expect(atEnd.length).toBeGreaterThan(0);
                expect(spark().on).toBe("off");
            } finally {
                btn.unmount();
            }
        // About 0.4 s alone (2026-12-19); 30 s is headroom for a loaded machine, a hang still fails.
        }, 30_000);
    }

    it("the end timers go with the button", async () => {
        const btn = await mountedSpark(2 * DAY + 30_000);
        btn.unmount();
        const n = btn.redraws.length;
        await vi.advanceTimersByTimeAsync(3 * DAY);
        expect(btn.redraws.length).toBe(n);
    });

    it("Discord closed when it ends: the panel once at the next start, even with the relay down", async () => {
        const endsAt = Date.now() - 2 * HOUR;
        await startWith({ ok: false, error: "relay: fetch failed" }, {
            automatic: false, ai: true, aiUntil: endsAt, tokenExpiresAt: Date.now() + 5 * DAY, checkedAt: endsAt - DAY,
            access: { state: "on", kind: "new", periodDays: 3, startedAt: endsAt - 3 * DAY, endsAt, boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false }
        });
        expect(spark().on).toBe("off");
        expect(endedPanels()).toEqual(["Your 3 days of AI translation have ended."]);
        await restart();
        expect(endedPanels()).toHaveLength(1);
    });

    it("the relay says ended at start: the panel once at that start", async () => {
        await startWith(s029(ended()), null);
        expect(endedPanels()).toHaveLength(1);
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(1);
    });

    it("never while typing: it waits until the typing stops", async () => {
        const listeners: ((e: unknown) => void)[] = [];
        (globalThis as any).document = {
            activeElement: { tagName: "DIV", isContentEditable: true },
            addEventListener: (_t: string, fn: (e: unknown) => void) => listeners.push(fn),
            removeEventListener: (_t: string, fn: (e: unknown) => void) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }
        };
        try {
            await startWith(s029(running(30 * MIN)), null);
            await vi.advanceTimersByTimeAsync(30 * MIN - 500);
            // From now the relay says ended (the same period, ending in 500 ms).
            native.relayStatus.mockResolvedValue(s029(ended(-500)));
            // Typing as the period ends: the end and the minute tick pass with no panel.
            for (const fn of listeners) fn({ key: "h" });
            await vi.advanceTimersByTimeAsync(1_000);
            await flush();
            expect(spark().on).toBe("off");
            expect(endedPanels()).toEqual([]);
            for (const fn of listeners) fn({ key: "h" });
            switchChannel();
            await flush();
            expect(endedPanels()).toEqual([]);
            await vi.advanceTimersByTimeAsync(4_000);
            switchChannel(CHANNEL);
            await flush();
            expect(endedPanels()).toHaveLength(1);
        } finally {
            plugin.stop!();
            expect(listeners).toHaveLength(0);
            delete (globalThis as any).document;
        }
    });

    it("subscribing from it: the ✦ turns colour when the payment lands, no restart", async () => {
        await startWith(s029(ended()), null);
        expect(spark().on).toBe("off");
        lastModal().props.actions[1].onClick();   // $1.99 a month
        confirmAccount();
        await flush();
        expect(native.relayCheckout.mock.calls[0]![1]).toBe("monthly");
        expect(native.openExternal).toHaveBeenCalledWith(CHECKOUT);
        // The page is open, nothing paid yet: the prices stay usable (0.2.15).
        expect(spark()).toMatchObject({ on: "off", tooltip: PLAN_COPY.off });
        native.relayStatus.mockResolvedValue(s029({ state: "subscribed" }, { code: "slp_ai_new", aiUntil: Date.now() + 30 * DAY }));
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        await flush();
        expect(spark()).toMatchObject({ on: "on", tooltip: "AI translation on" });
        expect(settings.store.sublineCode).toBe("slp_ai_new");
        expect(entitlementLevel()).toBe("ai");
    });

    it("same account on 2 computers: one period, and the panel once on each computer", async () => {
        const answer = s029(ended());
        await startWith(answer, null);
        expect(endedPanels()).toHaveLength(1);
        // The second computer: the same account and period, its own storage.
        plugin.stop!();
        DataStore.__reset();
        await DataStore.set(UPDATE_PANEL_KEY, true);
        __resetEntitlement();
        __resetWebpackCommon();
        __stubSetSelectedChannel(CHANNEL);
        native.relayStatus.mockResolvedValue(answer);
        await plugin.start!();
        await flush();
        expect(endedPanels()).toEqual(["Your 3 days of AI translation have ended."]);
        await restart();
        expect(endedPanels()).toHaveLength(1);
    });

    it("a promo's 30 days have their own panel, once", async () => {
        await startWith(s029(ended(DAY, "promo")), null);
        expect(endedPanels()).toEqual(["Your 30 days of AI translation have ended."]);
    });

    it("a Discord account younger than 30 days: no 3 days, so nothing ended to say; ⚡ gives 5 a day", async () => {
        await startWith(s029({ state: "off", boosts: BOOSTS }), null);
        switchChannel();
        await flush();
        expect(endedPanels()).toEqual([]);
        expect(updatePanels()).toEqual([]);
        expect(spark().on).toBe("off");
        expect(popover()!.label).toBe("Translate with AI (5 left today)");
    });

    it("the ✦ button hidden by the reader (never drawn): the ended panel still comes", async () => {
        await startWith(s029(running(30 * MIN)), null);
        native.relayStatus.mockResolvedValue(s029(ended(0)));
        await vi.advanceTimersByTimeAsync(31 * MIN);
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(1);
    });

    it("reinstall after the end: stays ended (the same account)", async () => {
        await startWith(s029(ended(5 * DAY)), null);
        plugin.stop!();
        // Subline removed and installed again: a new install id, the same Discord account.
        settings.store.installId = "fedcba9876543210fedcba9876543210";
        settings.store.installBinding = { account: accountKeyFor("me"), id: "fedcba9876543210fedcba9876543210" };
        __resetEntitlement();
        await plugin.start!();
        await flush();
        expect(spark()).toMatchObject({ on: "off", tooltip: PLAN_COPY.off });
        expect(entitlementLevel()).toBe("automatic");
    });
});

// ---------------------------------------------------------------------------
describe("the last-day notice, once per period (decision 12)", () => {
    it("on the last day: \"Your AI translation ends today/tomorrow.\" with Subscribe and Later, once", async () => {
        await startWith(s029(running(20 * HOUR)), null);
        expect(lastDayNotices()).toHaveLength(1);
        // The reader's own calendar day decides the word (audit 2026-12-18).
        const when = new Date(Date.now() + 20 * HOUR).toDateString() === new Date().toDateString() ? "today" : "tomorrow";
        expect(text(lastDayNotices()[0]!.message)).toBe(`Your AI translation ends ${when}. Keep it for $1.99 a month, $9.99 a year, or $19.99 once. Later`);
        // Later takes it down.
        const later = flat(lastDayNotices()[0]!.message).find(n => typeof n?.props?.onClick === "function" && text(n) === "Later");
        later.props.onClick();
        expect(lastDayNotices()).toHaveLength(0);
        // Later answers, ticks and switches do not raise it again, nor does a restart.
        await vi.advanceTimersByTimeAsync(ENTITLEMENT_REFRESH_MS / 4);
        switchChannel();
        await flush();
        expect(lastDayNotices()).toHaveLength(0);
        await restart();
        expect(lastDayNotices()).toHaveLength(0);
    });

    it("comes when the last day begins while Discord runs, and Subscribe opens the plan panel", async () => {
        await startWith(s029(running(DAY + 30 * MIN)), null);
        expect(lastDayNotices()).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(32 * MIN);
        await flush();
        expect(lastDayNotices()).toHaveLength(1);
        lastDayNotices()[0]!.onOkClick();
        await flush();
        expect(lastDayNotices()).toHaveLength(0);
        expect(lastModal().props.title).toBe(PLAN_COPY.panelTitle);
        expect(lastModal().props.subtitle).toBe("AI translation on · 1 day left");
    });

    it("never for a subscription, and never repeated reminders", async () => {
        await startWith(s029({ state: "subscribed" }, { aiUntil: Date.now() + 2 * HOUR }), null);
        expect(lastDayNotices()).toHaveLength(0);
        expect(shownNotices).toHaveLength(0);
    });

    it("never sales text under a message: a ✦ line carries nothing to buy", async () => {
        await startWith(s029(running(20 * HOUR)), null);
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal amigo") });
        await vi.advanceTimersByTimeAsync(5_000);
        await flush();
        const el: any = plugin.renderMessageAccessory!({ message: msg("1", "hola que tal amigo") } as any);
        const line = el.type(el.props);
        expect(text(line)).toBe("✦ es · hello 1");
        expect(text(line)).not.toMatch(/Subscribe|Add AI|\$/);
    });
});

// ---------------------------------------------------------------------------
describe("after a period: 5 ⚡ a day (decision 6)", () => {
    it("⚡ says what is left, and asks a forced ✦ for one message", async () => {
        await startWith(s029(ended()), null);
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => ({
            ok: true, quotaUsed: 1, quotaCap: 5,
            results: JSON.parse(payload).messages.map((m: { id: string }) => ({ id: m.id, lang: "es", text: "hello there", skip: false }))
        } as any));
        const btn = popover()!;
        expect(btn.label).toBe("Translate with AI (5 left today)");
        btn.onClick!();
        await flush();
        const relay = native.translateBatch.mock.calls.filter(c => c[0] === "relay");
        expect(relay).toHaveLength(1);
        expect(JSON.parse(relay[0]![2]).mode).toBe("preview");
        expect(popover("2")!.label).toBe("Translate with AI (4 left today)");
        // The ⚡ line looks like any ✦ line: no "· Add AI".
        const el: any = plugin.renderMessageAccessory!({ message: msg("1", "hola que tal") } as any);
        expect(text(el.type(el.props))).toBe("✦ es · hello there");
    });

    it("5 used: \"No AI translations left today · Subscribe\", and a press opens the plan panel", async () => {
        await startWith(s029({ ...ended(), boosts: { used: 5, cap: 5, left: 0 } }), null);
        const btn = popover()!;
        expect(btn.label).toBe("No AI translations left today · Subscribe");
        btn.onClick!();
        await flush();
        expect(lastModal().props.title).toBe(PLAN_COPY.panelTitle);
        expect(native.translateBatch.mock.calls.filter(c => c[0] === "relay")).toHaveLength(0);
    });

    it("with ✦ on, ⚡ says the days left of a running period (where there is no message box)", async () => {
        await startWith(s029(running(2 * DAY - HOUR)), null);
        expect(popover()!.label).toBe("Translate with AI · 2 days left");
    });

    it("Subline → Settings says the state too", async () => {
        await startWith(s029(running(2 * DAY - HOUR)), null);
        expect(text((PlanCard as any)())).toContain("AI translation on · 2 days left");
    });
});

// ---------------------------------------------------------------------------
describe("the hidden daily ceiling (decision 5)", () => {
    it("one plain notice, paused until tomorrow, never a number; a refused message does not add a second", async () => {
        await startWith(s029({ ...running(2 * DAY), paused: true }), null);
        expect(pausedNotices()).toHaveLength(1);
        expect(pausedNotices()[0]!.message).toBe("Translation is paused until tomorrow.");
        expect(String(pausedNotices()[0]!.message)).not.toMatch(/\d/);
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 429 ai_paused", errorCode: "ai_paused", retryAfterMs: 12 * HOUR });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal amigo") });
        await vi.advanceTimersByTimeAsync(5_000);
        await flush();
        expect(pausedNotices()).toHaveLength(1);
        // The ✦ button carries no number, paused or not.
        expect(spark().tooltip).toBe("AI translation on · 2 days left");
    });

    it("never silent: a refused translation alone raises the notice", async () => {
        await startWith(s029(running(2 * DAY)), null);
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 429 ai_paused", errorCode: "ai_paused", retryAfterMs: 12 * HOUR });
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal amigo") });
        await vi.advanceTimersByTimeAsync(5_000);
        await flush();
        expect(pausedNotices()).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
describe("the update panel, once, on the first start of 0.2.9 (decision 13)", () => {
    beforeEach(async () => {
        await DataStore.set(UPDATE_PANEL_KEY, undefined);
    });

    const WELCOME = "Your 7 days of AI translation start with the next message it translates.";
    const byPlan: [string, unknown, string, string][] = [
        ["a buyer", s029({ state: "buyer" }, { automatic: true, code: "slp_buy" }), "Subline", "Your plan now includes AI ✦ on everything, at no extra cost."],
        ["a server code from 0.2.8 (AI for good)", s029({ state: "buyer", via: "promo" }, { automatic: true, code: "slp_promo" }), "Subline", "Every translation is AI ✦ now."],
        ["a server code from 0.2.9", s029({ state: "not_started", kind: "promo", periodDays: 30 }, { automatic: true }), "Subline", PLAN_COPY.update.promo],
        ["no plan, or a new install", s029({ state: "not_started", kind: "new", periodDays: 7 }), "Welcome to Subline", WELCOME],
        // Updated from 0.2.8 with an early-user Automatic: the 7 days from the first translation.
        ["an early user's Automatic", s029({ state: "not_started", kind: "new", periodDays: 7 }, { automatic: true, code: "slp_early" }), "Welcome to Subline", WELCOME]
    ];
    for (const [name, answer, title, words] of byPlan) {
        it(`${name}: its title and text, once (What's new only for an update)`, async () => {
            await startWith(answer, { automatic: true, ai: false, tokenExpiresAt: Date.now() + 5 * DAY, checkedAt: Date.now() - DAY });
            expect(updatePanels()).toHaveLength(1);
            const panel = updatePanels()[0]!;
            expect(panel.props.title).toBe(title);
            expect(panel.props.subtitle).toBe(words);
            const welcome = title === "Welcome to Subline";
            expect(panel.props.actions.map((a: any) => a.text)).toEqual(welcome ? ["OK"] : ["What's new", "OK"]);
            if (!welcome) panel.props.actions[0].onClick();
            if (!welcome) expect(native.openExternal).toHaveBeenCalledWith(WHATS_NEW_URL);
            expect(WHATS_NEW_URL).toBe("https://github.com/subline-page/subline/releases");
            await restart();
            expect(updatePanels()).toHaveLength(1);
            expect(await DataStore.get(UPDATE_PANEL_KEY)).toBe(true);
        });
    }

    it("a subscriber: no window at all (nothing changed for them)", async () => {
        await startWith(s029({ state: "subscribed" }, { code: "slp_ai" }), { automatic: true, ai: true, tokenExpiresAt: Date.now() + 5 * DAY, checkedAt: Date.now() - DAY });
        expect(updatePanels()).toHaveLength(0);
    });

    it("waits while no text is true (relay down, not linked), then shows once the answer says which", async () => {
        await startWith({ ok: false, error: "relay: fetch failed" }, null);
        expect(updatePanels()).toHaveLength(0);
        native.relayStatus.mockResolvedValue(s029({ state: "off", linkNeeded: true }, { linked: false }));
        await vi.advanceTimersByTimeAsync(6_000);
        await flush();
        expect(updatePanels()).toHaveLength(0);
        // The next answer (here the daily ask) says which: the panel then.
        native.relayStatus.mockResolvedValue(s029({ state: "not_started", kind: "new", periodDays: 7 }));
        await vi.advanceTimersByTimeAsync(ENTITLEMENT_REFRESH_MS + 2 * MIN);
        await flush();
        expect(updatePanels()).toHaveLength(1);
        expect(updatePanels()[0]!.props.subtitle).toBe(WELCOME);
    });

    it("a period already running (started on another computer): no panel that says it starts later", async () => {
        await startWith(s029(running(DAY - HOUR)), null);
        expect(updatePanels()).toEqual([]);
        plugin.stop!();
        __resetEntitlement();
        await startWith(s029(running(DAY - HOUR, "promo")), null);
        expect(updatePanels()).toEqual([]);
        expect(spark().tooltip).toBe("AI translation on · 1 day left");
    });

    it("once per computer, whichever Discord account is signed in", async () => {
        await startWith(s029({ state: "buyer" }, { automatic: true, code: "slp_buy" }), null);
        expect(updatePanels()).toHaveLength(1);
        __stubSetCurrentUser({ id: "222222222222222222", username: "bo" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: "222222222222222222" } });
        await flush();
        switchChannel();
        await flush();
        expect(updatePanels()).toHaveLength(1);
    });

    it("never on top of the ended panel at the same start", async () => {
        // Not a real first start (a period ends only on 0.2.9), but the two windows never stack.
        await startWith(s029(ended()), null);
        expect(openedModals.length).toBeLessThanOrEqual(1);
    });
});

// ---------------------------------------------------------------------------
describe("two Discord accounts on one computer: separate periods and states", () => {
    const ANA = { id: "111111111111111111", username: "ana" };
    const BO = { id: "222222222222222222", username: "bo" };

    it("each account its own ✦, its own period and its own ended panel", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: INSTALL_ID };
        __stubSetCurrentUser({ ...ANA });
        const anaAnswer = s029(ended(DAY));
        const boRun = running(2 * DAY - HOUR);
        const boAnswer = s029(boRun);
        // The relay names the same period each time it answers.
        const boEnded = s029({ ...boRun, state: "ended", boosts: BOOSTS });
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === BEARER ? anaAnswer : boAnswer);
        DataStore.clearEntitlementForTest();
        await plugin.start!();
        await flush();
        expect(spark().on).toBe("off");
        expect(endedPanels()).toHaveLength(1);

        __stubSetCurrentUser({ ...BO });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: BO.id } });
        await flush();
        expect(native.relayStatus.mock.calls.at(-1)![1]).not.toBe(BEARER);
        expect(spark()).toMatchObject({ on: "on", tooltip: "AI translation on · 2 days left" });
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(1);

        // Bo's period ends: bo's own panel, not stopped by ana's memory.
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === BEARER ? anaAnswer : boEnded);
        await vi.advanceTimersByTimeAsync(2 * DAY);
        await flush();
        switchChannel(CHANNEL);
        await flush();
        expect(endedPanels()).toHaveLength(2);

        // Back to ana: nothing again for her period.
        __stubSetCurrentUser({ ...ANA });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: ANA.id } });
        await flush();
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(2);
        // Two memories, one per account.
        const keys = [...(await Promise.all([DataStore.get(PLAN_NOTES_KEY), DataStore.get(`${PLAN_NOTES_KEY}:${accountKeyFor(BO.id)}`)]))];
        expect(keys.every(k => k !== undefined)).toBe(true);
    });
});

// ---------------------------------------------------------------------------
describe("a link whose plan could not be read (relay accessUnknown)", () => {
    it("keeps the last state, links, and asks the relay again; no panel is pushed before it answers", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(s029({ state: "off", linkNeeded: true }, { linked: false }));
        await plugin.start!();
        await flush();
        expect(linkState()).toBe("unlinked");
        shownNotices.find(n => n.message === "Link your Discord account to use Subline")!.onOkClick();
        await flush();
        const authorize = lastModal();
        expect(authorize.type).toBe(OAuth2AuthorizeModal);
        const before = openedModals.length;
        native.relayLink.mockResolvedValue({ ok: true, plan: "", used: 0, cap: 0, linked: true, automatic: false, ai: false, accessUnknown: true });
        native.relayStatus.mockResolvedValue(s029({ state: "not_started", kind: "new", periodDays: 3 }));
        const asked = native.relayStatus.mock.calls.length;
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayStatus.mock.calls.length).toBeGreaterThan(asked);
        expect(linkState()).toBe("linked");
        expect(spark()).toMatchObject({ on: "on", tooltip: "AI translation on · 3 days from your first translation" });
        expect(titles().slice(before)).not.toContain(PLAN_COPY.panelTitle);
        expect(shownToasts.filter(t => t.variant === "critical")).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
describe("the period id does not move with clock skew (each message once)", () => {
    // Every relay answer reveals a slightly different skew (network and IPC
    // time), so the same period must keep the same id from answer to answer.
    const skewed = (answer: ReturnType<typeof s029>, skewMs: number) => ({ ...answer, serverNow: Date.now() + skewMs });

    it("the ended panel: once, though each start sees a different skew", async () => {
        const a = ended();
        await startWith(skewed(s029(a), 120), null);
        expect(endedPanels()).toHaveLength(1);
        native.relayStatus.mockResolvedValue(skewed(s029(a), 347));
        await restart();
        switchChannel();
        await flush();
        expect(endedPanels()).toHaveLength(1);
        native.relayStatus.mockResolvedValue(skewed(s029(a), -2_500));
        await restart();
        switchChannel(CHANNEL);
        await flush();
        expect(endedPanels()).toHaveLength(1);
    });

    it("the last-day notice: once, though each answer sees a different skew", async () => {
        const a = running(20 * HOUR);
        await startWith(skewed(s029(a), 120), null);
        expect(lastDayNotices()).toHaveLength(1);
        const later = flat(lastDayNotices()[0]!.message).find(n => typeof n?.props?.onClick === "function" && text(n) === "Later");
        later.props.onClick();
        native.relayStatus.mockResolvedValue(skewed(s029(a), 347));
        await restart();
        expect(lastDayNotices()).toHaveLength(0);
        native.relayStatus.mockResolvedValue(skewed(s029(a), 9_000));
        await vi.advanceTimersByTimeAsync(ENTITLEMENT_REFRESH_MS + 2 * MIN);
        await flush();
        expect(lastDayNotices()).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
describe("⚡ after a period, over a message ✦ skipped (decision 3)", () => {
    it("a relay skip from the 3 days still offers ⚡, and a press asks a forced preview", async () => {
        await startWith(s029(running(30 * MIN)), null);
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => ({
            ok: true, results: JSON.parse(payload).messages.map((m: { id: string }) => ({ id: m.id, lang: "es", text: "", skip: true }))
        }));
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "ya vengo") });
        await vi.advanceTimersByTimeAsync(5_000);
        await flush();
        expect(native.translateBatch.mock.calls.filter(c => c[0] === "relay")).toHaveLength(1);
        // The period ends; 5 ⚡ a day.
        native.relayStatus.mockResolvedValue(s029(ended(0)));
        await vi.advanceTimersByTimeAsync(31 * MIN);
        await flush();
        expect(spark().on).toBe("off");
        native.translateBatch.mockReset();
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => ({
            ok: true, quotaUsed: 1, quotaCap: 5,
            results: JSON.parse(payload).messages.map((m: { id: string }) => ({ id: m.id, lang: "es", text: "be right there", skip: false }))
        } as any));
        const btn = popover("1", "ya vengo");
        expect(btn?.label).toBe("Translate with AI (5 left today)");
        btn!.onClick!();
        await flush();
        const relay = native.translateBatch.mock.calls.filter(c => c[0] === "relay");
        expect(relay).toHaveLength(1);
        const sent = JSON.parse(relay[0]![2]);
        expect(sent).toMatchObject({ mode: "preview", force: true });
        const el: any = plugin.renderMessageAccessory!({ message: msg("1", "ya vengo") } as any);
        expect(text(el.type(el.props))).toBe("✦ es · be right there");
    });

    it("a real ✦ line from the 3 days: no ⚡ to spend on it", async () => {
        await startWith(s029(running(30 * MIN)), null);
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal amigo") });
        await vi.advanceTimersByTimeAsync(5_000);
        await flush();
        native.relayStatus.mockResolvedValue(s029(ended(0)));
        await vi.advanceTimersByTimeAsync(31 * MIN);
        await flush();
        expect(popover("1", "hola que tal amigo")).toBeNull();
    });
});

// ---------------------------------------------------------------------------
describe("no ⏳ line says translating when nothing will be asked", () => {
    const line = (id: string, content: string) => {
        const el: any = plugin.renderMessageAccessory!({ message: msg(id, content) } as any);
        return el === null ? "" : text(el.type(el.props));
    };
    const live = (id: string, content: string) => {
        const m = msg(id, content);
        stubMessages.set(CHANNEL, [...(stubMessages.get(CHANNEL) ?? []), m]);
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: m });
    };

    it("the period ends while a message waits on ⏳: the ⏳ goes with the ✦", async () => {
        await startWith(s029(running(30 * MIN)), null);
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 503" });
        live("1", "hola que tal amigo");
        await vi.advanceTimersByTimeAsync(5_000);
        await flush();
        expect(line("1", "hola que tal amigo")).toBe(UPGRADE_COPY.waitingLine);
        native.relayStatus.mockResolvedValue(s029(ended(0)));
        await vi.advanceTimersByTimeAsync(31 * MIN);
        await flush();
        expect(spark().on).toBe("off");
        expect(line("1", "hola que tal amigo")).not.toContain("translating");
        // Nothing more is asked for it by itself.
        const asked = native.translateBatch.mock.calls.length;
        await vi.advanceTimersByTimeAsync(10 * MIN);
        expect(native.translateBatch.mock.calls.length).toBe(asked);
    });

    it("a 429 marks ⏳, then the ceiling (ai_paused): the paused notice, and no ⏳ says translating", async () => {
        await startWith(s029(running(2 * DAY)), null);
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 429", retryAfterMs: 20_000 });
        live("1", "hola que tal amigo");
        await vi.advanceTimersByTimeAsync(4_000);
        await flush();
        live("2", "nos vemos mañana");
        await vi.advanceTimersByTimeAsync(4_000);
        await flush();
        expect(line("1", "hola que tal amigo")).toBe(UPGRADE_COPY.waitingLine);
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 429 ai_paused", errorCode: "ai_paused", retryAfterMs: 12 * HOUR });
        await vi.advanceTimersByTimeAsync(2 * MIN);
        await flush();
        expect(pausedNotices()).toHaveLength(1);
        expect(line("1", "hola que tal amigo")).not.toContain("translating");
        expect(line("2", "nos vemos mañana")).not.toContain("translating");
        // After the pause, they are asked again by themselves.
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => ({
            ok: true, results: JSON.parse(payload).messages.map((m: { id: string }) => ({ id: m.id, lang: "es", text: "hello " + m.id, skip: false }))
        }));
        await vi.advanceTimersByTimeAsync(12 * HOUR + 3 * MIN);
        await flush();
        expect(line("1", "hola que tal amigo")).toBe("✦ es · hello 1");
    });
});

// ---------------------------------------------------------------------------
describe("the way from the 7 days to paid, counted (0.2.15 funnel steps)", () => {
    const sent = () => native.relayEvent.mock.calls.map(c => c[2] as string);
    const press = async (label: string) => { lastModal().props.actions.find((a: any) => a.text === label).onClick(); await flush(); };

    it("ended panel: shown, prices, lifetime tapped, the confirm, the page opened, then You're on", async () => {
        await startWith(s029(ended()), null);
        expect(sent()).toEqual(expect.arrayContaining(["ended_shown", "price_seen_ended"]));
        await press(UPGRADE_COPY.lifetimeButton);
        confirmAccount();
        await flush();
        expect(native.relayCheckout.mock.calls[0]![1]).toBe("lifetime");
        expect(native.openExternal).toHaveBeenCalledWith(CHECKOUT);
        expect(sent()).toEqual(expect.arrayContaining(["sub_ended_lifetime", "confirm_shown", "confirm_yes", "co_opened"]));
        expect(sent()).not.toContain("paid_on");
        native.relayStatus.mockResolvedValue(s029({ state: "buyer" }, { code: "slp_life", aiUntil: undefined }));
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        await flush();
        expect(spark().on).toBe("on");
        expect(sent()).toContain("paid_on");
        // Each step once, and nothing but names the relay counts.
        expect(new Set(sent()).size).toBe(sent().length);
    });

    it("ended panel closed with Not now, or with its X: close_ended, and no price tapped", async () => {
        await startWith(s029(ended()), null);
        await press(PLAN_COPY.notNow);
        expect(sent()).toContain("close_ended");
        expect(sent().filter(n => n.startsWith("sub_"))).toEqual([]);

        plugin.stop!();
        __resetEventsForTests();
        native.relayEvent.mockClear();
        DataStore.__reset();
        await DataStore.set(UPDATE_PANEL_KEY, true);
        settings.store.installBinding = { account: accountKeyFor("me"), id: INSTALL_ID };
        await startWith(s029(ended()), null);
        __userClosesModal(openedModals.length - 1);
        await flush();
        expect(sent()).toContain("close_ended");
    });

    it("the ✦ button: plan_button and the prices from it; a tap counts by panel and plan; its X is close_button", async () => {
        await startWith(s029(running(2 * DAY)), null);
        spark().click();
        await flush();
        expect(sent()).toEqual(expect.arrayContaining(["plan_button", "price_seen_button"]));
        await press(UPGRADE_COPY.annualButton);
        confirmAccount();
        await flush();
        expect(sent()).toContain("sub_button_annual");
        spark().click();
        await flush();
        __userClosesModal(openedModals.length - 1);
        await flush();
        expect(sent()).toContain("close_button");
    });

    it("the last-day notice: shown, Subscribe (then the panel from elsewhere), and Later", async () => {
        await startWith(s029(running(20 * HOUR)), null);
        expect(sent()).toContain("last_day_shown");
        lastDayNotices()[0]!.onOkClick();
        await flush();
        expect(sent()).toEqual(expect.arrayContaining(["last_day_subscribe", "price_seen_other"]));
        await press(UPGRADE_COPY.monthlyButton);
        expect(sent()).toContain("sub_other_monthly");
    });

    it("the payment page from the static link (Subline not reached, the install linked) is co_opened", async () => {
        native.relayCheckout.mockResolvedValue({ ok: false, error: "fetch failed" });
        await startWith(s029(ended()), null);
        await press(UPGRADE_COPY.monthlyButton);
        confirmAccount();
        // The install hash for the static link is real crypto: let real time pass.
        vi.useRealTimers();
        for (let i = 0; i < 50 && native.openExternal.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10));
        await flush();
        expect(native.openExternal.mock.calls[0]![0]).toContain("/buy/pdt_0No1xmbcAqHdYAvt1RNPR?");
        expect(sent()).toContain("co_opened");
    });
});
