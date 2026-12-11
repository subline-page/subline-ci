import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same hoisted native stand-in as planIndex.test.ts, plus relayLink.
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

import plugin from "../index";
import { accountKeyFor } from "../account";
import { ENTITLEMENT_KEY, entitlementLevel, linkState, __resetEntitlement } from "../entitlement";
import { DISCORD_CLIENT_ID, LINK_REDIRECT_URI } from "../link";
import type { NativeResponse } from "../native";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { ADDON_RELOAD_COPY, FALLBACK_COPY, LINK_COPY, UPGRADE_COPY } from "../upgradeCopy";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices, popNotice, shownNotices, userDismiss } from "./stubs/api-notices";
import ErrorBoundary from "./stubs/components-errorboundary";
import * as DataStore from "./stubs/api-datastore";
import { __resetClipboard } from "./stubs/utils-clipboard";
import { confirmAccount } from "./helpers/modals";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import {
    __resetWebpackCommon, __stubRest, __stubSetCurrentUser, __stubSetSelectedChannel, FluxDispatcher, OAuth2AuthorizeModal, openedModals, restCalls, shownToasts
} from "./stubs/webpack-common";

/**
 * ACCOUNT LINKING (0.2.8), end to end through the renderer.
 *
 *   - the relay says linked:false: the Link bar, and nothing translates;
 *   - Link opens Discord's Authorize window; its code goes to the relay
 *     (relayLink), whose answer is taken in like a status answer;
 *   - Cancel sends nothing; every failure has its own sentence;
 *   - Subline follows the signed-in Discord account: its own install id, its
 *     own stored answer, its own saved code.
 */

const CHANNEL = "c1";
const HOUR = 60 * 60_000;
const msg = (id: string, content: string) => ({ id, channel_id: CHANNEL, content, author: { id: "u1", username: "ana" } });

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}
async function settle() {
    await vi.advanceTimersByTimeAsync(21_000);
    await flush();
}

const calls = () => native.translateBatch.mock.calls;

/** A v3 /v1/status answer (what native.relayStatus / relayLink hand the renderer). */
function v3(fields: { automatic: boolean; ai?: boolean; linked: boolean; code?: string; }) {
    return {
        ok: true, plan: "", used: 0, cap: 0,
        automatic: fields.automatic, ai: fields.ai === true, linked: fields.linked,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR,
        token: "t.s",
        ...(fields.code !== undefined ? { code: fields.code } : {})
    };
}

function answerGoogle() {
    native.translateBatch.mockImplementation(async (_engine: string, _k: string, payload: string): Promise<NativeResponse> => {
        const p = JSON.parse(payload);
        return { ok: true, results: p.messages.map((m: { id: string; }) => ({ id: m.id, lang: "es", text: "hello there", skip: false })) };
    });
}

const linkBars = () => shownNotices.filter(n => n.message === LINK_COPY.notice);
const activationNotices = () => shownNotices.filter(n => n.message === UPGRADE_COPY.activateNotice);
const failures = () => shownToasts.filter(t => t.variant === "critical").map(t => t.text);

/** Render the modal opened last. The Authorize window comes inside its ErrorBoundary: `el` is the window, `guard` the boundary. */
function lastModal() {
    const renderFn = openedModals[openedModals.length - 1]!;
    const onClose = vi.fn();
    const top = renderFn({ transitionState: 1, onClose });
    if (top?.type === ErrorBoundary) return { el: top.children[0], guard: top, onClose };
    return { el: top, guard: null as any, onClose };
}

/**
 * Press Link on the bar; returns Discord's Authorize window as opened. With a
 * code saved here (a plan the link would bind), the account confirm comes
 * first (0.2.8): it is pressed, and it must name the signed-in account.
 */
function pressLink() {
    linkBars()[0]!.onOkClick();
    if (settings.store.sublineCode !== "") confirmAccount("ana");
    const { el } = lastModal();
    expect(el.type).toBe(OAuth2AuthorizeModal);
    return el.props;
}

const AUTHORIZED = `${LINK_REDIRECT_URI}?code=discordcode123`;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 13, 12, 0, 0)));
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
    __stubSetSelectedChannel(CHANNEL);
    __stubSetCurrentUser({ id: "111111111111111111", username: "ana" });
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
});

/**
 * This computer's install id from before, bound to ana by her confirmed link
 * (account.ts rule 2), as on every computer that linked on it. Without the
 * binding, a status answer that says linked binds nobody (rule 3).
 */
function linkedHereBefore() {
    settings.store.installId = "fedcba9876543210fedcba9876543210";
    settings.store.installBinding = { account: accountKeyFor("111111111111111111"), id: "fedcba9876543210fedcba9876543210" };
}

/** Start as an install whose Discord account is not linked (the relay says so). */
async function startUnlinked() {
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
    await plugin.start!();
    await flush();
}

