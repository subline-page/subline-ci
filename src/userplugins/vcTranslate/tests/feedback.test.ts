import { beforeEach, describe, expect, it, vi } from "vitest";

// index.tsx and statusBeacon.ts read `VencordNative.pluginHelpers.VcTranslate`
// at import time; the feedback box reads relaySendFeedback when Send is pressed.
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const reportStatus = vi.fn(async (_json: string) => true);
    const relaySendFeedback = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, reportStatus, relaySendFeedback } }
    };
    return { translateBatch, reportStatus, relaySendFeedback };
});

import plugin, { messageContextMenu, REPORT_MENU_ITEM_ID, reportContextMenu } from "../index";
import settings from "../settings";
import { clearStore, makeKey, setTranslation } from "../store";
import {
    afterSend, buildPayload, emptyDraft, errorEntries, FEEDBACK_COPY, type FeedbackContext, type FeedbackDraft, initialBox,
    MAX_MESSAGE_CHARS, osName, previewRows, reportFor, sendErrorCopy, sendPayload, toReview
} from "../feedback";
import { FeedbackBox, openReportModal } from "../feedbackPanel";
import { RELAY_FEEDBACK_URL, RELAY_URL, postFeedback } from "../engines/relay";
import * as nativeModule from "../native";
import { recordError, recordPluginLoaded } from "../statusBeacon";
import { recentErrorCodes } from "../recentErrors";
import { __resetSettings } from "./stubs/api-settings";
import { openedModals } from "./stubs/webpack-common";

const APP = { version: "0.2.4", build: "c1c141a33e78dd5f", os: "mac" as const, plan: "automatic" as const };
const REPORT = { original: "それな、マジで草", translation: "Right, seriously lol", glyph: "✦" as const, source: "ja", target: "en" };
const ERRORS = [{ code: "rate-limited", status: 429, at: "2026-10-11T10:00:00.000Z" }, { code: "engine-error", at: "2026-10-11T10:01:00.000Z" }];

function ctx(over: Partial<FeedbackContext> = {}): FeedbackContext {
    return { report: REPORT, errors: ERRORS, app: APP, ...over };
}

function draft(over: Partial<FeedbackDraft> = {}): FeedbackDraft {
    return { ...emptyDraft(), message: "The ✦ line is wrong here.", ...over };
}

/** Every string and number in a value, however deep. */
function leaves(v: unknown): string[] {
    if (v === null || v === undefined) return [];
    if (typeof v === "string") return [v];
    if (typeof v === "number") return [String(v)];
    if (Array.isArray(v)) return v.flatMap(leaves);
    if (typeof v === "object") return Object.entries(v as object).filter(([k]) => k !== "v").flatMap(([, x]) => leaves(x));
    return [];
}

describe("what is sent is what was previewed", () => {
    it("every field of the payload appears in the preview", () => {
        const built = buildPayload(draft({ email: "me@example.com" }), ctx());
        if (!("payload" in built)) throw new Error("expected a payload");
        const shown = previewRows(built.payload).map(r => `${r.label}\n${r.value}`).join("\n");
        for (const leaf of leaves(built.payload)) {
            // The glyph is shown in words with it: "✦ AI".
            expect(shown).toContain(leaf);
        }
    });

    it("Send sends exactly the payload frozen at Review, byte for byte", async () => {
        const reviewed = toReview({ ...initialBox(), draft: draft({ email: "me@example.com" }) }, ctx());
        expect(reviewed.phase).toBe("review");
        const sentJson: string[] = [];
        const res = await sendPayload(reviewed.payload!, {
            install: async () => "free_" + "a".repeat(32),
            send: async (_install, json) => { sentJson.push(json); return { ok: true, id: "1760000000000-abcdef01" }; }
        });
        expect(res.ok).toBe(true);
        expect(sentJson).toHaveLength(1);
        expect(JSON.parse(sentJson[0]!)).toEqual(reviewed.payload);
        // The rows the reader saw are derived from that same object.
        expect(previewRows(JSON.parse(sentJson[0]!))).toEqual(previewRows(reviewed.payload!));
    });

    it("errors recorded after Review are not added to what is sent", () => {
        const reviewed = toReview({ ...initialBox(), draft: draft() }, ctx({ errors: [] }));
        expect(reviewed.payload!.errors).toBeUndefined();
        expect(JSON.stringify(reviewed.payload)).not.toContain("rate-limited");
    });
});

