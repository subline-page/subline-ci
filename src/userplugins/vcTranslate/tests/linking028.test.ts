import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The same hoisted native stand-in as linkIndex.test.ts, with 0.2.8's calls.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayLink = vi.fn();
    const relayLinkPoll = vi.fn();
    const relayMoveStart = vi.fn();
    const relayMoveFinish = vi.fn();
    const relayCheckout = vi.fn();
    const relayRedeem = vi.fn();
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayLink, relayLinkPoll, relayMoveStart, relayMoveFinish, relayCheckout, relayRedeem } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayLink, relayLinkPoll, relayMoveStart, relayMoveFinish, relayCheckout, relayRedeem, openExternal };
});

import plugin, { MOVE_TICKET_KEY } from "../index";
import { ACCOUNTS_KEY, accountKeyFor } from "../account";
import { __resetEntitlement, entitlementLevel, linkState, mustLink } from "../entitlement";
import { LINK_REDIRECT_URI } from "../link";
import { FALLBACK_POLL_EVERY_MS } from "../linkFallback";
import type { NativeResponse } from "../native";
import { POLL_EVERY_MS } from "../checkout";
import settings, { PlanCard } from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { ACCOUNT_COPY, ELSEWHERE_COPY, FALLBACK_COPY, LINK_COPY, MOVE_COPY, UPGRADE_COPY } from "../upgradeCopy";
import { noteSettingsShown, openUpgrade, settingsShowing } from "../upgradeBridge";
import { LAST_NOTICE_KEY } from "../usageDays";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices, popNotice, shownNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __resetClipboard } from "./stubs/utils-clipboard";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import {
    __resetWebpackCommon, __stubOAuthModalMissing, __stubOpenModalFails, __stubRest, __stubSetCurrentUser, __stubSetSelectedChannel, __userClosesModal, closedModals, FluxDispatcher,
    OAuth2AuthorizeModal, openedModals, React, restCalls, shownToasts
} from "./stubs/webpack-common";
import { confirmAccount, isAccountConfirm, lastModalOpened, renderModal } from "./helpers/modals";

/**
 * 0.2.8 LINKING, PLUGIN SIDE, end to end through the renderer: every bind
 * names the account, the prior payer's Link bar, the account check
 * (`expect`, 409 wrong_account), the Authorize fallback in the browser, Move
 * my plan, Pay on another device, and the add-on's "Download Subline". Case
 * numbers are the spec's table (2026-10-14-subline-0.2.8-design.md).
 */

const CHANNEL = "c1";
const HOUR = 60 * 60_000;
const ANA = { id: "111111111111111111", username: "ana" };
const BO = { id: "222222222222222222", username: "bo" };
const OLD = "0123456789abcdef0123456789abcdef";
const OLD_BEARER = `free_${OLD}`;
const AUTHORIZED = `${LINK_REDIRECT_URI}?code=discordcode123`;
const TICKET = "T".repeat(43);
const CHECKOUT = "https://checkout.dodopayments.com/session/cks_other_device";
const msg = (id: string, content: string) => ({ id, channel_id: CHANNEL, content, author: { id: "u1", username: "x" } });

async function flush() {
    for (let i = 0; i < 60; i++) await Promise.resolve();
}
async function settle() {
    await vi.advanceTimersByTimeAsync(21_000);
    await flush();
}
const calls = () => native.translateBatch.mock.calls;

function v3(fields: { automatic: boolean; ai?: boolean; linked: boolean; code?: string; mustLink?: boolean; }) {
    return {
        ok: true, plan: "", used: 0, cap: 0,
        automatic: fields.automatic, ai: fields.ai === true, linked: fields.linked,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s",
        ...(fields.code !== undefined ? { code: fields.code } : {}),
        ...(fields.mustLink ? { mustLink: true } : {})
    };
}

function answerGoogle() {
    native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string): Promise<NativeResponse> => {
        const p = JSON.parse(payload);
        return { ok: true, results: p.messages.map((m: { id: string; }) => ({ id: m.id, lang: "es", text: "hello there", skip: false })) };
    });
}

const lastModal = () => lastModalOpened();
const failures = () => shownToasts.filter(t => t.variant === "critical").map(t => t.text);
const toasts = () => shownToasts.map(t => t.text);
const mustLinkBars = () => shownNotices.filter(n => n.message === LINK_COPY.mustLinkNotice);
const linkBars = () => shownNotices.filter(n => n.message === LINK_COPY.notice);
const activationNotices = () => shownNotices.filter(n => n.message === UPGRADE_COPY.activateNotice);
const switchTo = async (user: { id: string; username: string; }) => {
    __stubSetCurrentUser(user);
    FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: user.id } });
    await flush();
};

/** Text of a rendered tree (the stub's createElement objects), components rendered. */
const text = (node: any): string => {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    if (typeof node.type === "function" && node.type !== OAuth2AuthorizeModal) return text(node.type({ ...(node.props ?? {}), children: node.children }));
    return text(node.children);
};
function clickables(node: any, out: { label: string; click: () => void; }[] = []) {
    if (node === null || typeof node !== "object") return out;
    if (Array.isArray(node)) { for (const c of node) clickables(c, out); return out; }
    if (typeof node.props?.onClick === "function") out.push({ label: text(node), click: () => node.props.onClick({ preventDefault() { } }) });
    if (typeof node.type === "function" && node.type !== OAuth2AuthorizeModal) clickables(node.type({ ...(node.props ?? {}), children: node.children }), out);
    else clickables(node.children, out);
    return out;
}
const cardText = () => text(PlanCard() as any);
const cardLinks = () => clickables(PlanCard() as any);

/** Find a node of `type` in a rendered tree. */
function find(node: any, test: (n: any) => boolean): any {
    if (node === null || typeof node !== "object") return null;
    if (Array.isArray(node)) { for (const c of node) { const f = find(c, test); if (f) return f; } return null; }
    if (test(node)) return node;
    if (typeof node.type === "function" && node.type !== OAuth2AuthorizeModal) return find(node.type({ ...(node.props ?? {}), children: node.children }), test);
    return find(node.children, test);
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 14, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    answerGoogle();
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
    settings.store.installId = OLD;
    __stubSetSelectedChannel(CHANNEL);
    __stubSetCurrentUser({ ...ANA });
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
});

/** A computer with a plan from before 0.2.8, not linked yet (a prior payer). */
async function startPriorPayer(user = ANA) {
    __stubSetCurrentUser({ ...user });
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: false, mustLink: true }));
    await plugin.start!();
    await flush();
}

/**
 * A computer whose Discord account linked here: its confirmed link bound the
 * installer's id to it (account.ts rule 2). Unless a test bound it to
 * another account first.
 */
function boundHere(user: { id: string; }) {
    if (settings.store.installBinding === "") settings.store.installBinding = { account: accountKeyFor(user.id), id: OLD };
}

/** Linked, with nothing on the account. */
async function startLinkedNothing(user = ANA) {
    boundHere(user);
    __stubSetCurrentUser({ ...user });
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
    await plugin.start!();
    await flush();
}

/** Linked, with Automatic (the account that has the plan). */
async function startLinkedAutomatic(user = ANA) {
    boundHere(user);
    __stubSetCurrentUser({ ...user });
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
    await plugin.start!();
    await flush();
}

/** A new install, not linked, nothing from before. */
async function startUnlinked(user = ANA) {
    __stubSetCurrentUser({ ...user });
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
    await plugin.start!();
    await flush();
}