// ---------------------------------------------------------------------------
describe("not linked", () => {
    it("shows the Link bar (not the Activate notice) and translates nothing", async () => {
        await startUnlinked();
        expect(linkBars()).toHaveLength(1);
        expect(linkBars()[0]!.buttonText).toBe("Link");
        expect(activationNotices()).toHaveLength(0);
        expect(linkState()).toBe("unlinked");
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls()).toHaveLength(0);
    });

    it("an install whose ✦ was on loses nothing offline (decision 16), and the Link bar comes only from the relay", async () => {
        DataStore.setEntitlementForTest({ automatic: false, ai: true, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("ai");
        expect(linkBars()).toHaveLength(0);
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls().length).toBeGreaterThan(0);
    });

    it("Buy and Enter a code both lead to Link first", async () => {
        await startUnlinked();
        const modals = openedModals.length;
        // Every Activate link while not linked opens the Authorize window.
        const { openUpgrade, openCodeEntryFromSettings } = await import("../upgradeBridge");
        openUpgrade();
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
        openCodeEntryFromSettings();
        expect(lastModal().el.type).toBe(OAuth2AuthorizeModal);
        expect(openedModals.length).toBe(modals + 2);
        expect(native.relayCheckout).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
describe("Link", () => {
    it("opens Discord's Authorize window exactly as specified", async () => {
        await startUnlinked();
        const props = pressLink();
        expect(props.scopes).toEqual(["identify"]);
        expect(props.responseType).toBe("code");
        expect(props.redirectUri).toBe("https://relay.subline.page/v1/link/callback");
        expect(props.permissions).toBe(0n);
        expect(props.clientId).toBe(DISCORD_CLIENT_ID);
        expect(props.clientId).toBe("1559269900269260991");
        expect(props.cancelCompletesFlow).toBe(false);
    });

    it("sends the code to the relay with this install's credential, and an account with a plan translates at once", async () => {
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: true, ai: true, linked: true, code: "slp_acct" }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, ai: true, linked: true, code: "slp_acct" }));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        const [credential, install, code, expect_] = native.relayLink.mock.calls[0]!;
        expect(install).toMatch(/^free_[0-9a-f]{32}$/);
        expect(credential).toBe(install);
        expect(code).toBe("discordcode123");
        // 0.2.8: the signed-in account's id goes with it (expect), for the
        // relay to compare with the account Discord authorized; never the name.
        expect(expect_).toBe("111111111111111111");
        expect(native.relayLink.mock.calls[0]).toHaveLength(4);
        expect(JSON.stringify(native.relayLink.mock.calls[0])).not.toContain("ana");
        expect(linkState()).toBe("linked");
        expect(entitlementLevel()).toBe("ai");
        expect(settings.store.sublineCode).toBe("slp_acct");
        expect(linkBars()).toHaveLength(0);
        expect(shownToasts.map(t => t.text)).toContain("Linked to @ana.");
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls().length).toBeGreaterThan(0);
    });

    it("linked with nothing on the account: the plan panel (Enter a code, monthly or yearly)", async () => {
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: false, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(linkBars()).toHaveLength(0);
        expect(activationNotices()).toHaveLength(1);
        const { el } = lastModal();
        expect(el.props.title).toBe("AI translation");
        expect(el.props.actions.map((a: any) => a.text)).toEqual(["Enter a code", "$1.99 a month", "$9.99 a year · Save 58%", "$19.99 once, for good"]);
    });

    it("a link answer that first names the saved code dead still links: the plan works at once, the code waits for its second strike", async () => {
        // The saved AI code lapsed while Discord was closed; the account still
        // has Automatic. The not-linked answer never names a dead code, so the
        // link answer is the first dead sighting.
        settings.store.sublineCode = "slp_ai_lapsed";
        await startUnlinked();
        const linked = { ...v3({ automatic: true, ai: true, linked: true, code: "slp_auto" }), deadCode: "slp_ai_lapsed" };
        native.relayLink.mockResolvedValue(linked);
        native.relayStatus.mockResolvedValue(linked);
        const modals = openedModals.length;
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(linkState()).toBe("linked");
        expect(entitlementLevel()).toBe("ai");
        expect(linkBars()).toHaveLength(0);
        // The account confirm (a code is saved here, 0.2.8) and the Authorize
        // window: no second Authorize window and no Activate panel.
        expect(openedModals.length).toBe(modals + 2);
        // One dead answer is not enough to drop the code (a relay storage lag).
        expect(settings.store.sublineCode).toBe("slp_ai_lapsed");
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls().length).toBeGreaterThan(0);
    });

    for (const [refusal, copy] of [["code_on_other_account", UPGRADE_COPY.codeOnOtherAccount], ["code_in_use", UPGRADE_COPY.codeInUse]] as const) {
        it(`a link that leaves the saved code out (${refusal}) drops it and says why, so Buy never sends it`, async () => {
            // A friend typed the owner's key on 0.2.5; the key is not this account's now.
            settings.store.sublineCode = "slp_owners";
            await startUnlinked();
            native.relayLink.mockResolvedValue({ ...v3({ automatic: false, linked: true }), codeRefused: refusal });
            native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
            pressLink().callback({ location: AUTHORIZED });
            await flush();
            expect(linkState()).toBe("linked");
            expect(settings.store.sublineCode).toBe("");
            expect(failures()).toContain(copy);
            // The plan panel follows; Subscribe sends this install, never the refused code.
            const { el } = lastModal();
            expect(el.props.title).toBe("AI translation");
            native.relayCheckout.mockResolvedValue({ ok: false, error: "relay checkout: HTTP 503", errorCode: "unavailable", status: 503 });
            el.props.actions.find((a: any) => a.text === "$1.99 a month").onClick();
            confirmAccount("ana");
            await flush();
            expect(native.relayCheckout).toHaveBeenCalled();
            expect(JSON.stringify(native.relayCheckout.mock.calls)).not.toContain("slp_owners");
        });
    }

    it("a Discord update that hides the Authorize window from Vencord: Link records an error code and links in the browser instead", async () => {
        await startUnlinked();
        const { __stubOAuthModalMissing } = await import("./stubs/webpack-common");
        const { recentErrorCodes } = await import("../recentErrors");
        __stubOAuthModalMissing();
        native.relayLinkPoll.mockResolvedValue({ ok: true, waiting: "pending" });
        const modals = openedModals.length;
        linkBars()[0]!.onOkClick();
        await flush();
        // No empty window; the browser's authorize page instead (0.2.8, "Authorize fallback").
        expect(openedModals.length).toBe(modals);
        expect(recentErrorCodes().map(e => e.code)).toContain("link-window");
        expect(native.relayLinkPoll).toHaveBeenCalled();
        expect(native.openExternal).toHaveBeenCalledTimes(1);
        expect(String(native.openExternal.mock.calls[0]![0])).toMatch(/^https:\/\/discord\.com\/oauth2\/authorize\?/);
        expect(shownToasts.map(t => t.text)).toContain("Finish in your browser. Subline waits for 5 minutes.");
    });

    it("a link answer without codeRefused keeps the saved code", async () => {
        settings.store.sublineCode = "slp_mine";
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(settings.store.sublineCode).toBe("slp_mine");
        expect(failures()).toEqual([]);
    });

    it("Cancel sends nothing and the bar stays", async () => {
        await startUnlinked();
        const props = pressLink();
        // Discord (2026-10) ignores cancelCompletesFlow and calls back on
        // Cancel with canceled: true and error=access_denied. Nothing is said.
        props.callback({ canceled: true, location: `${LINK_REDIRECT_URI}?error=access_denied` });
        await flush();
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(failures()).toEqual([]);
        expect(linkBars()).toHaveLength(1);
    });

    it("an answer without a code is refused before anything is sent", async () => {
        await startUnlinked();
        pressLink().callback({ location: `${LINK_REDIRECT_URI}?error=server_error` });
        await flush();
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(failures()).toEqual([LINK_COPY.refused]);
        expect(linkBars()).toHaveLength(1);
    });

    const errors: [string, unknown, string][] = [
        ["bad_code", { ok: false, error: "relay link: HTTP 400", errorCode: "bad_code" }, "Discord could not confirm your account. Try again."],
        ["discord_refused", { ok: false, error: "relay link: HTTP 401", errorCode: "discord_refused" }, "Discord could not confirm your account. Try again."],
        ["discord_unreachable", { ok: false, error: "relay link: HTTP 502", errorCode: "discord_unreachable" }, "Subline could not reach its server. Try again."],
        ["unavailable", { ok: false, error: "relay link: HTTP 503", errorCode: "unavailable" }, "Subline could not reach its server. Try again."],
        ["rate_limited", { ok: false, error: "relay link: HTTP 429", errorCode: "rate_limited" }, "Too many tries. Try again in an hour."],
        ["no answer", { ok: false, error: "relay link: fetch failed" }, "Subline could not reach its server. Try again."]
    ];
    for (const [name, res, copy] of errors) {
        it(`says "${copy}" for ${name}, and the bar stays`, async () => {
            await startUnlinked();
            native.relayLink.mockResolvedValue(res);
            pressLink().callback({ location: AUTHORIZED });
            await flush();
            expect(failures()).toEqual([copy]);
            expect(linkState()).toBe("unlinked");
            expect(linkBars()).toHaveLength(1);
        });
    }

    it("a failed IPC call is unreachable, never a crash", async () => {
        await startUnlinked();
        native.relayLink.mockRejectedValue(new Error("ipc"));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        expect(failures()).toEqual([LINK_COPY.unreachable]);
    });

    it("a link answer that arrives after an account switch is not applied to the new account", async () => {
        await startUnlinked();
        let release!: (v: unknown) => void;
        native.relayLink.mockReturnValue(new Promise(r => { release = r; }));
        pressLink().callback({ location: AUTHORIZED });
        await flush();
        __stubSetCurrentUser({ id: "222222222222222222", username: "bo" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: "222222222222222222" } });
        await flush();
        release(v3({ automatic: true, linked: true, code: "slp_ana" }));
        await flush();
        expect(settings.store.sublineCode).toBe("");
        expect(entitlementLevel()).toBe("none");
    });
});

