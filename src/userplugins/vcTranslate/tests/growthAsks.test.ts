import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same hoisted native stand-in as planUx.test.ts: index.tsx reads it at import.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayEvent = vi.fn().mockResolvedValue(true);
    const relaySendFeedback = vi.fn();
    const copyImagePng = vi.fn().mockResolvedValue(true);
    const openExternal = vi.fn();
    const helpers = { translateBatch, readStagedBuildId, relayStatus, relayEvent, relaySendFeedback, copyImagePng };
    (globalThis as any).VencordNative = { pluginHelpers: { VcTranslate: helpers }, native: { openExternal } };
    return { ...helpers, openExternal, helpers };
});

import plugin, { messageContextMenu, SHARE_MENU_ITEM_ID, UPDATE_PANEL_KEY } from "../index";
import { accountKeyFor } from "../account";
import { __resetEntitlement } from "../entitlement";
import { __resetEventsForTests } from "../events";
import { FeedbackBox } from "../feedbackPanel";
import { HEARD_KEY } from "../heardFrom";
import type { NativeResponse } from "../native";
import type { PlanAccess } from "../planAccess";
import settings from "../settings";
import { SharePreview } from "../sharePanel";
import { clearStore, makeKey, setTranslation } from "../store";
import { __resetTaste } from "../taste";
import { CHROME_REVIEWS_URL, HEARD_COPY, REVIEW_COPY, SHARE_COPY } from "../upgradeCopy";
import { LAST_NOTICE_KEY, localDay, USAGE_KEY } from "../usageDays";
import { clearRecentErrors, noteRecentError } from "../recentErrors";
import { recordError } from "../statusBeacon";
import { __resetSettings } from "./stubs/api-settings";
import { __resetLogCalls, calls as logCalls } from "./stubs/utils-logger";
import { __resetNotices, shownNotices, userDismiss } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import { __resetWebpackCommon, __stubSetSelectedChannel, FluxDispatcher, openedModals, shownToasts } from "./stubs/webpack-common";
import { lastModalOpened, renderModal } from "./helpers/modals";

/**
 * THE TWO ASKS AND THE SHARE ITEM, end to end through the renderer:
 * "Where did you hear about Subline?" and the review request, each once per
 * computer ever, at most one a session, only at a quiet channel switch; and
 * "Share translation" on the message menu. Worst case first: storage that
 * fails, typing, another window this session, a plan being sold.
 */

const CHANNEL = "c1";
const OTHER = "c2";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const INSTALL_ID = "0123456789abcdef0123456789abcdef";
const msg = (id: string, content: string) => ({ id, channel_id: CHANNEL, content, author: { id: "u1", username: "ana" } });

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

type AccessIn = Partial<PlanAccess> & Pick<PlanAccess, "state">;

/** A 0.2.9 /v1/status answer, linked. */
function answer(a: AccessIn, linked = true) {
    const access: PlanAccess = { boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false, resetsAt: Date.now() + DAY, ...a };
    const ai = ["not_started", "on", "subscribed", "buyer"].includes(a.state);
    return {
        ok: true, plan: "", used: 0, cap: 0, linked, automatic: false, ai,
        ...(a.state === "subscribed" ? { aiUntil: Date.now() + 20 * DAY } : {}),
        previews: { used: 0, cap: 0 }, access, token: "t.s", tokenExpiresAt: Date.now() + 7 * DAY
    };
}
const SUBSCRIBED = () => answer({ state: "subscribed" });
const ENDED = () => answer({ state: "ended", kind: "new", periodDays: 7, startedAt: Date.now() - 8 * DAY, endsAt: Date.now() - DAY });

async function startWith(a: unknown) {
    DataStore.clearEntitlementForTest();
    native.relayStatus.mockResolvedValue(a);
    await plugin.start!();
    await flush();
}

async function restart() {
    plugin.stop!();
    clearStore();
    __resetTaste();
    __resetEntitlement();
    __resetNotices();
    __resetEventsForTests();
    openedModals.length = 0;
    await plugin.start!();
    await flush();
}

const switchChannel = async (id = OTHER) => {
    FluxDispatcher.dispatch("CHANNEL_SELECT", { channelId: id });
    await flush();
};