// ---------------------------------------------------------------------------
describe("every bind names the account (case 1)", () => {
    it("Buy shows the confirm with the signed-in account's name and avatar; nothing is asked of the relay before Yes", async () => {
        __stubSetCurrentUser({ ...BO, getAvatarURL: () => "https://cdn.discordapp.com/avatars/2/x.png" } as any);
        await startLinkedNothing(BO as any);
        __stubSetCurrentUser({ ...BO, getAvatarURL: () => "https://cdn.discordapp.com/avatars/2/x.png" } as any);
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();   // Buy for $4.99
        const { el } = lastModal();
        expect(isAccountConfirm(el, "bo")).toBe(true);
        expect(el.props.actions.map((a: any) => a.text)).toEqual([ACCOUNT_COPY.other, "Yes, use @bo"]);
        expect(text(el)).toContain("Only this Discord account can use it. You can move it later from this account.");
        const img = find(el, n => n.type === "img");
        expect(img.props.src).toBe("https://cdn.discordapp.com/avatars/2/x.png");
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("\"Use another account\" stops: no checkout, nothing stored, the switch explained", async () => {
        await startLinkedNothing(BO);
        // The windows' own time is kept (the review request waits 7 days after one, usageDays.ts): not a plan write.
        const planWrites = () => DataStore.writes.filter(k => k !== LAST_NOTICE_KEY).length;
        const writes = planWrites();
        const binding = settings.store.installBinding;
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();
        lastModal().el.props.actions[0].onClick();   // Use another account
        await flush();
        const help = lastModal().el;
        expect(help.props.title).toBe(ACCOUNT_COPY.otherTitle);
        expect(text(help)).toBe(ACCOUNT_COPY.otherBody);
        expect(native.relayCheckout).not.toHaveBeenCalled();
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(planWrites()).toBe(writes);
        expect(settings.store.installBinding).toBe(binding);
    });

    it("Yes runs the purchase once, for the account it named", async () => {
        await startLinkedNothing(BO);
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();
        const yes = lastModal().el.props.actions[1];
        yes.onClick();
        yes.onClick();   // a double click
        await flush();
        expect(native.relayCheckout).toHaveBeenCalledTimes(1);
        expect(native.openExternal).toHaveBeenCalledWith(CHECKOUT);
    });

    it("Subscribe names the account before its checkout too", async () => {
        await startLinkedAutomatic();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        openUpgrade();
        lastModal().el.props.actions[1].onClick();   // $1.99 a month
        expect(native.relayCheckout).not.toHaveBeenCalled();
        confirmAccount("ana");
        await flush();
        expect(native.relayCheckout.mock.calls[0]![1]).toBe("monthly");
    });

    it("Enter a code names the account before the code entry opens (case 19: an old website key binds to it)", async () => {
        await startLinkedNothing();
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[0].onClick();   // Enter a code
        expect(isAccountConfirm(lastModal().el, "ana")).toBe(true);
        confirmAccount("ana");
        const entry = lastModal().el;
        expect(entry.props.title).toBe(UPGRADE_COPY.codeTitle);
        native.relayStatus.mockResolvedValue({ ...v3({ automatic: true, linked: true }), check: { valid: true, automatic: true, ai: false } });
        find(entry, n => n.type === "input").props.onChange({ target: { value: "OLD-WEBSITE-KEY-1" } });
        entry.props.actions[0].onClick();
        await flush();
        expect(settings.store.sublineCode).toBe("OLD-WEBSITE-KEY-1");
        expect(entitlementLevel()).toBe("automatic");
    });

    it("an account switch while the confirm is open: its Yes binds nothing for the new account", async () => {
        await startLinkedNothing();
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();
        const yes = lastModal().el.props.actions[1];
        await switchTo(BO);
        yes.onClick();
        await flush();
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("Discord not knowing who is signed in: no confirm, nothing binds, and it says why", async () => {
        await startLinkedNothing();
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        __stubSetCurrentUser({ id: ANA.id });   // no username yet
        const modals = openedModals.length;
        panel.props.actions[1].onClick();
        expect(openedModals.length).toBe(modals);
        expect(failures()).toContain(LINK_COPY.noAccount);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("never crashes Discord: a confirm that throws while it renders closes, records an error code, and binds nothing", async () => {
        await startLinkedNothing();
        const { recentErrorCodes } = await import("../recentErrors");
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();
        const { guard } = lastModal();
        expect(guard).not.toBeNull();
        guard.props.onError({ error: new Error("boom"), errorInfo: { componentStack: "\n    at Confirm" } });
        expect(closedModals.at(-1)).toBe(`modal-${openedModals.length}`);
        expect(recentErrorCodes().map(e => e.code)).toContain("link-crash");
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
describe("a prior payer (cases 2 and 9): the plan keeps working, the bar asks, nothing blocks", () => {
    it("keeps its plan, shows the bar (never the not-linked bar), and the Settings card says so with Link", async () => {
        await startPriorPayer();
        expect(mustLink()).toBe(true);
        expect(entitlementLevel()).toBe("automatic");
        expect(mustLinkBars()).toHaveLength(1);
        expect(mustLinkBars()[0]!.buttonText).toBe(LINK_COPY.button);
        expect(linkBars()).toHaveLength(0);
        expect(cardText()).toContain(LINK_COPY.mustLinkNotice);
        expect(cardLinks().map(l => l.label)).toContain("Link");
        // No Move for a plan that is not linked yet.
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.settingsLink);
        // 0.2.9: an Automatic plan with ✦ off translates nothing by itself
        // (no Google any more); the plan itself is kept, ⚡ only.
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls()).toHaveLength(0);
    });

    it("never links by itself, even for an account that approved Subline before (no takeover)", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        await startPriorPayer();
        await flush();
        expect(restCalls).toHaveLength(0);
        expect(native.relayLink).not.toHaveBeenCalled();
    });

    it("never links by itself even when the stored answer ran out offline", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        DataStore.setEntitlementForTest({ automatic: true, ai: false, linked: false, mustLink: true, tokenExpiresAt: Date.now() - 1, checkedAt: 0 });
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        await plugin.start!();
        await flush();
        expect(restCalls).toHaveLength(0);
        expect(native.relayLink).not.toHaveBeenCalled();
    });

    it("its bar stays session after session until linked (case 9)", async () => {
        await startPriorPayer();
        plugin.stop!();
        __resetNotices();
        await plugin.start!();
        await flush();
        expect(mustLinkBars()).toHaveLength(1);
    });

    it("the bar's Link: the confirm, then Discord's Authorize, with the account's id sent; then the bar goes and Move appears", async () => {
        await startPriorPayer();
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        const authorize = lastModal().el;
        expect(authorize.type).toBe(OAuth2AuthorizeModal);
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink.mock.calls[0]).toEqual([OLD_BEARER, OLD_BEARER, "discordcode123", ANA.id]);
        expect(mustLink()).toBe(false);
        expect(linkState()).toBe("linked");
        expect(mustLinkBars()).toHaveLength(0);
        expect(toasts()).toContain("Linked to @ana.");
        expect(settings.store.installBinding).toEqual({ account: accountKeyFor(ANA.id), id: OLD });
        expect(cardLinks().map(l => l.label)).toContain(MOVE_COPY.settingsLink);
        // The book remembers the account's local name, for the other accounts here.
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).accounts[accountKeyFor(ANA.id)]).toEqual({ name: "ana", plan: true });
    });

    it("Subscribe: the confirm once, the link, then the plan panel; its checkout asks no second confirm", async () => {
        await startPriorPayer();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        openUpgrade();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        const panel = lastModal().el;
        expect(panel.props.title).toBe("AI translation");
        panel.props.actions[2].onClick();   // yearly
        await flush();
        expect(isAccountConfirm(lastModal().el)).toBe(false);
        expect(native.relayCheckout.mock.calls[0]![1]).toBe("annual");
    });

    it("a link the relay refuses (plan_held: another computer holds the plan) keeps the plan here and says why in a window", async () => {
        await startPriorPayer();
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue({ ok: false, error: "relay link: HTTP 409 plan_held", errorCode: "plan_held", status: 409 });
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(text(lastModal().el)).toBe(LINK_COPY.planHeld);
        expect(entitlementLevel()).toBe("automatic");
        expect(mustLinkBars()).toHaveLength(1);
        expect(settings.store.installBinding).toBe("");
    });
});

describe("a code saved here while the account is not linked: a plan a link would bind", () => {
    it("the Link bar's Link names the account first, and nothing links by itself", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        settings.store.sublineCode = "OLD-KEY-HERE";
        await startUnlinked();
        expect(restCalls).toHaveLength(0);
        expect(native.relayLink).not.toHaveBeenCalled();
        linkBars()[0]!.onOkClick();
        expect(isAccountConfirm(lastModal().el, "ana")).toBe(true);
        confirmAccount("ana");
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
    });

    it("without a saved code, the Link bar opens Discord's window at once (a new install has nothing to bind)", async () => {
        await startUnlinked();
        linkBars()[0]!.onOkClick();
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
    });
});

describe("a purchase started on this install before 0.2.8 (pendingPurchase): its plan joins the account the link names", () => {
    async function startPending(user = ANA) {
        __stubSetCurrentUser({ ...user });
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue({ ...v3({ automatic: false, linked: false }), pendingPurchase: true });
        await plugin.start!();
        await flush();
    }

    it("never links by itself, even for an account that approved Subline before (no takeover)", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        await startPending(BO);
        await settle();
        expect(restCalls).toHaveLength(0);
        expect(native.relayLink).not.toHaveBeenCalled();
        // The Link bar is up: nothing is owned yet.
        expect(linkBars()).toHaveLength(1);
    });

    it("the Link bar's Link names the account first; Use another account links nothing", async () => {
        await startPending(BO);
        linkBars()[0]!.onOkClick();
        expect(isAccountConfirm(lastModal().el, "bo")).toBe(true);
        lastModal().el.props.actions[0].onClick();   // Use another account
        await flush();
        expect(lastModal().el.props.title).toBe(ACCOUNT_COPY.otherTitle);
        expect(native.relayLink).not.toHaveBeenCalled();
        for (let i = 0; i < openedModals.length; i++) expect(renderModal(i).el?.type).not.toBe(OAuth2AuthorizeModal);
    });

    it("Yes, then Authorize: the link goes out for the account it named", async () => {
        await startPending();
        linkBars()[0]!.onOkClick();
        confirmAccount("ana");
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink.mock.calls[0]![3]).toBe(ANA.id);
        expect(linkState()).toBe("linked");
    });

    it("linked before that purchase landed: no Buy panel pushed (it was paid), the plan comes with a later status", async () => {
        await startPending();
        linkBars()[0]!.onOkClick();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue(v3({ automatic: false, linked: true }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(linkState()).toBe("linked");
        expect(lastModal().el.props.title).not.toBe("AI translation");
        expect(native.relayCheckout).not.toHaveBeenCalled();
        // The bar instead: its Activate still sells nothing twice (the relay answers purchase_pending).
        expect(activationNotices()).toHaveLength(1);
    });

    it("Subline's Settings Link names the account first too", async () => {
        await startPending();
        cardLinks().find(l => l.label === "Link")!.click();
        expect(isAccountConfirm(lastModal().el, "ana")).toBe(true);
    });

    it("an answer without it links by itself as before (a new install with nothing started)", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        await startUnlinked(BO);
        await settle();
        expect(restCalls.length).toBeGreaterThan(0);
    });
});

describe("Subline's Settings is open: every outcome of Link, Buy, Add AI and Move shows in a window", () => {
    // Discord draws a toast under Subline's Settings (the old "Copied" toast
    // was never seen there). While the plan card is on screen, the outcome
    // of what it started opens a window instead, which is always on top.
    let shown: (() => void) | null = null;
    const openSettings = () => { shown = noteSettingsShown(); };
    afterEach(() => { shown?.(); shown = null; });
    const lastWindowText = () => text(lastModal().el);

    it("the plan card marks Settings as shown while it is mounted, and not after it unmounts", () => {
        const cleanups: (() => void)[] = [];
        const spy = vi.spyOn(React as any, "useEffect").mockImplementation((fn: any) => {
            const out = fn();
            if (typeof out === "function") cleanups.push(out);
        });
        try {
            expect(settingsShowing()).toBe(false);
            PlanCard();
            expect(settingsShowing()).toBe(true);
            for (const c of cleanups) c();
            expect(settingsShowing()).toBe(false);
            // Unmounting twice never goes below zero (a second card still counts).
            for (const c of cleanups) c();
            const again = noteSettingsShown();
            expect(settingsShowing()).toBe(true);
            again();
            expect(settingsShowing()).toBe(false);
        } finally {
            spy.mockRestore();
        }
    });

    for (const [label, answer, sentence] of [
        ["the relay unreachable", { ok: false, error: "relay link: fetch failed" }, LINK_COPY.unreachable],
        ["Discord refused the code", { ok: false, error: "relay link: HTTP 401", errorCode: "discord_refused", status: 401 }, LINK_COPY.refused],
        ["too many tries", { ok: false, error: "relay link: HTTP 429", errorCode: "rate_limited", status: 429 }, LINK_COPY.rateLimited]
    ] as const) {
        it(`Link from Settings, ${label}: a window says it, no toast`, async () => {
            await startUnlinked();
            openSettings();
            native.relayLink.mockResolvedValue(answer);
            cardLinks().find(l => l.label === "Link")!.click();
            lastModal().el.props.callback({ location: AUTHORIZED });
            await flush();
            expect(lastWindowText()).toBe(sentence);
            expect(failures()).not.toContain(sentence);
        });
    }

    it("Authorize gave no code: the window says Discord could not confirm", async () => {
        await startUnlinked();
        openSettings();
        cardLinks().find(l => l.label === "Link")!.click();
        lastModal().el.props.callback({ location: `${LINK_REDIRECT_URI}?error=server_error` });
        await flush();
        expect(lastWindowText()).toBe(LINK_COPY.refused);
        expect(failures()).not.toContain(LINK_COPY.refused);
    });

    it("a code left out of the link (another account's): said in a window", async () => {
        settings.store.sublineCode = "THEIR-KEY";
        await startUnlinked();
        openSettings();
        cardLinks().find(l => l.label === "Link")!.click();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue({ ...v3({ automatic: false, linked: true }), codeRefused: "code_on_other_account" });
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(openedModals.map((_, i) => text(renderModal(i).el))).toContain(UPGRADE_COPY.codeOnOtherAccount);
        expect(failures()).not.toContain(UPGRADE_COPY.codeOnOtherAccount);
    });

    it("Discord not knowing the account yet: the window says so", async () => {
        await startLinkedNothing();
        openSettings();
        cardLinks().find(l => l.label === "Subscribe")!.click();
        __stubSetCurrentUser({ id: ANA.id });
        lastModal().el.props.actions[1].onClick();   // $1.99 a month
        expect(lastWindowText()).toBe(LINK_COPY.noAccount);
        expect(failures()).not.toContain(LINK_COPY.noAccount);
    });

    for (const [errorCode, status, sentence] of [
        ["already_owned", 409, UPGRADE_COPY.alreadyAi],
        ["purchase_pending", 409, UPGRADE_COPY.purchasePending],
        ["unavailable", 503, UPGRADE_COPY.checkoutUnavailable],
        ["not_linked", 403, UPGRADE_COPY.notLinked],
        ["automatic_required", 403, UPGRADE_COPY.checkoutUnavailable]
    ] as const) {
        it(`Buy from Settings, ${errorCode}: a window says it, no toast`, async () => {
            await startLinkedNothing();
            openSettings();
            native.relayCheckout.mockResolvedValue({ ok: false, error: `relay checkout: HTTP ${status} ${errorCode}`, errorCode, status });
            cardLinks().find(l => l.label === "Subscribe")!.click();
            lastModal().el.props.actions[1].onClick();   // $1.99 a month
            confirmAccount("ana");
            await flush();
            expect(lastWindowText()).toBe(sentence);
            expect(shownToasts.map(t => t.text)).not.toContain(sentence);
            expect(native.openExternal).not.toHaveBeenCalled();
        });
    }

    it("the relay unreachable before a sale (link state not known yet): the window says so", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        await plugin.start!();
        await flush();
        openSettings();
        openUpgrade();
        await flush();
        expect(lastWindowText()).toBe(LINK_COPY.unreachable);
        expect(failures()).not.toContain(LINK_COPY.unreachable);
    });

    it("the browser fallback giving up after 5 minutes: said in a window", async () => {
        __stubOAuthModalMissing();
        await startUnlinked();
        openSettings();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        cardLinks().find(l => l.label === "Link")!.click();
        await flush();
        await vi.advanceTimersByTimeAsync(5 * 60_000 + FALLBACK_POLL_EVERY_MS);
        await flush();
        expect(lastWindowText()).toBe(FALLBACK_COPY.timeout);
        expect(failures()).not.toContain(FALLBACK_COPY.timeout);
    });

    it("Move my plan, the relay unreachable on the new account: a window", async () => {
        await startLinkedAutomatic();
        openSettings();
        native.relayMoveStart.mockResolvedValue({ ok: true, ticket: TICKET, expiresAt: Date.now() + 600_000 });
        cardLinks().find(l => l.label === MOVE_COPY.settingsLink)!.click();
        lastModal().el.props.actions[1].onClick();   // Start
        await flush();
        await switchTo(BO);
        native.relayMoveFinish.mockResolvedValue({ ok: false, error: "relay move finish: fetch failed" });
        const here = openedModals.length - 1;
        renderModal(here).el.props.actions[1].onClick();   // Move to @bo
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(lastWindowText()).toBe(LINK_COPY.unreachable);
        expect(failures()).not.toContain(LINK_COPY.unreachable);
    });

    it("Settings closed: the same outcome stays a short toast (no extra window on the main screen)", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue({ ok: false, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 });
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();
        confirmAccount("ana");
        await flush();
        expect(toasts()).toContain(UPGRADE_COPY.purchasePending);
        expect(lastWindowText()).not.toBe(UPGRADE_COPY.purchasePending);
    });

    it("a window that cannot open (Discord's modal broke): the toast all the same, never nothing", async () => {
        await startUnlinked();
        openSettings();
        native.relayLink.mockResolvedValue({ ok: false, error: "relay link: fetch failed" });
        cardLinks().find(l => l.label === "Link")!.click();
        const authorize = lastModal().el;
        __stubOpenModalFails();
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        expect(failures()).toContain(LINK_COPY.unreachable);
    });
});