// ---------------------------------------------------------------------------
describe("refusals that need a link", () => {
    it("translate answering 402 not_linked asks the relay again, and the Link bar follows", async () => {
        linkedHereBefore();
        // A good answer first, so no status retry is pending: only the refusal can ask again.
        native.relayStatus.mockResolvedValue(v3({ automatic: true, ai: true, linked: true }));
        settings.store.engine = "relay";
        settings.store.sublineCode = "slp_old";
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("ai");
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 402", errorCode: "not_linked" });
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
        const asked = native.relayStatus.mock.calls.length;
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal amigo mio") });
        await settle();
        expect(native.relayStatus.mock.calls.length).toBeGreaterThan(asked);
        expect(linkBars()).toHaveLength(1);
    });

    it("translate answering 409 code_on_other_account asks the relay again, and the code comes off this account", async () => {
        linkedHereBefore();
        // The code's plan was linked to another Discord account after this
        // install's last status: only the translate refusal can notice it.
        native.relayStatus.mockResolvedValue(v3({ automatic: true, ai: true, linked: true }));
        settings.store.engine = "relay";
        settings.store.sublineCode = "slp_theirs";
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("ai");
        native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 409", errorCode: "code_on_other_account" });
        native.relayStatus.mockImplementation(async (credential: string) => credential === "slp_theirs"
            ? { ok: false, error: "relay: HTTP 409", errorCode: "code_on_other_account" }
            : v3({ automatic: false, linked: true }));
        const asked = native.relayStatus.mock.calls.length;
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal amigo mio") });
        await settle();
        expect(native.translateBatch).toHaveBeenCalled();
        expect(native.relayStatus.mock.calls.length).toBeGreaterThan(asked);
        expect(settings.store.sublineCode).toBe("");
    });

    it("a saved code on another Discord account is taken off this one (not as cleared by hand), with its sentence", async () => {
        DataStore.clearEntitlementForTest();
        settings.store.sublineCode = "slp_theirs";
        native.relayStatus.mockImplementation(async (credential: string) => credential === "slp_theirs"
            ? { ok: false, error: "relay: HTTP 409", errorCode: "code_on_other_account" }
            : v3({ automatic: false, linked: true }));
        await plugin.start!();
        await flush();
        expect(failures()).toContain("This code belongs to another Discord account. Write to support.");
        expect(settings.store.sublineCode).toBe("");
        expect(settings.store.clearedPurchaseCode).toBe("");
        // Asked again for this install alone.
        const last = native.relayStatus.mock.calls.at(-1)!;
        expect(last[0]).toMatch(/^free_[0-9a-f]{32}$/);
    });

    it("checkout answering 403 not_linked opens nothing and says link first", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        native.relayCheckout.mockResolvedValue({ ok: false, error: "relay checkout: HTTP 403", errorCode: "not_linked" });
        await plugin.start!();
        await flush();
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[1].onClick();   // Buy for $4.99
        confirmAccount("ana");
        await flush();
        expect(native.openExternal).not.toHaveBeenCalled();
        expect(failures()).toContain("Link your Discord account first.");
    });

    describe("in a browser (the add-on: a web transport, no desktop helpers)", () => {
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

        it("Buy opens the checkout tab at the click, then sends it to the checkout", async () => {
            const win: any = { opener: {}, location: { href: "about:blank" }, close: vi.fn() };
            const open = vi.fn(() => win);
            (globalThis as any).open = open;
            DataStore.clearEntitlementForTest();
            native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
            native.relayCheckout.mockResolvedValue({ ok: true, url: "https://checkout.dodopayments.com/session/cks_web" });
            await plugin.start!();
            await flush();
            activationNotices()[0]!.onOkClick();
            lastModal().el.props.actions[1].onClick();   // Buy for $4.99
            // 0.2.8: the account confirm first; the tab opens at its "Yes" click.
            expect(open).not.toHaveBeenCalled();
            confirmAccount("ana");
            expect(open).toHaveBeenCalledWith("about:blank", "_blank");
            await flush();
            expect(win.location.href).toBe("https://checkout.dodopayments.com/session/cks_web");
            expect(native.openExternal).not.toHaveBeenCalled();
        });

        it("the add-on updated under this tab: a notice asks for a reload, and its button reloads", async () => {
            let gone: (() => void) | null = null;
            (globalThis as any).__sublineWebTransport = { ...(helpers as any).VcTranslate, onAddonGone: (fn: () => void) => { gone = fn; return () => { gone = null; }; } };
            const reload = vi.fn();
            const location = (globalThis as any).location;
            (globalThis as any).location = { reload };
            try {
                native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
                await plugin.start!();
                await flush();
                expect(shownNotices.filter(n => n.message === ADDON_RELOAD_COPY.notice)).toHaveLength(0);
                gone!();
                const notice = shownNotices.filter(n => n.message === ADDON_RELOAD_COPY.notice);
                expect(notice).toHaveLength(1);
                expect(notice[0]!.buttonText).toBe(ADDON_RELOAD_COPY.button);
                notice[0]!.onOkClick();
                expect(reload).toHaveBeenCalledTimes(1);
                plugin.stop!();
                expect(gone).toBeNull();
            } finally {
                (globalThis as any).location = location;
            }
        });

        it("a blocked checkout tab says so and asks nothing", async () => {
            (globalThis as any).open = vi.fn(() => null);
            DataStore.clearEntitlementForTest();
            native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
            await plugin.start!();
            await flush();
            activationNotices()[0]!.onOkClick();
            lastModal().el.props.actions[1].onClick();
            confirmAccount("ana");
            await flush();
            expect(native.relayCheckout).not.toHaveBeenCalled();
            expect(failures()).toContain("Your browser blocked the checkout window. Allow pop-ups for discord.com, then try again.");
            expect(settings.store.sublineCode).toBe("");
        });
    });

    async function enterCode(typed: string) {
        activationNotices()[0]!.onOkClick();
        lastModal().el.props.actions[0].onClick();   // Enter a code
        confirmAccount("ana");
        const { el, onClose } = lastModal();
        const input = el.children.flat().find((c: any) => c?.type === "input");
        input.props.onChange({ target: { value: typed } });
        el.props.actions[0].onClick();
        await flush();
        return { onClose };
    }

    const redeemCases: [string, string][] = [
        ["account_too_new", "This code needs a Discord account older than 30 days."],
        ["code_on_other_account", "This code belongs to another Discord account. Write to support."],
        ["code_in_use", "This code is in use on another computer. Link Subline on that computer first."],
        ["not_linked", "Link your Discord account first."]
    ];
    for (const [errorCode, copy] of redeemCases) {
        it(`a promo code refused with ${errorCode} says "${copy}" and saves nothing`, async () => {
            DataStore.clearEntitlementForTest();
            native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
            await plugin.start!();
            await flush();
            native.relayRedeem.mockResolvedValue({ ok: false, error: "relay redeem: HTTP 4xx", errorCode });
            const { onClose } = await enterCode("SERVER1");
            expect(failures()).toEqual([copy]);
            expect(onClose).not.toHaveBeenCalled();
            expect(settings.store.sublineCode).toBe("");
        });
    }

    it("a typed key on another Discord account says so and saves nothing", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        await plugin.start!();
        await flush();
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: HTTP 409", errorCode: "code_on_other_account" });
        await enterCode("abcd-1234-efgh-5678");
        expect(failures()).toEqual(["This code belongs to another Discord account. Write to support."]);
        expect(settings.store.sublineCode).toBe("");
    });

    it("a typed key that another computer holds says so and saves nothing", async () => {
        DataStore.clearEntitlementForTest();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: true }));
        await plugin.start!();
        await flush();
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: HTTP 409", errorCode: "code_in_use" });
        await enterCode("abcd-1234-efgh-5678");
        expect(failures()).toEqual(["This code is in use on another computer. Link Subline on that computer first."]);
        expect(settings.store.sublineCode).toBe("");
    });

    it("a saved code another computer holds is taken off this one, with its sentence, and asked again without it", async () => {
        DataStore.clearEntitlementForTest();
        settings.store.sublineCode = "slp_shared";
        native.relayStatus.mockImplementation(async (credential: string) => credential === "slp_shared"
            ? { ok: false, error: "relay: HTTP 409", errorCode: "code_in_use" }
            : v3({ automatic: false, linked: true }));
        await plugin.start!();
        await flush();
        expect(failures()).toContain("This code is in use on another computer. Link Subline on that computer first.");
        expect(settings.store.sublineCode).toBe("");
        expect(settings.store.clearedPurchaseCode).toBe("");
        expect(native.relayStatus.mock.calls.at(-1)![0]).toMatch(/^free_[0-9a-f]{32}$/);
    });
});