/** One message translated on screen (a real ✦ line): the day counts. */
async function translateOne(id = "1") {
    FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg(id, "hola que tal amigo") });
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
}

const heardPanels = () => openedModals.map((_, i) => renderModal(i).el).filter(el => el?.props?.title === HEARD_COPY.title);
const reviewNotices = () => shownNotices.filter(n => n.buttonText === REVIEW_COPY.desktopButton || n.buttonText === REVIEW_COPY.storeButton);
const heardSent = () => native.relayEvent.mock.calls.filter(c => String(c[2]).startsWith("heard_")).map(c => c[2]);

/** The children of a rendered element, flattened. */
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

/** A stored usage that makes the review request due (a new install's: its Subline began on 0.2.11). */
function dueUsage() {
    return { firstAt: Date.now() - 10 * DAY, days: Array.from({ length: 6 }, (_, i) => localDay(Date.now() - (9 - i) * DAY)), askedAt: 0, origin: "new" };
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 2, 12, 0, 0));
    for (const f of Object.values(native.helpers)) f.mockReset();
    native.openExternal.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayEvent.mockResolvedValue(true);
    native.copyImagePng.mockResolvedValue(true);
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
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
    __resetEventsForTests();
    clearRecentErrors();
    DataStore.__reset();
    await DataStore.set(UPDATE_PANEL_KEY, true);
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    settings.store.engine = "relay";
    settings.store.installId = INSTALL_ID;
    settings.store.installBinding = { account: accountKeyFor("me"), id: INSTALL_ID };
    __stubSetSelectedChannel(CHANNEL);
});

afterEach(() => {
    plugin.stop!();
    clearStore();
    vi.useRealTimers();
    (globalThis as any).VencordNative.pluginHelpers.VcTranslate = native.helpers;
    delete (globalThis as any).document;
    delete (globalThis as any).open;
});

// ---------------------------------------------------------------------------
describe("\"Where did you hear about Subline?\"", () => {
    it("is never asked in Discord (owner, 2026-11-06)", async () => {
        await DataStore.set(UPDATE_PANEL_KEY, true);
        await startWith(SUBSCRIBED());
        for (let i = 0; i < 3; i++) {
            await switchChannel(CHANNEL);
            await switchChannel();
        }
        expect(heardPanels()).toHaveLength(0);
    });
});