describe("a Link cancelled after the confirm", () => {
    it("forgets what it was for: a later link does not open Add AI by itself", async () => {
        await startPriorPayer();
        openUpgrade();
        confirmAccount("ana");
        const first = lastModalOpened();
        first.el.props.onClose();   // Cancel
        await flush();
        // Linked later from the bar, for nothing in particular.
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(lastModal().el.props.title).not.toBe("Add AI");
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
describe("Discord authorized another account (case 3)", () => {
    it("409 wrong_account: the spec's sentence in a window, and nothing changes here", async () => {
        await startPriorPayer();
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue({ ok: false, error: "relay link: HTTP 409 wrong_account", errorCode: "wrong_account", status: 409 });
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(text(lastModal().el)).toBe("Discord authorized another account, not @ana. Nothing was changed.");
        expect(mustLink()).toBe(true);
        expect(entitlementLevel()).toBe("automatic");
        expect(settings.store.installBinding).toBe("");
        expect(mustLinkBars()).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
describe("the account switcher (case 4)", () => {
    it("an account without a plan where another local account linked one: told where it is, with no Buy pushed", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: OLD };
        await DataStore.set(ACCOUNTS_KEY, { bound: { account: accountKeyFor(ANA.id), id: OLD }, accounts: { [accountKeyFor(ANA.id)]: { name: "ana", plan: true } } });
        await startUnlinked(BO);
        const told = shownNotices.filter(n => n.message === "Your Subline plan is on @ana on this computer. Switch to that account, or link this one if it has its own plan.");
        expect(told).toHaveLength(1);
        // Owner Windows test, 2026-10-16: an account with its own plan on the
        // relay that never approved Subline needs its Link from here.
        expect(told[0]!.buttonText).toBe(LINK_COPY.button);
        expect(linkBars()).toHaveLength(0);
        expect(activationNotices()).toHaveLength(0);
        // Buy stays in Settings.
        expect(cardLinks().map(l => l.label)).toContain("Link");
        // Link opens Discord's Authorize window.
        const modals = openedModals.length;
        told[0]!.onOkClick();
        await flush();
        expect(openedModals.length).toBe(modals + 1);
    });

    it("an account that owns its own plan elsewhere (approved Subline before) links by itself first, and is never told the plan is on @ana (case 13)", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: OLD };
        await DataStore.set(ACCOUNTS_KEY, { bound: { account: accountKeyFor(ANA.id), id: OLD }, accounts: { [accountKeyFor(ANA.id)]: { name: "ana", plan: true } } });
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        await startUnlinked(BO);
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(native.relayLink.mock.calls[0]![3]).toBe(BO.id);
        expect(entitlementLevel()).toBe("automatic");
        expect(shownNotices.some(n => String(n.message).startsWith("Your Subline plan is on"))).toBe(false);
    });

    it("an account that never approved Subline: the silent try gives no code, then it is told where the plan is", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: OLD };
        await DataStore.set(ACCOUNTS_KEY, { bound: { account: accountKeyFor(ANA.id), id: OLD }, accounts: { [accountKeyFor(ANA.id)]: { name: "ana", plan: true } } });
        __stubRest(async () => ({ body: { authorized: false } }));
        await startUnlinked(BO);
        expect(restCalls.length).toBeGreaterThan(0);
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(shownNotices.filter(n => n.message === "Your Subline plan is on @ana on this computer. Switch to that account, or link this one if it has its own plan.")).toHaveLength(1);
        expect(linkBars()).toHaveLength(0);
    });

    // Owner Mac, 2026-10-15: negronugget_ had its own code here (a promo),
    // was unlinked on the relay and had removed Subline from Authorized Apps,
    // and was told its plan was on @surfer_05 with no way to Link.
    it("an account with its own code here that is not linked gets the Link bar, never \"your plan is on @ana\"", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: OLD };
        await DataStore.set(ACCOUNTS_KEY, { bound: { account: accountKeyFor(ANA.id), id: OLD }, accounts: { [accountKeyFor(ANA.id)]: { name: "ana", plan: true } } });
        __stubRest(async () => ({ body: { authorized: false } }));
        settings.store.codeAccount = accountKeyFor(BO.id);
        settings.store.sublineCode = "slp_bosowncode1234";
        await startUnlinked(BO);
        expect(shownNotices.some(n => String(n.message).startsWith("Your Subline plan is on"))).toBe(false);
        expect(linkBars()).toHaveLength(1);
    });

    it("an account whose plan here lapsed is not named as having one", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: OLD };
        await DataStore.set(ACCOUNTS_KEY, { bound: { account: accountKeyFor(ANA.id), id: OLD }, accounts: { [accountKeyFor(ANA.id)]: { name: "ana", plan: false } } });
        await startUnlinked(BO);
        expect(shownNotices.some(n => String(n.message).startsWith("Your Subline plan is on"))).toBe(false);
        expect(linkBars()).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
describe("a link whose answer never came still binds the right account (account.ts rule 3; cases 2 and 4)", () => {
    const ANA_KEY = accountKeyFor(ANA.id);
    const BO_KEY = accountKeyFor(BO.id);
    const prior = () => v3({ automatic: true, linked: false, mustLink: true });
    /** The relay's answers: the installer's id gets `old`, any account's own id `own`. */
    const byInstall = (old: object, own: object) => native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER ? old : own);
    const lastBearer = () => native.relayStatus.mock.calls.at(-1)![1];
    const moveOffered = () => cardLinks().map(l => l.label).includes(MOVE_COPY.settingsLink);

    /** A prior payer's confirmed Link from the bar, answered with `res`. */
    async function linkFromBar(name: string, res: unknown) {
        mustLinkBars().at(-1)!.onOkClick();
        confirmAccount(name);
        native.relayLink.mockResolvedValue(res);
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
    }

    it("the sender is written down before the link is sent", async () => {
        await startPriorPayer();
        let atSend: unknown = null;
        native.relayLink.mockImplementation(async () => {
            atSend = structuredClone(settings.store.installPendingBind);
            return v3({ automatic: true, linked: true });
        });
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(atSend).toEqual({ id: OLD, accounts: [ANA_KEY] });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).pending ?? null).toBeNull();
        // Answered: bound, and nothing is pending any more.
        expect(settings.store.installBinding).toEqual({ account: ANA_KEY, id: OLD });
        expect(settings.store.installPendingBind).toBe("");
    });

    it("the answer lost (a timeout): the relay is asked again at once, its linked answer binds ana, and bo gets an id of its own", async () => {
        await startPriorPayer();
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        await linkFromBar("ana", { ok: false, error: "relay link: timed out" });
        expect(settings.store.installBinding).toEqual({ account: ANA_KEY, id: OLD });
        expect(linkState()).toBe("linked");
        expect(entitlementLevel()).toBe("automatic");
        expect(settings.store.installPendingBind).toBe("");
        byInstall(v3({ automatic: true, linked: true }), v3({ automatic: false, linked: false }));
        await switchTo(BO);
        expect(lastBearer()).not.toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("none");
        expect(moveOffered()).toBe(false);
    });

    it("the answer lost, and bo signs in first on the next start: ana's plan never reaches bo (the finding's case)", async () => {
        await startPriorPayer();
        await linkFromBar("ana", { ok: false, error: "relay link: timed out" });
        expect(settings.store.installPendingBind).toEqual({ id: OLD, accounts: [ANA_KEY] });
        expect(settings.store.installBinding).toBe("");
        plugin.stop!();
        __resetNotices();
        // The relay did link it: the installer's id is ana's account's now.
        byInstall(v3({ automatic: true, linked: true }), v3({ automatic: false, linked: false }));
        __stubSetCurrentUser({ ...BO });
        await plugin.start!();
        await flush();
        expect(settings.store.installBinding).toEqual({ account: ANA_KEY, id: OLD });
        expect(lastBearer()).not.toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("none");
        expect(moveOffered()).toBe(false);
        // A Move from bo is never sent: it is not offered, and nothing starts it.
        expect(native.relayMoveStart).not.toHaveBeenCalled();
        // Ana, back: her plan, on the installer's id.
        await switchTo(ANA);
        expect(lastBearer()).toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("automatic");
        expect(moveOffered()).toBe(true);
    });

    it("the answer arriving after a switch to bo: ana is bound, and bo moves to an id of its own at once", async () => {
        await startPriorPayer();
        let answer!: (v: unknown) => void;
        native.relayLink.mockImplementation(() => new Promise(r => { answer = r; }));
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        byInstall(prior(), v3({ automatic: false, linked: false }));
        await switchTo(BO);
        // Until then, bo shares the plan from before (rule 1).
        expect(lastBearer()).toBe(OLD_BEARER);
        answer(v3({ automatic: true, linked: true }));
        await flush();
        expect(settings.store.installBinding).toEqual({ account: ANA_KEY, id: OLD });
        expect(lastBearer()).not.toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("none");
        expect(moveOffered()).toBe(false);
        // Nothing of ana's link was taken in on bo's screen.
        expect(toasts()).not.toContain("Linked to @ana.");
    });

    it("a refusal that wrote nothing (wrong_account) takes the sender off the pending bind", async () => {
        await startPriorPayer();
        await linkFromBar("ana", { ok: false, error: "relay link: HTTP 409 wrong_account", errorCode: "wrong_account", status: 409 });
        expect(settings.store.installPendingBind).toBe("");
        expect(settings.store.installBinding).toBe("");
        // Nothing asked again: the relay said nothing changed.
        expect(mustLink()).toBe(true);
    });

    it("linked with nobody written down (both stores lost it): no account here gets the id; ana links again by herself", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        byInstall(v3({ automatic: true, linked: true }), v3({ automatic: false, linked: false }));
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        __stubSetCurrentUser({ ...ANA });
        await plugin.start!();
        await flush();
        expect(settings.store.installBinding).toEqual({ account: "nobody", id: OLD });
        // Ana's own id, linked with no window (she approved Subline before): her plan.
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(native.relayLink.mock.calls[0]![1]).not.toBe(OLD_BEARER);
        expect(native.relayLink.mock.calls[0]![3]).toBe(ANA.id);
        expect(entitlementLevel()).toBe("automatic");
        // Bo: an id of its own, never the plan.
        native.relayLink.mockReset();
        __stubRest(async () => ({ body: { authorized: false } }));
        await switchTo(BO);
        expect(lastBearer()).not.toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("none");
        expect(moveOffered()).toBe(false);
    });

    it("two accounts sent links and neither answer came: nobody can tell which the relay kept, so neither gets the id", async () => {
        await startPriorPayer();
        await linkFromBar("ana", { ok: false, error: "relay link: timed out" });
        await switchTo(BO);
        await linkFromBar("bo", { ok: false, error: "relay link: timed out" });
        expect(settings.store.installPendingBind).toEqual({ id: OLD, accounts: [ANA_KEY, BO_KEY] });
        byInstall(v3({ automatic: true, linked: true }), v3({ automatic: false, linked: false }));
        await switchTo(ANA);
        expect(settings.store.installBinding).toEqual({ account: "nobody", id: OLD });
        expect(lastBearer()).not.toBe(OLD_BEARER);
        await switchTo(BO);
        expect(lastBearer()).not.toBe(OLD_BEARER);
    });

    it("the browser fallback writes the sender down before its first poll", async () => {
        __stubOAuthModalMissing();
        await startPriorPayer();
        let atFirstPoll: unknown = null;
        native.relayLinkPoll.mockImplementation(async () => {
            atFirstPoll ??= structuredClone(settings.store.installPendingBind);
            return { ok: true, waiting: "pending" };
        });
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        await flush();
        expect(atFirstPoll).toEqual({ id: OLD, accounts: [ANA_KEY] });
    });
});