// ---------------------------------------------------------------------------
describe("two Discord accounts on one computer (0.2.8: no takeover)", () => {
    const A = { id: "111111111111111111", username: "ana" };
    const B = { id: "222222222222222222", username: "bo" };
    const OLD = "0123456789abcdef0123456789abcdef";
    const OLD_BEARER = `free_${OLD}`;
    const switchTo = async (user: { id: string; username: string; }) => {
        __stubSetCurrentUser(user);
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: user.id } });
        await flush();
    };
    const bearers = () => native.relayStatus.mock.calls.map(c => c[1] as string);
    const mustLinkBars = () => shownNotices.filter(n => n.message === LINK_COPY.mustLinkNotice);
    const elsewhereNotices = (name: string) => shownNotices.filter(n => n.message === `Your Subline plan is on @${name} on this computer. Switch to that account, or link this one if it has its own plan.`);
    /** A plan from before on the installer's id (a prior payer): it works, and the relay asks for a link. */
    const priorPlan = () => ({ ...v3({ automatic: true, linked: false }), mustLink: true });

    /** The relay as 0.2.8 answers: the installer's id is a prior payer until linked; any other id is new. */
    function relayWithPriorPlan(linkedTo: { value: string | null; }) {
        native.relayStatus.mockImplementation(async (_c: string, install: string) => {
            if (install !== OLD_BEARER) return v3({ automatic: false, linked: false });
            return linkedTo.value !== null ? v3({ automatic: true, linked: true }) : priorPlan();
        });
    }

    it("the alt signed in first: the plan from before keeps working on BOTH accounts, with the Link bar, and nothing binds", async () => {
        settings.store.installId = OLD;
        __stubSetCurrentUser(B);
        DataStore.clearEntitlementForTest();
        relayWithPriorPlan({ value: null });
        await plugin.start!();
        await flush();
        expect(bearers().at(-1)).toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("automatic");
        expect(mustLinkBars()).toHaveLength(1);
        expect(linkBars()).toHaveLength(0);
        // 0.2.9: the plan from before is kept as it is. An Automatic plan with
        // ✦ off translates nothing by itself (no Google any more): ⚡ only.
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls()).toHaveLength(0);
        // Signing in bound nothing: no binding, and no link was sent (never silently).
        expect(settings.store.installBinding).toBe("");
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(restCalls).toHaveLength(0);

        await switchTo(A);
        // The same id for A: the plan from before works here too, with the same bar.
        expect(bearers().at(-1)).toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("automatic");
        expect(mustLinkBars()).toHaveLength(1);
        expect(settings.store.installBinding).toBe("");
    });

    it("the bar's Link names the signed-in account first; \"Use another account\" stores nothing and opens nothing", async () => {
        settings.store.installId = OLD;
        __stubSetCurrentUser(B);
        relayWithPriorPlan({ value: null });
        await plugin.start!();
        await flush();
        const modals = openedModals.length;
        mustLinkBars()[0]!.onOkClick();
        const { el } = lastModal();
        expect(el.props.title).toBe("This plan will belong to @bo");
        expect(el.props.actions.map((a: any) => a.text)).toEqual(["Use another account", "Yes, use @bo"]);
        el.props.actions[0].onClick();
        const help = lastModal().el;
        expect(help.props.title).toBe("Use another account");
        expect(JSON.stringify(help)).toContain("Switch to that account in Discord (click your avatar, bottom left), then open Subline's Settings.");
        // No Authorize window, no link, no binding.
        expect(openedModals.length).toBe(modals + 2);
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(settings.store.installBinding).toBe("");
        expect(entitlementLevel()).toBe("automatic");
    });

    it("a confirmed Link binds the plan to that account; the other account gets its own id and is told where the plan is", async () => {
        settings.store.installId = OLD;
        DataStore.clearEntitlementForTest();
        const linkedTo = { value: null as string | null };
        relayWithPriorPlan(linkedTo);
        await plugin.start!();   // as ana
        await flush();
        mustLinkBars()[0]!.onOkClick();
        confirmAccount("ana");
        const authorize = lastModal().el;
        expect(authorize.type).toBe(OAuth2AuthorizeModal);
        native.relayLink.mockImplementation(async () => { linkedTo.value = A.id; return v3({ automatic: true, linked: true }); });
        authorize.props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink.mock.calls[0]![1]).toBe(OLD_BEARER);
        expect(native.relayLink.mock.calls[0]![3]).toBe(A.id);
        expect(linkState()).toBe("linked");
        expect(mustLinkBars()).toHaveLength(0);
        // The installer's id is ana's now, in settings.json and in the book.
        expect(settings.store.installBinding).toEqual({ account: accountKeyFor(A.id), id: OLD });

        await switchTo(B);
        // bo: an id of its own, its own (empty) answer, and where the plan is. No Link bar pushed, no Buy.
        const bInstall = bearers().at(-1)!;
        expect(bInstall).toMatch(/^free_[0-9a-f]{32}$/);
        expect(bInstall).not.toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("none");
        expect(elsewhereNotices("ana")).toHaveLength(1);
        expect(linkBars()).toHaveLength(0);
        expect(activationNotices()).toHaveLength(0);
        // The name is local: nothing about ana went to the relay for bo.
        expect(JSON.stringify(native.relayStatus.mock.calls.filter(c => c[1] === bInstall))).not.toContain("ana");
        expect(await DataStore.get(`${ENTITLEMENT_KEY}:${accountKeyFor(B.id)}`)).toMatchObject({ automatic: false });
        native.translateBatch.mockClear();
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("1", "hola que tal") });
        await settle();
        expect(calls()).toHaveLength(0);

        await switchTo(A);
        expect(bearers().at(-1)).toBe(OLD_BEARER);
        expect(entitlementLevel()).toBe("automatic");
        await switchTo(B);
        // The same own id each time.
        expect(bearers().at(-1)).toBe(bInstall);
    });

    it("a reconnect as the same account changes nothing and asks nothing extra", async () => {
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        __stubSetCurrentUser(A);
        await plugin.start!();
        await flush();
        const asked = native.relayStatus.mock.calls.length;
        const writes = DataStore.writes.length;
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: A.id } });
        await flush();
        expect(native.relayStatus.mock.calls.length).toBe(asked);
        expect(DataStore.writes.length).toBe(writes);
    });

    it("once bound, clearing the code by hand stays that install's choice, and a switch is not a clear", async () => {
        settings.store.installId = OLD;
        settings.store.installBinding = { account: accountKeyFor(A.id), id: OLD };
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        settings.store.sublineCode = "slp_ana";
        __stubSetCurrentUser(A);
        await plugin.start!();
        await flush();
        await switchTo(B);
        // The swap emptied the field: not a clear by hand.
        expect(settings.store.sublineCode).toBe("");
        expect(settings.store.clearedPurchaseCode).toBe("");
        await switchTo(A);
        expect(settings.store.sublineCode).toBe("slp_ana");
        settings.store.sublineCode = "";
        await flush();
        expect(settings.store.clearedPurchaseCode).toBe("slp_ana");
        await switchTo(B);
        expect(settings.store.clearedPurchaseCode).toBe("");
        await switchTo(A);
        expect(settings.store.clearedPurchaseCode).toBe("slp_ana");
    });

    it("while unbound, a switch moves no code: both accounts share the installer's id and its code", async () => {
        settings.store.installId = OLD;
        settings.store.sublineCode = "slp_before";
        relayWithPriorPlan({ value: null });
        __stubSetCurrentUser(A);
        await plugin.start!();
        await flush();
        await switchTo(B);
        expect(settings.store.sublineCode).toBe("slp_before");
        expect(native.relayStatus.mock.calls.at(-1)![0]).toBe("slp_before");
        expect(settings.store.clearedPurchaseCode).toBe("");
    });

    it("Discord not knowing the user at start: nothing is asked until CONNECTION_OPEN says who it is", async () => {
        linkedHereBefore();
        __stubSetCurrentUser(undefined);
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        await plugin.start!();
        await flush();
        expect(native.relayStatus).not.toHaveBeenCalled();
        __stubSetCurrentUser(A);
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: A.id } });
        await flush();
        expect(native.relayStatus).toHaveBeenCalled();
        expect(entitlementLevel()).toBe("automatic");
    });

    it("once bound, the stored answer is never another account's while a switch reads its own", async () => {
        settings.store.installId = OLD;
        settings.store.installBinding = { account: accountKeyFor(A.id), id: OLD };
        DataStore.setEntitlementForTest({ automatic: true, ai: true, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
        native.relayStatus.mockResolvedValue({ ok: false, error: "relay: fetch failed" });
        __stubSetCurrentUser(A);
        await plugin.start!();
        await flush();
        expect(entitlementLevel()).toBe("ai");
        // B offline: nothing of A's carries over.
        await switchTo(B);
        expect(entitlementLevel()).toBe("none");
    });
});