describe("unticked parts are absent", () => {
    it.each([
        ["report", "report"],
        ["errors", "errors"],
        ["app", "app"]
    ] as const)("unticking %s removes it from the payload and the preview", (part, key) => {
        const on = buildPayload(draft(), ctx());
        const off = buildPayload(draft({ include: { ...emptyDraft().include, [part]: false } }), ctx());
        if (!("payload" in on) || !("payload" in off)) throw new Error("expected payloads");
        expect(on.payload[key]).toBeDefined();
        expect(Object.hasOwn(off.payload, key)).toBe(false);
        const json = JSON.stringify(off.payload);
        if (part === "report") { expect(json).not.toContain(REPORT.original); expect(json).not.toContain(REPORT.translation); }
        if (part === "errors") expect(json).not.toContain("rate-limited");
        if (part === "app") expect(json).not.toContain(APP.build);
        const labels = previewRows(off.payload).map(r => r.label);
        if (part === "report") expect(labels).not.toContain(FEEDBACK_COPY.preview.original);
        if (part === "errors") expect(labels).not.toContain(FEEDBACK_COPY.preview.errors);
        if (part === "app") expect(labels).not.toContain(FEEDBACK_COPY.preview.app);
    });

    it("an empty email is anonymous: no email key, and the preview says so", () => {
        const built = buildPayload(draft({ email: "  " }), ctx());
        if (!("payload" in built)) throw new Error("expected a payload");
        expect(Object.hasOwn(built.payload, "email")).toBe(false);
        expect(previewRows(built.payload)).toContainEqual({ label: FEEDBACK_COPY.preview.email, value: FEEDBACK_COPY.preview.anonymous });
    });

    it("with everything unticked and no email, only the message goes", () => {
        const built = buildPayload(draft({ include: { report: false, errors: false, app: false } }), ctx());
        expect(built).toEqual({ payload: { v: 1, message: "The ✦ line is wrong here." } });
    });

    it("no recent errors means no errors key at all", () => {
        const built = buildPayload(draft(), ctx({ errors: [] }));
        if (!("payload" in built)) throw new Error("expected a payload");
        expect(Object.hasOwn(built.payload, "errors")).toBe(false);
    });
});

describe("validation in the box", () => {
    it("needs a message or a report", () => {
        expect(buildPayload(draft({ message: "  " }), ctx({ report: undefined }))).toEqual({ error: "empty" });
        expect(buildPayload(draft({ message: "", include: { ...emptyDraft().include, report: false } }), ctx())).toEqual({ error: "empty" });
        expect("payload" in buildPayload(draft({ message: "" }), ctx())).toBe(true);
    });

    it("limits the message and checks the email lightly", () => {
        expect(buildPayload(draft({ message: "x".repeat(MAX_MESSAGE_CHARS + 1) }), ctx())).toEqual({ error: "tooLong" });
        expect("payload" in buildPayload(draft({ message: "x".repeat(MAX_MESSAGE_CHARS) }), ctx())).toBe(true);
        for (const bad of ["me", "me@", "me@host", "a b@c.com", "me@exa mple.com", "me@example.com\nBcc: x@y.z"]) {
            expect(buildPayload(draft({ email: bad }), ctx())).toEqual({ error: "badEmail" });
        }
        expect("payload" in buildPayload(draft({ email: " first.last+tag@mail.example.co.uk " }), ctx())).toBe(true);
    });

    it("a bad draft stays in edit with a plain notice and keeps the text", () => {
        const start = { ...initialBox(), draft: draft({ email: "nope" }) };
        const next = toReview(start, ctx());
        expect(next.phase).toBe("edit");
        expect(next.notice).toBe(FEEDBACK_COPY.errors.badEmail);
        expect(next.draft).toEqual(start.draft);
    });

    it("control characters are replaced, so the relay never refuses the item for them", () => {
        const built = buildPayload(draft({ message: "a\u0000b\u0007c\nd" }), ctx());
        if (!("payload" in built)) throw new Error("expected a payload");
        expect(built.payload.message).toBe("a b c\nd");
    });
});

describe("a failed send is calm and keeps everything", () => {
    const reviewed = () => toReview({ ...initialBox(), draft: draft({ email: "me@example.com" }) }, ctx());

    it.each([
        ["offline (the native call rejects)", { install: async () => "free_x", send: async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); } }, "network"],
        ["the install id cannot be read", { install: async () => { throw new Error("idb"); }, send: async () => ({ ok: true as const, id: "x" }) }, "network"],
        ["the relay is down", { install: async () => "free_x", send: async () => ({ ok: false as const, error: "unavailable" as const, status: 503 }) }, "unavailable"],
        ["the relay rate limits", { install: async () => "free_x", send: async () => ({ ok: false as const, error: "rate_limited" as const, status: 429 }) }, "rate_limited"],
        ["a malformed answer", { install: async () => "free_x", send: async () => ({ weird: true }) as any }, "unavailable"]
    ])("%s", async (_, deps, word) => {
        const state = reviewed();
        const res = await sendPayload(state.payload!, deps as any);
        expect(res).toMatchObject({ ok: false, error: word });
        const after = afterSend({ ...state, phase: "sending" }, res);
        expect(after.phase).toBe("review");
        expect(after.draft).toEqual(state.draft);
        expect(after.payload).toEqual(state.payload);
        expect(after.notice).toBe(sendErrorCopy(res));
        expect(after.notice).toContain("Your text is still here");
        // Calm: no raw error, no status code, no shouting.
        expect(after.notice).not.toMatch(/ERR_|HTTP|\d{3}|!/);
    });

    it("a successful send clears the box and thanks the reader", () => {
        const after = afterSend(reviewed(), { ok: true, id: "1760000000000-abcdef01" });
        expect(after).toEqual({ phase: "sent", draft: emptyDraft(), payload: null, notice: null });
    });
});