// ---------------------------------------------------------------------------
describe("the release test sheet's switch to the browser fallback", () => {
    it("after sublineUseBrowserLink(), Settings' Link goes to the browser, never Discord's window; a restart undoes it", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        (globalThis as any).sublineUseBrowserLink();
        const modals = openedModals.length;
        cardLinks().find(l => l.label === "Link")!.click();
        await flush();
        for (let i = modals; i < openedModals.length; i++) expect(renderModal(i).el?.type).not.toBe(OAuth2AuthorizeModal);
        expect(native.openExternal).toHaveBeenCalledTimes(1);
        expect(String(native.openExternal.mock.calls[0]![0])).toMatch(/^https:\/\/discord\.com\/oauth2\/authorize\?/);
        __userClosesModal(openedModals.length - 1);
        await vi.advanceTimersByTimeAsync(5 * 60_000 + FALLBACK_POLL_EVERY_MS);
        await flush();
        plugin.stop!();
        // Off the page while Subline is stopped.
        expect((globalThis as any).sublineUseBrowserLink).toBeUndefined();
        await plugin.start!();
        await flush();
        cardLinks().find(l => l.label === "Link")!.click();
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
    });
});

describe("the Authorize fallback in the browser (case 11)", () => {
    beforeEach(() => __stubOAuthModalMissing());

    it("opens Discord's authorize page with a random state after the first poll, polls every 2 s, and links", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        linkBars()[0]!.onOkClick();
        await flush();
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(1);
        const [credential, install, state, expect_, pair, ticket] = native.relayLinkPoll.mock.calls[0]!;
        expect([credential, install]).toEqual([OLD_BEARER, OLD_BEARER]);
        expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(expect_).toBe(ANA.id);
        expect(pair).toBeUndefined();
        expect(ticket).toBeUndefined();
        const url = new URL(native.openExternal.mock.calls[0]![0]);
        expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
        expect(url.searchParams.get("state")).toBe(state);
        expect(url.searchParams.get("redirect_uri")).toBe(LINK_REDIRECT_URI);
        expect(url.searchParams.get("scope")).toBe("identify");
        native.relayLinkPoll.mockResolvedValue(v3({ automatic: true, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        await vi.advanceTimersByTimeAsync(FALLBACK_POLL_EVERY_MS);
        await flush();
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(2);
        expect(native.relayLinkPoll.mock.calls[1]![2]).toBe(state);
        expect(linkState()).toBe("linked");
        expect(entitlementLevel()).toBe("automatic");
        expect(toasts()).toContain("Linked to @ana.");
        // The same account rule binds the installer's id to ana.
        expect(settings.store.installBinding).toEqual({ account: accountKeyFor(ANA.id), id: OLD });
    });

    it("a browser signed in to another account: wrong_account, the spec's sentence, nothing changes", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValueOnce({ ok: true, waiting: "pending" })
            .mockResolvedValue({ ok: false, error: "relay link poll: HTTP 409 wrong_account", errorCode: "wrong_account", status: 409 });
        linkBars()[0]!.onOkClick();
        await flush();
        await vi.advanceTimersByTimeAsync(FALLBACK_POLL_EVERY_MS);
        await flush();
        expect(text(lastModal().el)).toBe("Discord authorized another account, not @ana. Nothing was changed.");
        expect(linkState()).toBe("unlinked");
        expect(settings.store.installBinding).toBe("");
        expect(linkBars()).toHaveLength(1);
    });

    it("the pairing code: asked when the relay needs it, sent with the next poll, and a wrong one asked again with the tries left", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValueOnce({ ok: true, waiting: "pending" }).mockResolvedValueOnce({ ok: true, waiting: "pair_needed" })
            .mockResolvedValueOnce({ ok: false, error: "x", errorCode: "pair_wrong", status: 403, triesLeft: 2 })
            .mockResolvedValue(v3({ automatic: false, linked: true }));
        linkBars()[0]!.onOkClick();
        await flush();
        await vi.advanceTimersByTimeAsync(FALLBACK_POLL_EVERY_MS);
        await flush();
        let box = lastModal().el;
        expect(box.props.title).toBe(FALLBACK_COPY.pairTitle);
        expect(box.props.subtitle).toBe(FALLBACK_COPY.pairBody);
        const typeIn = (b: any, value: string) => {
            find(b, n => n.type === "input").props.onChange({ target: { value } });
            b.props.actions[0].onClick();
        };
        typeIn(box, "12345");   // not 6 digits: nothing sent
        await flush();
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(2);
        typeIn(box, "111 111");
        await flush();
        expect(native.relayLinkPoll.mock.calls[2]![4]).toBe("111111");
        box = lastModal().el;
        expect(box.props.subtitle).toBe("That code is not right. 2 tries left.");
        typeIn(box, "222222");
        await flush();
        expect(native.relayLinkPoll.mock.calls[3]![4]).toBe("222222");
        expect(linkState()).toBe("linked");
    });

    it("closing the pairing box ends it: nothing more is sent, and the bar is back", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValueOnce({ ok: true, waiting: "pair_needed" });
        linkBars()[0]!.onOkClick();
        popNotice();
        await flush();
        __userClosesModal(openedModals.length - 1);
        await flush();
        await vi.advanceTimersByTimeAsync(10 * FALLBACK_POLL_EVERY_MS);
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(1);
        expect(linkBars()).toHaveLength(1);
    });

    it("gives up after 5 minutes with a sentence, and the bar is back", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        linkBars()[0]!.onOkClick();
        popNotice();
        await flush();
        await vi.advanceTimersByTimeAsync(5 * 60_000 + FALLBACK_POLL_EVERY_MS);
        await flush();
        expect(failures()).toContain(FALLBACK_COPY.timeout);
        expect(linkBars()).toHaveLength(1);
        const polls = native.relayLinkPoll.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(native.relayLinkPoll.mock.calls.length).toBe(polls);
    });

    it("an account switch stops it: nothing is applied to the new account", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        linkBars()[0]!.onOkClick();
        await flush();
        await switchTo(BO);
        native.relayLinkPoll.mockResolvedValue(v3({ automatic: true, linked: true }));
        await vi.advanceTimersByTimeAsync(3 * FALLBACK_POLL_EVERY_MS);
        await flush();
        expect(native.relayLinkPoll.mock.calls.every(c => c[3] === ANA.id)).toBe(true);
        expect(entitlementLevel()).toBe("none");
        expect(settings.store.installBinding).toBe("");
    });

    it("a second press while it waits starts nothing new", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        linkBars()[0]!.onOkClick();
        await flush();
        const { openLinkFromSettings } = await import("../upgradeBridge");
        openLinkFromSettings();
        await flush();
        expect(native.openExternal).toHaveBeenCalledTimes(1);
    });

    describe("in the browser add-on (the background route)", () => {
        let helpers: unknown;
        beforeEach(() => {
            helpers = (globalThis as any).VencordNative.pluginHelpers;
            (globalThis as any).VencordNative.pluginHelpers = {};
            (globalThis as any).__sublineWebTransport = (helpers as any).VcTranslate;
        });
        afterEach(() => {
            (globalThis as any).VencordNative.pluginHelpers = helpers;
            delete (globalThis as any).__sublineWebTransport;
            delete (globalThis as any).open;
        });

        it("the tab opens blank at the click, then goes to Discord's page after the first poll; the poll runs through the add-on", async () => {
            const win: any = { opener: {}, location: { href: "about:blank" }, close: vi.fn() };
            const open = vi.fn(() => win);
            (globalThis as any).open = open;
            await startUnlinked();
            native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
            linkBars()[0]!.onOkClick();
            // Inside the click, before any await.
            expect(open).toHaveBeenCalledWith("about:blank", "_blank");
            expect(win.opener).toBeNull();
            await flush();
            expect(native.relayLinkPoll).toHaveBeenCalledTimes(1);
            expect(win.location.href).toMatch(/^https:\/\/discord\.com\/oauth2\/authorize\?/);
            expect(native.openExternal).not.toHaveBeenCalled();
        });

        it("a blocked tab says so", async () => {
            (globalThis as any).open = vi.fn(() => null);
            await startUnlinked();
            native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
            linkBars()[0]!.onOkClick();
            await flush();
            expect(failures()).toContain(FALLBACK_COPY.blocked);
            expect(linkBars()).toHaveLength(1);
        });
    });
});