describe("the review request", () => {
    async function heardDone() {
        await DataStore.set(HEARD_KEY, 1);
    }

    it("desktop: once, at a switch, opening the feedback box; never again after a restart", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        await switchChannel();
        expect(reviewNotices()).toHaveLength(1);
        const notice = reviewNotices()[0]!;
        expect(text(notice.message)).toBe(`${REVIEW_COPY.desktopNotice} ${REVIEW_COPY.noThanks}`);
        expect(notice.buttonText).toBe("Tell us");
        notice.onOkClick();
        expect(reviewNotices()).toHaveLength(0);
        const { el } = lastModalOpened();
        expect(el.props.title).toBe(REVIEW_COPY.feedbackTitle);
        expect(el.children.some((c: any) => c?.type === FeedbackBox)).toBe(true);
        // Nothing was sent by opening it.
        expect(native.relaySendFeedback).not.toHaveBeenCalled();
        expect((await DataStore.get<{ askedAt: number }>(USAGE_KEY))!.askedAt).toBe(Date.now());
        await restart();
        await switchChannel(CHANNEL);
        await switchChannel();
        expect(reviewNotices()).toHaveLength(0);
    });

    it("\"No thanks\" closes it, and it is never asked again", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        await switchChannel();
        const no = flat(reviewNotices()[0]!.message).find(n => typeof n?.props?.onClick === "function" && text(n) === REVIEW_COPY.noThanks);
        no.props.onClick();
        expect(reviewNotices()).toHaveLength(0);
        await restart();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
    });

    it("browser add-on: the store's reviews page opens in a new tab", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        // From here on this is a browser: no desktop helpers.
        (globalThis as any).VencordNative.pluginHelpers.VcTranslate = undefined;
        const tab: { opener?: unknown; } = { opener: "discord" };
        const open = vi.fn(() => tab);
        (globalThis as any).open = open;
        await switchChannel();
        const notice = reviewNotices()[0]!;
        expect(notice.buttonText).toBe(REVIEW_COPY.storeButton);
        expect(text(notice.message)).toBe(`${REVIEW_COPY.storeNotice} ${REVIEW_COPY.noThanks}`);
        notice.onOkClick();
        expect(open).toHaveBeenCalledWith(CHROME_REVIEWS_URL, "_blank");
        // The store page cannot reach Discord's page.
        expect(tab.opener).toBeNull();
    });

    it("Firefox add-on: never the Chrome store; the feedback box, as on the desktop", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        (globalThis as any).VencordNative.pluginHelpers.VcTranslate = undefined;
        const open = vi.fn(() => ({}));
        (globalThis as any).open = open;
        vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0" });
        try {
            await switchChannel();
            const notice = reviewNotices()[0]!;
            expect(notice.buttonText).toBe(REVIEW_COPY.desktopButton);
            notice.onOkClick();
            expect(open).not.toHaveBeenCalled();
            expect(lastModalOpened().el.props.title).toBe(REVIEW_COPY.feedbackTitle);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("browser add-on: a blocked tab is logged with its cause, never a throw", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        (globalThis as any).VencordNative.pluginHelpers.VcTranslate = undefined;
        (globalThis as any).open = vi.fn(() => null);
        await switchChannel();
        __resetLogCalls();
        expect(() => reviewNotices()[0]!.onOkClick()).not.toThrow();
        expect(logCalls.some(c => c.level === "warn" && String(c.args[0]).includes("blocked the store's reviews page"))).toBe(true);
    });

    it("never on a plan being sold (ended)", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(ENDED());
        await switchChannel();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
    });

    it("never before four days", async () => {
        await heardDone();
        const u = dueUsage();
        await DataStore.set(USAGE_KEY, { ...u, days: u.days.slice(-3) });
        await startWith(SUBSCRIBED());
        await switchChannel();
        expect(reviewNotices()).toHaveLength(0);
    });

    it("never with an error code in the last day; a day later it may come", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        noteRecentError({ code: "engine-error", at: new Date(Date.now() - HOUR).toISOString() });
        await switchChannel();
        expect(reviewNotices()).toHaveLength(0);
        // Same session, a day on: the error is old now.
        await vi.advanceTimersByTimeAsync(DAY);
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(1);
    });

    it("an error in the last session, under a day ago, keeps it away after a restart", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        recordError("engine-error");
        await flush();
        await vi.advanceTimersByTimeAsync(HOUR);
        await restart();
        await switchChannel();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
        // A day after the error, in a new session: it may come.
        await vi.advanceTimersByTimeAsync(DAY);
        await restart();
        await switchChannel();
        expect(reviewNotices()).toHaveLength(1);
    });

    it("a 7-day period on day 5 with 4 days used: it comes (the period started with the first translation)", async () => {
        await heardDone();
        const start = Date.now() - 4 * DAY - HOUR;
        await DataStore.set(USAGE_KEY, { firstAt: start, days: [0, 1, 2, 4].map(d => localDay(start + d * DAY)), askedAt: 0, origin: "new" });
        await startWith(answer({ state: "on", kind: "new", periodDays: 7, startedAt: start, endsAt: start + 7 * DAY }));
        await switchChannel();
        expect(reviewNotices()).toHaveLength(1);
    });

    it("an existing install (Subline data from before 0.2.11, no record yet) is marked old and never gets it", async () => {
        // beforeEach stored the update panel's mark, and the stub holds a plan: data from before.
        await startWith(SUBSCRIBED());
        expect((await DataStore.get<{ origin: string; }>(USAGE_KEY))!.origin).toBe("old");
        // However due it is otherwise.
        await DataStore.set(USAGE_KEY, { ...dueUsage(), origin: "old" });
        await restart();
        await switchChannel();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
    });

    it("a record from a 0.2.11 test build (no origin) never gets it", async () => {
        const { origin: _, ...old } = dueUsage();
        await DataStore.set(USAGE_KEY, old);
        await startWith(SUBSCRIBED());
        await switchChannel();
        expect(reviewNotices()).toHaveLength(0);
    });

    it("a new install (no Subline data at all at its first start) is marked new at once, and may get it once due", async () => {
        DataStore.__reset();
        DataStore.clearEntitlementForTest();
        // Only what the installer seeds: an install id, a language, the relay. No link yet.
        settings.store.installBinding = "";
        await startWith(SUBSCRIBED());
        expect((await DataStore.get<{ origin: string; }>(USAGE_KEY))!.origin).toBe("new");
        // Linked after that first start (the record says "new" already).
        settings.store.installBinding = { account: accountKeyFor("me"), id: INSTALL_ID };
        // The Link window of that first start was over a week ago.
        await DataStore.set(LAST_NOTICE_KEY, Date.now() - 8 * DAY);
        // Days later, used on 6 days: due.
        await DataStore.set(USAGE_KEY, dueUsage());
        await DataStore.set(UPDATE_PANEL_KEY, true);
        await restart();
        await switchChannel();
        expect(reviewNotices()).toHaveLength(1);
    });

    it("an existing user whose Discord data was cleared (no Subline key left) but whose settings show use is old", async () => {
        const cases: Array<[string, unknown]> = [
            ["installBinding", { account: "x", id: INSTALL_ID }],
            ["sublineCode", "slp_friendcode"],
            ["clearedPurchaseCode", "slp_old"],
            ["accountCodes", { a: { sublineCode: "x" } }],
            ["codeAccount", "acct"],
            ["freeTrialStartedAt", 1_700_000_000_000],
            ["remoteOff", ["messages"]],
            ["catchUpCount", 50],
            ["globalAuto", false],
            ["engine", "google"]
        ];
        for (const [key, value] of cases) {
            plugin.stop!();
            DataStore.__reset();
            DataStore.clearEntitlementForTest();
            __resetSettings();
            settings.store.installId = INSTALL_ID;
            settings.store.targetLang = "en";
            settings.store.engine = "relay";
            (settings.store as any)[key] = value;
            await startWith(SUBSCRIBED());
            expect((await DataStore.get<{ origin: string; }>(USAGE_KEY))!.origin, key).toBe("old");
        }
    });

    it("never within 7 days of a Subline window shown in an earlier session; 7 days on it may come", async () => {
        await DataStore.set(USAGE_KEY, dueUsage());
        await DataStore.set(LAST_NOTICE_KEY, Date.now() - 2 * DAY);
        await startWith(SUBSCRIBED());
        await switchChannel();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
        // 5 days and a minute later (7 days after that window), a new session.
        await vi.advanceTimersByTimeAsync(5 * DAY + MIN);
        await restart();
        await switchChannel();
        expect(reviewNotices()).toHaveLength(1);
    });

    it("a window this session (the ended panel) is stored with its time, and keeps it away after a restart", async () => {
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(ENDED());
        await switchChannel();
        const shownAt = await DataStore.get<number>(LAST_NOTICE_KEY);
        expect(typeof shownAt).toBe("number");
        expect(Date.now() - shownAt!).toBeLessThan(MIN);
        // The plan is on again (a payment), a new session within the 7 days: nothing.
        native.relayStatus.mockResolvedValue(SUBSCRIBED());
        await vi.advanceTimersByTimeAsync(3 * DAY);
        await restart();
        await switchChannel();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
    });

    it("a Subline notice this session is stored with its time (not only the windows)", async () => {
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        const before = await DataStore.get<number>(LAST_NOTICE_KEY);
        expect(before).toBeUndefined();
        // Any Subline notice: putNotice is the one door for every slot.
        const { putNotice } = await import("../sublineNotice");
        putNotice("paused", "x", "OK", () => { });
        await flush();
        expect(await DataStore.get<number>(LAST_NOTICE_KEY)).toBe(Date.now());
    });

    it("a mark that cannot be stored shows nothing", async () => {
        await heardDone();
        await DataStore.set(USAGE_KEY, dueUsage());
        await startWith(SUBSCRIBED());
        DataStore.__failSet(k => k === USAGE_KEY);
        await switchChannel();
        await switchChannel(CHANNEL);
        expect(reviewNotices()).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
describe("Share translation", () => {
    const message = { id: "1300000000000000001", channel_id: CHANNEL, content: "hola <@123456789012345678>", author: { id: "u1", username: "ana_99", globalName: "Ana" }, mentions: [] };

    function fakeDocument(toDataURL = () => "data:image/png;base64,iVBORw0KGgo=") {
        const ctx: any = {
            measureText: (s: string) => ({ width: s.length * 8 }), scale() { }, fillRect() { }, beginPath() { }, arc() { }, fill() { }, fillText: vi.fn()
        };
        const canvas: any = { width: 0, height: 0, style: {}, getContext: () => ctx, toDataURL, toBlob: (cb: (b: Blob) => void) => cb(new Blob([])) };
        (globalThis as any).document = {
            createElement: () => canvas,
            documentElement: { classList: { contains: () => false } },
            addEventListener() { }, removeEventListener() { }
        };
        return { canvas, ctx };
    }

    it("only on a message with a real translation, under Report, and pressing it opens a preview, copying nothing", async () => {
        await startWith(SUBSCRIBED());
        const none: any[] = [];
        messageContextMenu(none, { message });
        expect(none).toHaveLength(0);
        setTranslation(makeKey(message.id, "en"), { lang: "es", text: "hello @deniz", via: "relay" });
        const children: any[] = [];
        messageContextMenu(children, { message });
        expect(children.map(c => c.props.id)).toEqual(["subline-report-translation", SHARE_MENU_ITEM_ID]);
        expect(children[1].props.label).toBe("Share translation");

        const { ctx } = fakeDocument();
        children[1].props.action();
        expect(native.copyImagePng).not.toHaveBeenCalled();
        const { el, onClose } = lastModalOpened();
        expect(el.type).toBe(SharePreview);
        const preview = SharePreview(el.props);
        expect(preview.props.title).toBe(SHARE_COPY.title);
        expect(preview.props.actions.map((a: any) => a.text)).toEqual(["Cancel", "Copy image"]);
        // What was drawn: no author, no id.
        const drawn = ctx.fillText.mock.calls.map((c: unknown[]) => c[0]).join(" ");
        expect(drawn).toContain("Someone");
        expect(drawn).not.toMatch(/ana_99|\bAna\b|\d{17}/);

        preview.props.actions[1].onClick();
        await flush();
        expect(native.copyImagePng).toHaveBeenCalledWith("data:image/png;base64,iVBORw0KGgo=");
        expect(shownToasts.map(t => t.text)).toContain(SHARE_COPY.copied);
        expect(onClose).toHaveBeenCalled();
    });

    it("the desktop clipboard refusing: a calm toast and no close (Save image is offered)", async () => {
        await startWith(SUBSCRIBED());
        setTranslation(makeKey(message.id, "en"), { lang: "es", text: "hello", via: "relay" });
        native.copyImagePng.mockResolvedValue(false);
        fakeDocument();
        const children: any[] = [];
        messageContextMenu(children, { message });
        children[1].props.action();
        const { el, onClose } = lastModalOpened();
        SharePreview(el.props).props.actions[1].onClick();
        await flush();
        expect(shownToasts.map(t => t.text)).toContain(SHARE_COPY.copyFailed);
        expect(onClose).not.toHaveBeenCalled();
    });

    it("no canvas here: a toast, no window, never a throw", async () => {
        await startWith(SUBSCRIBED());
        setTranslation(makeKey(message.id, "en"), { lang: "es", text: "hello", via: "relay" });
        const children: any[] = [];
        messageContextMenu(children, { message });
        const before = openedModals.length;
        expect(() => children[1].props.action()).not.toThrow();
        expect(openedModals.length).toBe(before);
        expect(shownToasts.map(t => t.text)).toContain(SHARE_COPY.saveFailed);
    });

    it("a broken menu call never throws", () => {
        expect(() => messageContextMenu([], undefined as any)).not.toThrow();
        expect(() => messageContextMenu(null as any, { message })).not.toThrow();
    });
});