// ---------------------------------------------------------------------------
describe("the Link bar comes back while the account is not linked", () => {
    /** Press Link on the bar the way Discord does: the press also takes the notice down. */
    function pressLinkAndDismiss() {
        linkBars()[0]!.onOkClick();
        popNotice();
        expect(linkBars()).toHaveLength(0);
        return lastModal();
    }

    it("Discord takes the bar down at the press; Cancel (any close) puts it back, and nothing is sent", async () => {
        await startUnlinked();
        const { el, onClose } = pressLinkAndDismiss();
        el.props.onClose();
        await flush();
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(linkBars()).toHaveLength(1);
        expect(native.relayLink).not.toHaveBeenCalled();
    });

    it("a close while the bar is still up never stacks a second bar", async () => {
        await startUnlinked();
        linkBars()[0]!.onOkClick();
        lastModal().el.props.onClose();
        await flush();
        expect(linkBars()).toHaveLength(1);
    });

    it("closed with its X, then Link from Settings and Cancel: the bar is back", async () => {
        await startUnlinked();
        userDismiss();
        expect(linkBars()).toHaveLength(0);
        const { openCodeEntryFromSettings } = await import("../upgradeBridge");
        openCodeEntryFromSettings();
        lastModal().el.props.onClose();
        await flush();
        expect(linkBars()).toHaveLength(1);
    });

    it("Authorize, then the relay refuses: the bar is back after Discord took it down", async () => {
        await startUnlinked();
        native.relayLink.mockResolvedValue({ ok: false, error: "relay link: HTTP 401", errorCode: "discord_refused" });
        const { el } = pressLinkAndDismiss();
        el.props.callback({ location: AUTHORIZED });
        el.props.onClose();
        await flush();
        expect(failures()).toEqual([LINK_COPY.refused]);
        expect(linkBars()).toHaveLength(1);
    });

    it("Authorize, then the window closes before the relay answers: no bar while it works, the bar if it then fails", async () => {
        await startUnlinked();
        let answer!: (v: unknown) => void;
        native.relayLink.mockReturnValue(new Promise(r => { answer = r; }));
        const { el } = pressLinkAndDismiss();
        el.props.callback({ location: AUTHORIZED });
        el.props.onClose();
        await flush();
        expect(linkBars()).toHaveLength(0);
        answer({ ok: false, error: "relay link: fetch failed" });
        await flush();
        expect(linkBars()).toHaveLength(1);
    });

    it("Authorize and linked: closing the window leaves no bar", async () => {
        await startUnlinked();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        native.relayStatus.mockResolvedValue(v3({ automatic: true, linked: true }));
        const { el } = pressLinkAndDismiss();
        el.props.callback({ location: AUTHORIZED });
        el.props.onClose();
        await flush();
        expect(linkState()).toBe("linked");
        expect(linkBars()).toHaveLength(0);
    });
});