describe("a window that crashed once this session", () => {
    it("the next Link goes straight to the browser, inside its click", async () => {
        await startUnlinked();
        native.relayLinkPoll.mockResolvedValue({ ok: false, error: "x", errorCode: "state_expired", status: 410 });
        linkBars()[0]!.onOkClick();
        popNotice();
        lastModal().guard.props.onError({ error: new Error("boom"), errorInfo: { componentStack: "" } });
        await flush();
        const modals = openedModals.length;
        linkBars()[0]!.onOkClick();
        await flush();
        // No Authorize window this time: the browser's sign-in (its first poll).
        expect(openedModals.length).toBe(modals);
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(2);
    });
});

// ---------------------------------------------------------------------------
describe("Move my plan (cases 5 and 7)", () => {
    /** Ana (who linked here, so the installer's id is hers) starts a move from Settings: the window, Start, the ticket. */
    async function startMoveAsAna() {
        await startLinkedAutomatic();
        native.relayMoveStart.mockResolvedValue({ ok: true, ticket: TICKET, expiresAt: Date.now() + 10 * 60_000 });
        const move = cardLinks().find(l => l.label === MOVE_COPY.settingsLink)!;
        move.click();
        const start = lastModal().el;
        expect(start.props.title).toBe(MOVE_COPY.startTitle);
        expect(text(start)).toBe("Your plan moves from @ana to the Discord account you switch to next. @ana can no longer use it after. A plan can move once every 30 days.");
        start.props.actions[1].onClick();   // Start
        await flush();
    }

    it("is offered only on a linked computer of the account that has the plan", async () => {
        await startLinkedAutomatic();
        expect(cardLinks().map(l => l.label)).toContain(MOVE_COPY.settingsLink);
        plugin.stop!();
        await startLinkedNothing();
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.settingsLink);
        plugin.stop!();
        await startUnlinked();
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.settingsLink);
    });

    it("Start asks the relay for a ticket from this computer, then says to switch accounts", async () => {
        await startMoveAsAna();
        expect(native.relayMoveStart).toHaveBeenCalledWith(OLD_BEARER, OLD_BEARER);
        const next = lastModal().el;
        expect(next.props.title).toBe(MOVE_COPY.switchTitle);
        expect(text(next)).toBe(MOVE_COPY.switchBody);
        expect((await DataStore.get<any>(MOVE_TICKET_KEY))?.ticket).toBe(TICKET);
    });

    it("on the new account: a window naming both accounts, then Authorize, then the plan is there (with expect)", async () => {
        await startMoveAsAna();
        await switchTo(BO);
        const here = lastModal().el;
        expect(here.props.title).toBe(MOVE_COPY.hereTitle);
        expect(text(here)).toBe("Your Subline plan moves from @ana to @bo. Only @bo can use it after.");
        expect(here.props.actions.map((a: any) => a.text)).toEqual([MOVE_COPY.later, "Move to @bo"]);
        expect(native.relayMoveFinish).not.toHaveBeenCalled();
        here.props.actions[1].onClick();
        const authorize = lastModal().el;
        expect(authorize.type).toBe(OAuth2AuthorizeModal);
        native.relayMoveFinish.mockResolvedValue({ ...v3({ automatic: true, linked: true }), moved: true });
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        const [credential, install, ticket, code, expect_] = native.relayMoveFinish.mock.calls[0]!;
        expect(install).toMatch(/^free_[0-9a-f]{32}$/);
        expect(install).not.toBe(OLD_BEARER);
        expect(credential).toBe(install);
        expect([ticket, code, expect_]).toEqual([TICKET, "discordcode123", BO.id]);
        expect(entitlementLevel()).toBe("automatic");
        expect(toasts()).toContain("Your plan is on @bo now.");
        expect(toasts()).not.toContain("Linked to @bo.");
        expect(await DataStore.get(MOVE_TICKET_KEY)).toBeUndefined();
        // Here, ana no longer counts as having the plan.
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).accounts[accountKeyFor(ANA.id)].plan).toBe(false);
    });

    it("Not now moves nothing; the window is not shown again on a reconnect, nor on a switch away and back", async () => {
        await startMoveAsAna();
        await switchTo(BO);
        const modals = openedModals.length;
        lastModal().el.props.actions[0].onClick();
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: BO.id } });
        await flush();
        expect(openedModals.length).toBe(modals);
        // bo, then ana, then bo again: enterAccount runs for bo a second time.
        await switchTo(ANA);
        await switchTo(BO);
        expect(openedModals.length).toBe(modals);
        expect(native.relayMoveFinish).not.toHaveBeenCalled();
    });

    it("an account switch while the move window is open: its \"Move to @bo\" moves nothing to the account signed in now", async () => {
        await startMoveAsAna();
        await switchTo(BO);
        const boWindow = lastModal().el;
        expect(text(boWindow)).toContain("@bo");
        await switchTo({ id: "333333333333333333", username: "cy" });
        const modals = openedModals.length;
        boWindow.props.actions[1].onClick();   // Move to @bo, pressed while cy is signed in
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(native.relayMoveFinish).not.toHaveBeenCalled();
        expect(native.relayLinkPoll).not.toHaveBeenCalled();
    });

    describe("a move that did not finish can be finished again on the new account", () => {
        const finishEntry = () => cardLinks().find(l => l.label === MOVE_COPY.finishLink);
        /** bo's own id has nothing; the installer's id is ana's plan. */
        const boHasNothing = () => native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: false }));

        it("after Not now: Subline's Settings offer to finish it, and that finishes the move", async () => {
            await startMoveAsAna();
            boHasNothing();
            await switchTo(BO);
            lastModal().el.props.actions[0].onClick();   // Not now
            expect(finishEntry()).toBeDefined();
            finishEntry()!.click();
            const here = lastModal().el;
            expect(here.props.title).toBe(MOVE_COPY.hereTitle);
            here.props.actions[1].onClick();
            native.relayMoveFinish.mockResolvedValue({ ...v3({ automatic: true, linked: true }), moved: true });
            lastModal().el.props.callback({ location: AUTHORIZED });
            await flush();
            expect(native.relayMoveFinish).toHaveBeenCalledTimes(1);
            expect(toasts()).toContain("Your plan is on @bo now.");
            expect(finishEntry()).toBeUndefined();
        });

        it("Discord's Authorize closed without a code: the window is offered again on the next visit, and Settings offer it now", async () => {
            await startMoveAsAna();
            boHasNothing();
            await switchTo(BO);
            lastModal().el.props.actions[1].onClick();   // Move to @bo
            lastModal().el.props.onClose();               // Cancel on Authorize
            await flush();
            expect(native.relayMoveFinish).not.toHaveBeenCalled();
            expect(finishEntry()).toBeDefined();
            const modals = openedModals.length;
            await switchTo(ANA);
            await switchTo(BO);
            expect(openedModals.length).toBe(modals + 1);
            expect(lastModal().el.props.title).toBe(MOVE_COPY.hereTitle);
        });

        for (const [res, why] of [
            [{ ok: false, error: "relay move finish: HTTP 503", errorCode: "unavailable", status: 503 }, "503 unavailable"],
            [{ ok: false, error: "relay move finish: timed out" }, "no answer"],
            [{ ok: false, error: "x", errorCode: "move_busy", status: 409 }, "move_busy"]
        ] as const) {
            it(`a finish that can be tried again (${why}): the ticket is kept, Settings offer it, and the retry finishes`, async () => {
                await startMoveAsAna();
                boHasNothing();
                await switchTo(BO);
                lastModal().el.props.actions[1].onClick();
                native.relayMoveFinish.mockResolvedValueOnce(res);
                lastModal().el.props.callback({ location: AUTHORIZED });
                await flush();
                expect(await DataStore.get(MOVE_TICKET_KEY)).toBeDefined();
                // Offered again by itself on the next visit...
                const modals = openedModals.length;
                await switchTo(ANA);
                await switchTo(BO);
                expect(openedModals.length).toBe(modals + 1);
                lastModal().el.props.actions[0].onClick();   // Not now
                // ...and from Settings.
                finishEntry()!.click();
                lastModal().el.props.actions[1].onClick();
                native.relayMoveFinish.mockResolvedValue({ ...v3({ automatic: true, linked: true }), moved: true });
                lastModal().el.props.callback({ location: AUTHORIZED });
                await flush();
                expect(native.relayMoveFinish).toHaveBeenCalledTimes(2);
                expect(native.relayMoveFinish.mock.calls[1]![2]).toBe(TICKET);
                expect(toasts()).toContain("Your plan is on @bo now.");
            });
        }

        it("never on the account that has the plan, never after the ticket ran out, never after a final refusal", async () => {
            await startMoveAsAna();
            expect(finishEntry()).toBeUndefined();
            boHasNothing();
            await switchTo(BO);
            lastModal().el.props.actions[1].onClick();
            native.relayMoveFinish.mockResolvedValue({ ok: false, error: "x", errorCode: "account_too_new", status: 409 });
            lastModal().el.props.callback({ location: AUTHORIZED });
            await flush();
            expect(finishEntry()).toBeUndefined();
        });

        it("not once the ticket's 10 minutes are over", async () => {
            await startMoveAsAna();
            boHasNothing();
            await switchTo(BO);
            lastModal().el.props.actions[0].onClick();
            vi.setSystemTime(Date.now() + 11 * 60_000);
            expect(finishEntry()).toBeUndefined();
        });
    });

    it("the ticket's 10 minutes run on this computer's clock, whatever the relay's expiresAt says", async () => {
        settings.store.installBinding = { account: accountKeyFor(ANA.id), id: OLD };
        await startLinkedAutomatic();
        // A relay clock far behind this one: its expiresAt is already past here.
        native.relayMoveStart.mockResolvedValue({ ok: true, ticket: TICKET, expiresAt: Date.now() - 60 * 60_000 });
        cardLinks().find(l => l.label === MOVE_COPY.settingsLink)!.click();
        lastModal().el.props.actions[1].onClick();
        await flush();
        await switchTo(BO);
        expect(lastModal().el.props.title).toBe(MOVE_COPY.hereTitle);
    });

    it("never offered back to the account that has the plan, nor after the ticket ran out", async () => {
        await startMoveAsAna();
        const modals = openedModals.length;
        await switchTo(BO);
        await switchTo(ANA);
        expect(openedModals.length).toBe(modals + 1);   // only bo's window
        vi.setSystemTime(Date.now() + 11 * 60_000);
        await switchTo({ id: "333333333333333333", username: "cy" });
        expect(openedModals.length).toBe(modals + 1);
    });

    it("move_too_soon at Start: the date, in a window, and no ticket", async () => {
        await startLinkedAutomatic();
        native.relayMoveStart.mockResolvedValue({ ok: false, error: "x", errorCode: "move_too_soon", status: 409, until: "2026-11-13" });
        cardLinks().find(l => l.label === MOVE_COPY.settingsLink)!.click();
        lastModal().el.props.actions[1].onClick();
        await flush();
        const said = text(lastModal().el);
        expect(said).toMatch(/^Your plan moved recently\. It can move again on .*2026.*\.$/);
        expect(said).toMatch(/13/);
        expect(await DataStore.get(MOVE_TICKET_KEY)).toBeUndefined();
    });

    for (const [errorCode, status, copy] of [
        ["ticket_expired", 410, MOVE_COPY.expired],
        ["same_account", 409, MOVE_COPY.sameAccount],
        ["no_plan", 409, MOVE_COPY.noPlan],
        ["account_too_new", 409, MOVE_COPY.tooNew],
        ["move_busy", 409, MOVE_COPY.busy],
        ["move_too_soon", 409, "Your plan moved recently. It can move again later."],
        ["wrong_account", 409, "Discord authorized another account, not @bo. Nothing was changed."]
    ] as const) {
        it(`a finish refused with ${errorCode} says so in a window and changes nothing here`, async () => {
            await startMoveAsAna();
            // bo's own id has nothing.
            native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
                ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: false }));
            await switchTo(BO);
            lastModal().el.props.actions[1].onClick();
            native.relayMoveFinish.mockResolvedValue({ ok: false, error: `x ${errorCode}`, errorCode, status });
            lastModal().el.props.callback({ location: AUTHORIZED });
            await flush();
            expect(text(lastModal().el)).toBe(copy);
            expect(entitlementLevel()).toBe("none");
            const kept = await DataStore.get(MOVE_TICKET_KEY);
            if (errorCode === "move_busy" || errorCode === "wrong_account") expect(kept).toBeDefined();
            else expect(kept).toBeUndefined();
        });
    }

    it("the Authorize window missing: the move finishes in the browser, with the ticket in the poll", async () => {
        await startMoveAsAna();
        __stubOAuthModalMissing();
        await switchTo(BO);
        native.relayLinkPoll.mockResolvedValueOnce({ ok: true, waiting: "pending" })
            .mockResolvedValue({ ...v3({ automatic: true, linked: true }), moved: true });
        lastModal().el.props.actions[1].onClick();
        await flush();
        await vi.advanceTimersByTimeAsync(FALLBACK_POLL_EVERY_MS);
        await flush();
        expect(native.relayLinkPoll.mock.calls[0]![3]).toBe(BO.id);
        expect(native.relayLinkPoll.mock.calls[0]![5]).toBe(TICKET);
        expect(toasts()).toContain("Your plan is on @bo now.");
        expect(await DataStore.get(MOVE_TICKET_KEY)).toBeUndefined();
    });

    it("the old account's saved key, answered moved by the relay, goes quietly", async () => {
        settings.store.sublineCode = "KEY-MOVED-AWAY";
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockImplementation(async (credential: string) => credential === "KEY-MOVED-AWAY"
            ? { ok: false, error: "relay: HTTP 409", errorCode: "code_on_other_account", status: 409, moved: true }
            : v3({ automatic: false, linked: true }));
        await plugin.start!();
        await flush();
        expect(settings.store.sublineCode).toBe("");
        expect(failures()).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
describe("only the account Subline follows can be named", () => {
    it("Discord's user changed before CONNECTION_OPEN reached Subline: Buy names nobody, and nothing is sent", async () => {
        await startLinkedNothing();
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        // Switched in Discord; Subline still follows ana.
        __stubSetCurrentUser({ ...BO });
        const modals = openedModals.length;
        panel.props.actions[1].onClick();   // Buy
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(failures()).toContain(LINK_COPY.noAccount);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("...and a Link's code is never sent with the new account's id on the previous account's install", async () => {
        await startUnlinked();
        linkBars()[0]!.onOkClick();
        const authorize = lastModal().el;
        expect(authorize.type).toBe(OAuth2AuthorizeModal);
        __stubSetCurrentUser({ ...BO });
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(failures()).toContain(LINK_COPY.noAccount);
        expect(settings.store.installBinding).toBe("");
    });
});

describe("the accounts book is written from the relay's answers (case 4)", () => {
    const ANA_KEY = accountKeyFor(ANA.id);
    const book = async () => (await DataStore.get<any>(ACCOUNTS_KEY))?.accounts ?? {};
    const told = () => shownNotices.filter(n => String(n.message).startsWith("Your Subline plan is on"));
    const boOwnIdNothing = () => native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
        ? v3({ automatic: false, linked: true }) : v3({ automatic: false, linked: false }));

    it("a linked account with a plan is remembered with it, so bo is told where it is", async () => {
        await startLinkedAutomatic();
        expect((await book())[ANA_KEY]).toEqual({ name: "ana", plan: true });
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: false }));
        await switchTo(BO);
        expect(told()).toHaveLength(1);
    });

    it("a plan that lapses is remembered as gone: bo is not told it is on @ana", async () => {
        await startLinkedAutomatic();
        plugin.stop!();
        __resetNotices();
        boOwnIdNothing();
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("none");
        expect((await book())[ANA_KEY]).toEqual({ name: "ana", plan: false });
        await switchTo(BO);
        expect(told()).toHaveLength(0);
        expect(linkBars()).toHaveLength(1);
    });

    it("a prior payer that has not linked is never remembered as having a plan here", async () => {
        await startPriorPayer();
        expect(entitlementLevel()).toBe("automatic");
        expect((await book())[ANA_KEY]).toBeUndefined();
    });
});