describe("the report carries one message only", () => {
    beforeEach(() => {
        __resetSettings();
        clearStore();
        openedModals.length = 0;
        settings.store.targetLang = "en";
    });

    const msgA = { id: "1300000000000000001", channel_id: "418299174392016896", content: "それな、マジで草", author: { id: "u1" } };
    const msgB = { id: "1300000000000000002", channel_id: "418299174392016896", content: "OTHER-MESSAGE-SECRET", author: { id: "u2" } };

    it("right-click on a translated message offers Report translation, attaching only that message", () => {
        setTranslation(makeKey(msgA.id, "en"), { lang: "ja", text: "Right, seriously lol", via: "relay" });
        setTranslation(makeKey(msgB.id, "en"), { lang: "fr", text: "OTHER-TRANSLATION-SECRET", via: "relay" });
        const children: any[] = [];
        reportContextMenu(children, { message: msgA });
        expect(children).toHaveLength(1);
        expect(children[0].props.id).toBe(REPORT_MENU_ITEM_ID);
        expect(children[0].props.label).toBe(FEEDBACK_COPY.contextMenu);

        // Pressing it opens the modal and sends nothing.
        children[0].props.action();
        expect(native.relaySendFeedback).not.toHaveBeenCalled();
        expect(openedModals).toHaveLength(1);
        const modal = openedModals[0]!({ transitionState: 1, onClose: () => { } });
        const box = modal.children.find((c: any) => c?.type === FeedbackBox);
        expect(box.props.report).toEqual({ original: msgA.content, translation: "Right, seriously lol", glyph: "✦", source: "ja", target: "en" });
        const dump = JSON.stringify(box.props.report);
        expect(dump).not.toContain("OTHER-MESSAGE-SECRET");
        expect(dump).not.toContain("OTHER-TRANSLATION-SECRET");
    });

    it("an AI translation is reported as ✦", () => {
        setTranslation(makeKey(msgB.id, "en"), { lang: "fr", text: "a translation", via: "relay" });
        expect(reportFor(msgB.content, { lang: "fr", text: "a translation", via: "relay" }, "en")?.glyph).toBe("✦");
    });

    it.each([
        ["no translation", undefined],
        ["a failed one", { failed: true }],
        ["a skipped one", { skipped: true }],
        ["one that is the same text", { lang: "en", text: "same", via: "relay", same: true }]
    ])("no menu item for %s", (_, stored) => {
        if (stored) setTranslation(makeKey(msgA.id, "en"), stored as any);
        const children: any[] = [];
        reportContextMenu(children, { message: msgA });
        expect(children).toHaveLength(0);
    });

    it("a broken menu call never throws", () => {
        expect(() => reportContextMenu([], undefined as any)).not.toThrow();
        expect(() => reportContextMenu([], { message: null })).not.toThrow();
        expect(() => reportContextMenu(null as any, { message: msgA })).not.toThrow();
    });

    it("the plugin registers it as a message context menu", () => {
        expect((plugin as any).contextMenus?.message).toBe(messageContextMenu);
    });

    it("an odd source language becomes und, so the relay does not refuse the report", () => {
        expect(reportFor("x", { lang: "auto detect", text: "y", via: "relay" }, "en")?.source).toBe("und");
    });

    it("the modal opener never throws", () => {
        expect(() => openReportModal(REPORT)).not.toThrow();
    });
});