describe("a crash inside Discord's Authorize window", () => {
    it("never takes Discord down: the window closes, an error code, and the browser takes over; the bar is back when it gives up", async () => {
        await startUnlinked();
        const { closedModals } = await import("./stubs/webpack-common");
        const { recentErrorCodes } = await import("../recentErrors");
        native.relayLinkPoll.mockResolvedValue({ ok: false, error: "relay link poll: HTTP 410 state_expired", errorCode: "state_expired", status: 410 });
        linkBars()[0]!.onOkClick();
        popNotice();
        const { guard } = lastModal();
        expect(guard).not.toBeNull();
        guard.props.onError({ error: new Error("Cannot read properties of undefined"), errorInfo: { componentStack: "\n    at OAuth2Authorize" } });
        await flush();
        expect(closedModals).toHaveLength(1);
        expect(recentErrorCodes().map(e => e.code)).toContain("link-crash");
        // 0.2.8: the browser fallback, which here ends at once (state_expired).
        expect(native.relayLinkPoll).toHaveBeenCalledTimes(1);
        expect(failures()).toEqual([FALLBACK_COPY.expired]);
        expect(linkBars()).toHaveLength(1);
        expect(native.relayLink).not.toHaveBeenCalled();
    });
});

describe("linking by itself: the account already approved Subline elsewhere", () => {
    const SILENT = `${LINK_REDIRECT_URI}?code=silentcode42`;
    /** Discord says this account approved Subline before, and approves again with no window. */
    const approvedBefore = () => __stubRest(async call => call.method === "get"
        ? { body: { authorized: true } }
        : { body: { location: SILENT } });
    const posts = () => restCalls.filter(c => c.method === "post");

    it("a second computer links with no window and no click: the code goes to the relay, the plan works, no bar", async () => {
        approvedBefore();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        await startUnlinked();
        expect(posts()).toHaveLength(1);
        expect(posts()[0]!.body).toEqual({ authorize: true, permissions: "0" });
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(native.relayLink.mock.calls[0]![2]).toBe("silentcode42");
        expect(openedModals).toHaveLength(0);
        expect(linkBars()).toHaveLength(0);
        expect(entitlementLevel()).toBe("automatic");
        expect(shownToasts.map(t => t.text)).toContain("Linked to @ana.");
    });

    it("an account that never approved Subline: no approval is sent, and the Link bar shows", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: false } } : { body: { location: SILENT } });
        await startUnlinked();
        expect(posts()).toHaveLength(0);
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(linkBars()).toHaveLength(1);
    });

    it("Discord answering without the field: no approval, the Link bar", async () => {
        __stubRest(async call => call.method === "get" ? { body: {} } : { body: { location: SILENT } });
        await startUnlinked();
        expect(posts()).toHaveLength(0);
        expect(linkBars()).toHaveLength(1);
    });

    it("asking Discord fails or never answers: the Link bar", async () => {
        __stubRest(async () => { throw new Error("offline"); });
        await startUnlinked();
        expect(linkBars()).toHaveLength(1);
        plugin.stop!();
        __resetNotices();
        restCalls.length = 0;
        __stubRest(() => new Promise(() => { }));
        await startUnlinked();
        expect(linkBars()).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(8_000);
        await flush();
        expect(linkBars()).toHaveLength(1);
    });

    it("an approval that is not for the relay callback sends nothing to the relay, and the bar shows", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location: "https://evil.example/v1/link/callback?code=abc" } });
        await startUnlinked();
        expect(native.relayLink).not.toHaveBeenCalled();
        expect(linkBars()).toHaveLength(1);
    });

    it("the relay refusing the silent code: the Link bar, as for a pressed Link", async () => {
        approvedBefore();
        native.relayLink.mockResolvedValue({ ok: false, error: "relay link: HTTP 401", errorCode: "discord_refused" });
        await startUnlinked();
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(linkBars()).toHaveLength(1);
    });

    it("one try per account per session: a failed try is not repeated, and Link by hand still works", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: false } } : { body: { location: SILENT } });
        await startUnlinked();
        const asked = restCalls.length;
        // The relay says not linked again (another status answer): no second try.
        await settle();
        native.relayStatus.mockResolvedValue(v3({ automatic: false, linked: false }));
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: "111111111111111111" } });
        await flush();
        expect(restCalls.length).toBe(asked);
        // Link by hand opens the Authorize window as before.
        const props = pressLink();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        props.callback({ location: AUTHORIZED });
        await flush();
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(native.relayLink.mock.calls[0]![2]).toBe("discordcode123");
    });

    it("an account switch gets its own try", async () => {
        __stubRest(async call => call.method === "get" ? { body: { authorized: false } } : { body: { location: SILENT } });
        await startUnlinked();
        expect(restCalls.filter(c => c.method === "get")).toHaveLength(1);
        approvedBefore();
        native.relayLink.mockResolvedValue(v3({ automatic: true, linked: true }));
        __stubSetCurrentUser({ id: "222222222222222222", username: "bo" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: "222222222222222222" } });
        await flush();
        await flush();
        expect(restCalls.filter(c => c.method === "get")).toHaveLength(2);
        expect(native.relayLink).toHaveBeenCalledTimes(1);
        expect(shownToasts.map(t => t.text)).toContain("Linked to @bo.");
    });
});