describe("the confirm a Link carried (decision 2)", () => {
    async function linkForAddAi() {
        await startPriorPayer();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        openUpgrade();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(lastModal().el.props.title).toBe("AI translation");
        lastModal().el.props.onClose?.();   // closed without buying
    }

    it("covers a Buy within 10 minutes", async () => {
        await linkForAddAi();
        vi.setSystemTime(Date.now() + 9 * 60_000);
        openUpgrade();
        lastModal().el.props.actions[1].onClick();   // $1.99 a month
        await flush();
        expect(native.relayCheckout).toHaveBeenCalledTimes(1);
    });

    it("runs out after 10 minutes: a later Buy names the account again before any checkout", async () => {
        await linkForAddAi();
        vi.setSystemTime(Date.now() + 11 * 60_000);
        openUpgrade();
        lastModal().el.props.actions[1].onClick();
        await flush();
        expect(isAccountConfirm(lastModal().el, "ana")).toBe(true);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });
});

describe("Discord back in focus (case 18)", () => {
    beforeEach(() => { vi.stubGlobal("window", new EventTarget()); });
    afterEach(() => { vi.unstubAllGlobals(); });
    const focus = async () => {
        (globalThis as any).window.dispatchEvent(new Event("focus"));
        await flush();
    };

    it("paid in the browser while the app is open: back in focus, the app asks and the plan is on; never more than every 10 minutes", async () => {
        await startLinkedNothing();
        const asked = native.relayStatus.mock.calls.length;
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        vi.setSystemTime(Date.now() + 5 * 60_000);
        await focus();
        expect(native.relayStatus.mock.calls.length).toBe(asked);
        expect(entitlementLevel()).toBe("none");
        vi.setSystemTime(Date.now() + 6 * 60_000);
        await focus();
        expect(native.relayStatus.mock.calls.length).toBeGreaterThan(asked);
        expect(entitlementLevel()).toBe("automatic");
    });

    it("a Link cancelled after the confirm forgets what it was for, even when a link then comes by itself", async () => {
        await startPriorPayer();
        openUpgrade();
        confirmAccount("ana");
        lastModalOpened().el.props.onClose();   // Cancel on Authorize
        await flush();
        const modals = openedModals.length;
        // Later the plan from before is gone; this account approved Subline, so it links with no window.
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: `${LINK_REDIRECT_URI}?code=silent` } });
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        vi.setSystemTime(Date.now() + 11 * 60_000);
        await focus();
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(entitlementLevel()).toBe("automatic");
        // Not the Add AI panel the cancelled Link was for.
        expect(openedModals.length).toBe(modals);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });
});