describe("recent error codes", () => {
    it("keep codes, statuses and times only, at most ten", () => {
        recordPluginLoaded();
        for (let i = 0; i < 12; i++) recordError(i % 2 ? "rate-limited" : "engine-error", i % 2 ? 429 : undefined);
        const recent = recentErrorCodes();
        expect(recent).toHaveLength(10);
        for (const e of recent) expect(Object.keys(e).sort()).toEqual(e.status === undefined ? ["at", "code"] : ["at", "code", "status"]);
        expect(errorEntries(recent)).toHaveLength(10);
        // A fresh session starts empty.
        recordPluginLoaded();
        expect(recentErrorCodes()).toEqual([]);
    });

    it("keeps each error time to the minute only, in the list and in what is sent", () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date("2026-10-11T10:04:31.123Z"));
            recordPluginLoaded();
            recordError("engine-error", 500);
            expect(recentErrorCodes()).toEqual([{ code: "engine-error", status: 500, at: "2026-10-11T10:04:00.000Z" }]);
        } finally {
            vi.useRealTimers();
            recordPluginLoaded();
        }
        // Whatever reaches errorEntries leaves at minute precision.
        expect(errorEntries([{ code: "engine-error", at: "2026-10-11T10:04:59.999Z" }, { code: "rate-limited", status: 429, at: "2026-10-11T10:05:07Z" }]))
            .toEqual([{ code: "engine-error", at: "2026-10-11T10:04:00.000Z" }, { code: "rate-limited", status: 429, at: "2026-10-11T10:05:00.000Z" }]);
        expect(errorEntries([{ code: "engine-error", at: "2026-13-45T99:99:99.000Z" }])).toEqual([]);
    });

    it("errorEntries drops anything that is not a code", () => {
        expect(errorEntries([
            { code: "Request failed: hello there", at: "2026-10-11T10:00:00.000Z" },
            { code: "engine-error", at: "yesterday" },
            { code: "engine-error", at: "2026-10-11T10:00:00.000Z", status: 7 }
        ])).toEqual([{ code: "engine-error", at: "2026-10-11T10:00:00.000Z" }]);
    });
});

describe("app details", () => {
    it("names the system plainly", () => {
        expect(osName("MacIntel")).toBe("mac");
        expect(osName("Win32")).toBe("windows");
        expect(osName("Linux x86_64")).toBe("linux");
        expect(osName(undefined)).toBe("other");
    });
});

describe("the relay call", () => {
    it("goes to the same relay as translation", () => {
        expect(new URL(RELAY_FEEDBACK_URL).origin).toBe(new URL(RELAY_URL).origin);
        expect(new URL(RELAY_FEEDBACK_URL).pathname).toBe("/v1/feedback");
    });

    it("posts the JSON as given with the install headers, and maps failures to words", async () => {
        const calls: any[] = [];
        const ok = await postFeedback("free_abc", "{\"v\":1}", (async (url: string, init: any) => {
            calls.push({ url, init });
            return new Response(JSON.stringify({ ok: true, id: "1760000000000-abcdef01" }), { status: 200 });
        }) as any);
        expect(ok).toEqual({ ok: true, id: "1760000000000-abcdef01" });
        expect(calls[0].url).toBe(RELAY_FEEDBACK_URL);
        expect(calls[0].init.body).toBe("{\"v\":1}");
        expect(calls[0].init.headers["x-subline-install"]).toBe("free_abc");
        expect(calls[0].init.headers["x-subline-api"]).toBe("3");

        const status = (s: number) => (async () => new Response("{}", { status: s })) as any;
        expect(await postFeedback("i", "{}", status(429))).toMatchObject({ ok: false, error: "rate_limited" });
        expect(await postFeedback("i", "{}", status(400))).toMatchObject({ ok: false, error: "rejected" });
        expect(await postFeedback("i", "{}", status(503))).toMatchObject({ ok: false, error: "unavailable" });
        expect(await postFeedback("i", "{}", (async () => { throw new TypeError("fetch failed"); }) as any)).toEqual({ ok: false, error: "network" });
    });
});

describe("startup safety", () => {
    it("every export of native.ts is a function (Vencord hands each to ipcMain.handle at startup)", () => {
        for (const [name, value] of Object.entries(nativeModule)) {
            expect(typeof value, name).toBe("function");
        }
    });

    it("the settings box renders without a send", () => {
        expect(() => FeedbackBox({})).not.toThrow();
        expect(native.relaySendFeedback).not.toHaveBeenCalled();
    });
});

describe("copy", () => {
    it("is short, plain, and never says the words the owner ruled out", () => {
        const all = JSON.stringify(FEEDBACK_COPY);
        expect(all).not.toContain("—");
        expect(all).not.toMatch(/VcTranslate|Plugins|\bfree\b|\btrial\b/i);
    });
});

describe("a translation report carries no Discord ids", () => {
    it("mentions, roles, channels, custom emoji, timestamps and commands become plain words", () => {
        const r = reportFor(
            "hola <@123456789012345678> y <@!223456789012345678>, mira <#323456789012345678> <@&423456789012345678> <a:wave:523456789012345678> <t:1760000000:R> </ping:623456789012345678>",
            { text: "hi <@123456789012345678>, look <#323456789012345678> <:wave:523456789012345678>", lang: "es", via: "relay" },
            "en"
        )!;
        expect(r.original).toBe("hola @user y @user, mira #channel @role :wave: <time> /ping");
        expect(r.translation).toBe("hi @user, look #channel :wave:");
        expect(JSON.stringify(r)).not.toMatch(/\d{15,}/);
    });
});