describe("Move my plan is offered only on a confirmed link (case 7)", () => {
    it("not for a stored Automatic answer with no link state (from before 0.2.8, relay unreachable), nor for a prior payer", async () => {
        DataStore.setEntitlementForTest({ automatic: true, ai: false, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("automatic");
        expect(linkState()).toBe("unknown");
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.settingsLink);
        plugin.stop!();
        await startPriorPayer();
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.settingsLink);
    });
});

// ---------------------------------------------------------------------------
describe("Pay on another device (case 23)", () => {
    it("from the Activate notice: which plan, the confirm, then the relay's checkout for this install as a link and a QR code; the purchase is waited for", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        const link = clickables(panel).find(l => l.label === ELSEWHERE_COPY.link)!;
        link.click();
        lastModal().el.props.actions[0].onClick();   // monthly
        expect(native.relayCheckout).not.toHaveBeenCalled();
        confirmAccount("ana");
        await flush();
        expect(native.relayCheckout).toHaveBeenCalledWith(OLD_BEARER, "monthly", OLD_BEARER);
        // Nothing opened here: shown instead.
        expect(native.openExternal).not.toHaveBeenCalled();
        const shown = lastModal().el;
        expect(shown.props.title).toBe(ELSEWHERE_COPY.title);
        expect(shown.props.subtitle).toBe(ELSEWHERE_COPY.body);
        expect(text(shown)).toContain(CHECKOUT);
        const svg = find(shown, n => n.type === "svg");
        expect(svg).not.toBeNull();
        expect(find(svg, n => n.type === "path").props.d).toMatch(/^M4 4h1v1h-1z/);
        // Paid on the phone: it switches on here by itself.
        native.relayStatus.mockResolvedValue(v3({ automatic: false, ai: true, linked: true, code: "slp_phone" }));
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        await flush();
        expect(entitlementLevel()).toBe("ai");
        expect(settings.store.sublineCode).toBe("slp_phone");
    });

    it("Add AI: which plan first, then the confirm, then the link and QR", async () => {
        await startLinkedAutomatic();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        openUpgrade();
        clickables(lastModal().el).find(l => l.label === ELSEWHERE_COPY.link)!.click();
        const choose = lastModal().el;
        expect(choose.props.subtitle).toBe(ELSEWHERE_COPY.choose);
        choose.props.actions[0].onClick();   // monthly
        confirmAccount("ana");
        await flush();
        expect(native.relayCheckout.mock.calls[0]![1]).toBe("monthly");
        expect(lastModal().el.props.title).toBe(ELSEWHERE_COPY.title);
    });

    it("an account that has the plan: \"You have this plan\", nothing shown", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue({ ok: false, error: "relay checkout: HTTP 409", errorCode: "already_owned", status: 409 });
        activationNotices()[0]!.onOkClick();
        clickables(lastModal().el).find(l => l.label === ELSEWHERE_COPY.link)!.click();
        lastModal().el.props.actions[0].onClick();   // monthly
        confirmAccount("ana");
        await flush();
        expect(toasts()).toContain("You have this plan.");
        expect(lastModal().el.props.title).not.toBe(ELSEWHERE_COPY.title);
    });
});

// ---------------------------------------------------------------------------
describe("the browser add-on's Settings (bought in the add-on, case 14)", () => {
    let helpers: unknown;
    beforeEach(() => {
        helpers = (globalThis as any).VencordNative.pluginHelpers;
    });
    afterEach(() => {
        (globalThis as any).VencordNative.pluginHelpers = helpers;
        delete (globalThis as any).__sublineWebTransport;
    });

    it("with a plan: \"Also want it in the Discord app? Download Subline\", opening subline.page", async () => {
        (globalThis as any).VencordNative.pluginHelpers = {};
        (globalThis as any).__sublineWebTransport = (helpers as any).VcTranslate;
        await startLinkedAutomatic();
        expect(cardText()).toContain("Also want it in the Discord app? Download Subline");
        cardLinks().find(l => l.label === "Download Subline")!.click();
        expect(native.openExternal).toHaveBeenCalledWith("https://subline.page/#downloads");
    });

    it("not in the Discord app itself, and not without a plan", async () => {
        await startLinkedAutomatic();
        expect(cardText()).not.toContain("Download Subline");
        plugin.stop!();
        (globalThis as any).VencordNative.pluginHelpers = {};
        (globalThis as any).__sublineWebTransport = (helpers as any).VcTranslate;
        await startLinkedNothing();
        expect(cardText()).not.toContain("Download Subline");
    });
});

// ---------------------------------------------------------------------------
describe("a link or move the relay finished while the account switched (the browser fallback)", () => {
    beforeEach(() => __stubOAuthModalMissing());

    it("ana's link answers linked while bo is signed in: the installer's id is bound to ana, and bo gets an id of its own", async () => {
        await startPriorPayer();
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: false, mustLink: true }) : v3({ automatic: false, linked: false }));
        let answer!: (v: unknown) => void;
        native.relayLinkPoll
            .mockResolvedValueOnce({ ok: true, waiting: "pending" })
            .mockImplementationOnce(() => new Promise(r => { answer = r; }));
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        await flush();
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(FALLBACK_POLL_EVERY_MS);
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(2);   // in flight
        await switchTo(BO);
        expect(native.relayStatus.mock.calls.at(-1)![1]).toBe(OLD_BEARER);   // bo shares the installer's id until a link binds it
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: false }));
        answer(v3({ automatic: true, linked: true }));
        await flush();
        await flush();
        expect(settings.store.installBinding).toEqual({ account: accountKeyFor(ANA.id), id: OLD });
        expect(settings.store.installPendingBind).toBe("");
        expect(native.relayStatus.mock.calls.at(-1)![1]).not.toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("none");
        expect(mustLink()).toBe(false);
        // Nothing of ana's answer was taken on bo: no "Linked to" toast.
        expect(toasts().some(t => t.startsWith("Linked to"))).toBe(false);
        // Back on ana: the plan, linked.
        await switchTo(ANA);
        expect(native.relayStatus.mock.calls.at(-1)![1]).toBe(OLD_BEARER);
        expect(linkState()).toBe("linked");
        expect(entitlementLevel()).toBe("automatic");
    });

    it("bo's move answers moved while cy is signed in: the used ticket goes, and ana no longer counts as having the plan here", async () => {
        await startLinkedAutomatic();
        native.relayMoveStart.mockResolvedValue({ ok: true, ticket: TICKET, expiresAt: Date.now() + 10 * 60_000 });
        cardLinks().find(l => l.label === MOVE_COPY.settingsLink)!.click();
        lastModal().el.props.actions[1].onClick();   // Start
        await flush();
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: false }));
        await switchTo(BO);
        let answer!: (v: unknown) => void;
        native.relayLinkPoll
            .mockResolvedValueOnce({ ok: true, waiting: "pending" })
            .mockImplementationOnce(() => new Promise(r => { answer = r; }));
        lastModal().el.props.actions[1].onClick();   // Move to @bo
        await flush();
        expect(native.relayLinkPoll.mock.calls[0]![5]).toBe(TICKET);
        await vi.advanceTimersByTimeAsync(FALLBACK_POLL_EVERY_MS);
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(2);
        await switchTo({ id: "333333333333333333", username: "cy" });
        answer({ ...v3({ automatic: true, linked: true }), moved: true });
        await flush();
        await flush();
        expect(await DataStore.get(MOVE_TICKET_KEY)).toBeUndefined();
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).accounts[accountKeyFor(ANA.id)].plan).toBe(false);
        // cy is not offered the used ticket.
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.finishLink);
    });
});

describe("a move the relay finished while the account switched (Discord's Authorize window)", () => {
    it("the used ticket goes, and ana no longer counts as having the plan here", async () => {
        await startLinkedAutomatic();
        native.relayMoveStart.mockResolvedValue({ ok: true, ticket: TICKET, expiresAt: Date.now() + 10 * 60_000 });
        cardLinks().find(l => l.label === MOVE_COPY.settingsLink)!.click();
        lastModal().el.props.actions[1].onClick();   // Start
        await flush();
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: false }));
        await switchTo(BO);
        lastModal().el.props.actions[1].onClick();   // Move to @bo
        let answer!: (v: unknown) => void;
        native.relayMoveFinish.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayMoveFinish).toHaveBeenCalledTimes(1);
        await switchTo({ id: "333333333333333333", username: "cy" });
        answer({ ...v3({ automatic: true, linked: true }), moved: true });
        await flush();
        await flush();
        expect(await DataStore.get(MOVE_TICKET_KEY)).toBeUndefined();
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).accounts[accountKeyFor(ANA.id)].plan).toBe(false);
        expect(cardLinks().map(l => l.label)).not.toContain(MOVE_COPY.finishLink);
    });
});

// ---------------------------------------------------------------------------
describe("nothing binds when the account confirm cannot be opened (decision 2)", () => {
    /**
     * Discord's openModal throws for the next window only (the account
     * confirm); any window after it opens as usual, so a bind that went ahead
     * anyway would show. The returned function puts it back if unused.
     */
    function openModalBreaks(): () => void {
        (openedModals as any).push = () => {
            delete (openedModals as any).push;
            throw new Error("openModal broke");
        };
        return () => { delete (openedModals as any).push; };
    }

    it("Buy: no checkout, and it says the window didn't open", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        const modals = openedModals.length;
        const restore = openModalBreaks();
        panel.props.actions[1].onClick();   // Buy for $4.99
        restore();
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(native.relayCheckout).not.toHaveBeenCalled();
        expect(native.openExternal).not.toHaveBeenCalled();
        expect(failures()).toContain(LINK_COPY.ownWindowFailed);
    });

    it("Enter a code: the code entry never opens", async () => {
        await startLinkedNothing();
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        const modals = openedModals.length;
        const restore = openModalBreaks();
        panel.props.actions[0].onClick();   // Enter a code
        restore();
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(native.relayRedeem).not.toHaveBeenCalled();
        expect(failures()).toContain(LINK_COPY.ownWindowFailed);
    });

    it("the prior payer's Link: no link is sent, in Discord or in the browser", async () => {
        await startPriorPayer();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        const modals = openedModals.length;
        const restore = openModalBreaks();
        mustLinkBars()[0]!.onOkClick();
        restore();
        expect(openedModals.length).toBe(modals);   // no Authorize window either
        await flush();
        await vi.advanceTimersByTimeAsync(3 * FALLBACK_POLL_EVERY_MS);
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(native.relayLinkPoll).not.toHaveBeenCalled();
        expect(native.openExternal).not.toHaveBeenCalled();
        expect(settings.store.installPendingBind).toBe("");
        expect(failures()).toContain(LINK_COPY.ownWindowFailed);
    });

    it("Pay on another device: no checkout", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        activationNotices()[0]!.onOkClick();
        const link = clickables(lastModal().el).find(l => l.label === ELSEWHERE_COPY.link)!;
        const modals = openedModals.length;
        const restore = openModalBreaks();
        link.click();
        restore();
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(native.relayCheckout).not.toHaveBeenCalled();
        expect(failures()).toContain(LINK_COPY.ownWindowFailed);
    });
});

// ---------------------------------------------------------------------------
describe("a confirm or what a Link was for never crosses an account switch (decision 2)", () => {
    it("the confirm ana's Link carried does not cover bo's Buy within the 10 minutes: bo is named before any checkout", async () => {
        await startPriorPayer();
        native.relayStatus.mockImplementation(async (_c: string, install: string) => install === OLD_BEARER
            ? v3({ automatic: true, linked: true }) : v3({ automatic: false, linked: true }));
        native.relayCheckout.mockResolvedValue({ ok: true, url: CHECKOUT });
        openUpgrade();
        confirmAccount("ana");
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        lastModal().el.props.callback({ location: AUTHORIZED });
        await flush();
        expect(lastModal().el.props.title).toBe("AI translation");
        lastModal().el.props.onClose?.();   // closed without buying
        vi.setSystemTime(Date.now() + 60_000);
        await switchTo(BO);
        expect(native.relayStatus.mock.calls.at(-1)![1]).not.toBe(OLD_BEARER);
        openUpgrade();
        lastModal().el.props.actions[1].onClick();   // bo: $1.99 a month
        await flush();
        expect(isAccountConfirm(lastModal().el, "bo")).toBe(true);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("what ana's Link was for (Enter a code) never runs on bo, even when bo links next", async () => {
        // The relay's answer for whoever is signed in: ana has a plan from
        // before (mustLink), bo nothing (so bo's Link is the plain one).
        let who = "ana";
        native.relayStatus.mockImplementation(async () => who === "ana"
            ? v3({ automatic: true, linked: false, mustLink: true }) : v3({ automatic: false, linked: false }));
        DataStore.clearEntitlementForTest();
        await plugin.start!();
        await flush();
        expect(mustLink()).toBe(true);
        const { openCodeEntryFromSettings } = await import("../upgradeBridge");
        openCodeEntryFromSettings();
        confirmAccount("ana");
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);   // ana's Link, for a code after it
        who = "bo";
        await switchTo(BO);
        expect(mustLink()).toBe(false);
        expect(linkState()).toBe("unlinked");
        linkBars().at(-1)!.onOkClick();   // bo's own Link: no plan here to bind, no confirm
        const authorize = lastModal().el;
        expect(authorize.type).toBe(OAuth2AuthorizeModal);
        native.relayLink.mockResolvedValue(v3({ automatic: false, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink.mock.calls[0]![3]).toBe(BO.id);
        // bo linked with nothing on it: its own plan panel, never ana's code entry or a confirm for it.
        const shown = lastModal().el;
        expect(isAccountConfirm(shown)).toBe(false);
        expect(shown.props.title).not.toBe(UPGRADE_COPY.codeTitle);
        expect(shown.props.actions.map((a: any) => a.text)).toContain("$1.99 a month");
    });
});

// ---------------------------------------------------------------------------
describe("the static checkout link only for an install linked to the account (decisions 2 and 3, cases 1 and 23)", () => {
    const UNREACHABLE = { ok: false, error: "relay: fetch failed" };
    const TIMED_OUT = { ok: false, error: "relay checkout: timed out" };
    const staticOpened = () => native.openExternal.mock.calls.some(c => String(c[0]).startsWith("https://checkout.dodopayments.com/buy/"));

    it("a first 0.2.8 start the relay has not answered: Activate asks the relay first, and while it cannot be reached says so and sells nothing", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        native.relayCheckout.mockResolvedValue(TIMED_OUT);
        await plugin.start!();
        await flush();
        expect(linkState()).toBe("unknown");
        expect(activationNotices()).toHaveLength(1);
        const asked = native.relayStatus.mock.calls.length;
        const modals = openedModals.length;
        activationNotices()[0]!.onOkClick();
        await flush();
        expect(native.relayStatus.mock.calls.length).toBe(asked + 1);
        expect(openedModals.length).toBe(modals);
        expect(failures()).toContain(LINK_COPY.unreachable);
        expect(native.relayCheckout).not.toHaveBeenCalled();
        expect(staticOpened()).toBe(false);
    });

    it("a 0.2.7 answer with no link state (an Automatic owner), the relay unreachable: Add AI sells nothing", async () => {
        DataStore.setEntitlementForTest({ automatic: true, ai: false, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        native.relayCheckout.mockResolvedValue(TIMED_OUT);
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("automatic");
        expect(linkState()).toBe("unknown");
        const modals = openedModals.length;
        openUpgrade();
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(failures()).toContain(LINK_COPY.unreachable);
        expect(native.relayCheckout).not.toHaveBeenCalled();
        // Its plan is kept meanwhile (rule 1): still Automatic, ✦ off, so
        // nothing translates by itself (0.2.9, no Google).
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(entitlementLevel()).toBe("automatic");
        expect(calls()).toHaveLength(0);
    });

    it("the relay answers the ask: linked with nothing on it, the plan panel opens", async () => {
        boundHere(ANA);   // the installer's id is ana's: a linked answer for it is hers
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        await plugin.start!();
        await flush();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        activationNotices()[0]!.onOkClick();
        await flush();
        expect(linkState()).toBe("linked");
        const panel = lastModal().el;
        expect(panel.props.actions.map((a: any) => a.text)).toContain("$1.99 a month");
        expect(failures()).not.toContain(LINK_COPY.unreachable);
    });

    it("the relay answers the ask: not linked, so Link first (Discord's Authorize), never the buy panel", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        await plugin.start!();
        await flush();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
        activationNotices()[0]!.onOkClick();
        await flush();
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("the relay answers the ask: a prior payer (mustLink), so the account confirm and the Link, never a sale on the shared id", async () => {
        DataStore.setEntitlementForTest({ automatic: true, ai: false, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        await plugin.start!();
        await flush();
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: false, mustLink: true }));
        openUpgrade();
        await flush();
        expect(isAccountConfirm(lastModal().el, "ana")).toBe(true);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });

    it("a second press while the relay is being asked asks nothing more", async () => {
        boundHere(ANA);   // the installer's id is ana's: a linked answer for it is hers
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        await plugin.start!();
        await flush();
        let answer!: (v: unknown) => void;
        native.relayStatus.mockImplementation(() => new Promise(r => { answer = r; }));
        const asked = native.relayStatus.mock.calls.length;
        activationNotices()[0]!.onOkClick();
        openUpgrade();
        await flush();
        expect(native.relayStatus.mock.calls.length).toBe(asked + 1);
        answer(v3({ automatic: false, linked: true }));
        await flush();
        expect(openedModals.length).toBe(1);
    });

    it("an account switch while the relay is being asked: nothing opens for the new account", async () => {
        boundHere(ANA);   // the installer's id is ana's: a linked answer for it is hers
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(UNREACHABLE);
        await plugin.start!();
        await flush();
        let answer!: (v: unknown) => void;
        native.relayStatus.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        activationNotices()[0]!.onOkClick();
        await flush();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        await switchTo(BO);
        const modals = openedModals.length;
        answer(v3({ automatic: false, linked: true }));
        await flush();
        expect(openedModals.length).toBe(modals);
        expect(failures()).not.toContain(LINK_COPY.unreachable);
    });

    it("Buy on a panel opened before the link state was lost, the relay timing out: never the static link", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue(TIMED_OUT);
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        __resetEntitlement();   // the stored answer gone: the link state is unknown again
        expect(linkState()).toBe("unknown");
        panel.props.actions[1].onClick();   // Buy for $4.99
        confirmAccount("ana");
        await flush();
        expect(native.relayCheckout).toHaveBeenCalledTimes(1);
        expect(staticOpened()).toBe(false);
        expect(native.openExternal).not.toHaveBeenCalled();
        expect(failures()).toContain(LINK_COPY.unreachable);
    });

    it("Pay on another device the same: no link and no QR code that names only the install", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue(TIMED_OUT);
        activationNotices()[0]!.onOkClick();
        const panel = lastModal().el;
        __resetEntitlement();
        clickables(panel).find(l => l.label === ELSEWHERE_COPY.link)!.click();
        lastModal().el.props.actions[0].onClick();   // monthly
        confirmAccount("ana");
        await flush();
        expect(native.relayCheckout).toHaveBeenCalledTimes(1);
        expect(lastModal().el.props.title).not.toBe(ELSEWHERE_COPY.title);
        expect(failures()).toContain(LINK_COPY.unreachable);
    });

    it("linked to the signed-in account, the relay timing out: the static link still opens, carrying this install's hash", async () => {
        await startLinkedNothing();
        native.relayCheckout.mockResolvedValue(TIMED_OUT);
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();
        confirmAccount("ana");
        // The install hash is SHA-256 (crypto.subtle): a real task, not a microtask.
        await vi.waitFor(() => expect(staticOpened()).toBe(true));
        const url = new URL(native.openExternal.mock.calls[0]![0]);
        expect(url.searchParams.get("metadata_install")).toMatch(/^[0-9a-f]{16}$/);
    });
});
