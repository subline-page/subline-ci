import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Names and pronouns in the running plugin (spec 0.2.8, "Names and
 * pronouns", decisions 7 to 10; cases 26 to 30, 32 and 33; owner rules of
 * 2026-10-16). Names are translated only where the reader is READING (a
 * message's author, an @mention, the profile card), and only when they hold
 * a letter in a script the reader does not read. Every patched place hands
 * Discord's own value back untouched unless the name gets a hover; a hover
 * opens only after the pointer rests on the name and asks for nothing until
 * then; it never opens on an empty answer or one that only hands the name
 * back. 0.2.9 (decision 14): ✦ by itself while ✦ is on, cached; nothing at
 * all while ✦ is off (no Google); a runes-only name only on the reader's ✦
 * click, which spends the surfaces' allowance; the profile card shows a
 * small line.
 */

const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus } }
    };
    return { translateBatch, readStagedBuildId, relayStatus };
});

import plugin, { __surfaceService } from "../index";
import settings from "../settings";
import { clearStore } from "../store";
import { SURFACE_BUDGET_KEY, SURFACE_DAILY_BUDGET, utcDay } from "../surfaces/budget";
import { NAME_TIP_DWELL_MS, NAME_TIP_GRACE_MS, resetNameTips } from "../surfaces/namesUi";
import { __resetTaste } from "../taste";
import { NAMES_COPY } from "../upgradeCopy";
import * as DataStore from "./stubs/api-datastore";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import { __resetSettings } from "./stubs/api-settings";
import ErrorBoundary from "./stubs/components-errorboundary";
import { __resetWebpackCommon, __stubSetCurrentUser, __stubTooltipRendersText, __stubTooltipThrows, React, UserStore } from "./stubs/webpack-common";

const DAY_MS = 24 * 60 * 60 * 1000;
const P = plugin as any;

/**
 * The test React stub has no mounted instances, so each render here stands
 * in for one: a component's identity is its function and its `name`, and its
 * useState keeps the first value it got, as React does.
 * Two names on screen are two instances with their own state.
 */
let rendering: string | null = null;
const instanceState = new Map<string, unknown>();

function useStateStub(init: unknown): [unknown, () => void] {
    const compute = () => typeof init === "function" ? (init as () => unknown)() : init;
    if (rendering === null) return [compute(), () => { }];
    if (!instanceState.has(rendering)) instanceState.set(rendering, compute());
    return [instanceState.get(rendering), () => { }];
}

/** Errors an ErrorBoundary caught while `deep` rendered (as React's componentDidCatch would see them). */
const caught: unknown[] = [];

/**
 * Render a tree all the way down: function components are called, elements
 * kept. An ErrorBoundary does what React's does: an error while its subtree
 * renders (later than the component that placed it, as in React) renders its
 * `fallback` with `wrappedProps` instead of reaching the tree above.
 */
function deep(node: any): any {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(deep);
    if (node.type === ErrorBoundary) {
        let kids = node.children;
        while (Array.isArray(kids) && kids.length === 1) kids = kids[0];
        try {
            return deep(kids);
        } catch (error) {
            caught.push(error);
            const fallback = node.props?.fallback;
            return typeof fallback === "function" ? deep({ type: fallback, props: { wrappedProps: node.props?.wrappedProps, error }, children: [] }) : null;
        }
    }
    if (typeof node.type === "function") {
        const was = rendering;
        rendering = `${node.type.name}|${String(node.props?.name)}`;
        let out: any;
        try {
            out = node.type({ ...(node.props ?? {}), children: node.children });
        } finally {
            rendering = was;
        }
        return deep(out);
    }
    return { ...node, children: deep(node.children) };
}

function text(node: any): string {
    if (node === null || node === undefined || node === false || node === true) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join("");
    return text(node.children);
}

function findNode(node: any, pred: (n: any) => boolean): any {
    if (node === null || typeof node !== "object") return undefined;
    if (Array.isArray(node)) {
        for (const c of node) { const f = findNode(c, pred); if (f !== undefined) return f; }
        return undefined;
    }
    if (pred(node)) return node;
    return findNode(node.children, pred);
}

/** Name translation requests are the surface requests (ids s0, s1, ...) that carry `text`. */
function nameCalls(engine: string, name?: string) {
    return native.translateBatch.mock.calls.filter(c => {
        if (c[0] !== engine) return false;
        const p = JSON.parse(c[2]);
        return p.messages[0]?.id === "s0" && (name === undefined || p.messages.some((m: any) => m.text === name));
    });
}

/** What ✦ answers for each text: a few real readings, else "AI <text>". */
const READINGS: Record<string, string> = { "王小明": "Wang Xiaoming", "他/他": "he/him", "Dmitry": "Дмитрий", "Дмитрий": "Dmitry" };
function answerEverything() {
    native.translateBatch.mockImplementation(async (_engine: string, _key: string, payload: string) => ({
        ok: true,
        results: JSON.parse(payload).messages.map((m: any) => ({
            id: m.id,
            lang: /[A-Za-z]/.test(m.text) ? "en" : "zh",
            text: READINGS[m.text] ?? `AI ${m.text}`,
            skip: false
        }))
    }));
}

async function settle(ms = 5_000) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 30; i++) await Promise.resolve();
}

async function restart(configure?: () => void) {
    plugin.stop!();
    configure?.();
    await plugin.start!();
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** An AI plan (the default test entitlement owns Automatic and AI). */
function ai() {
    settings.store.engine = "relay";
    settings.store.sublineCode = "slp_paid";
}

/** An Automatic plan whose ✦ is off (0.2.9): names, like every surface, get nothing. */
async function automatic() {
    await restart(() => DataStore.setEntitlementForTest({ automatic: true, ai: false, tokenExpiresAt: Date.now() + 7 * DAY_MS }));
    ai();   // an Automatic code is saved, so the engine setting reads "relay"
}

/** Discord's own child at a patched place, which must come back as the SAME value. */
const ORIGINAL = { type: "discord-name", props: {}, children: ["王小明"] };

/** The pointer rests on a name as long as Discord's own tooltips wait. */
async function rest(target: any) {
    target.props.onMouseEnter();
    await vi.advanceTimersByTimeAsync(NAME_TIP_DWELL_MS);
}

/** Every request that carried a name or pronouns, any engine. */
function anyNameCalls() {
    return native.translateBatch.mock.calls.filter(c => JSON.parse(c[2]).messages[0]?.id === "s0");
}

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
    if (node == null || typeof node !== "object") return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (pred(node)) out.push(node);
    findAll(node.children, pred, out);
    return out;
}
const CLICK = { stopPropagation() { }, preventDefault() { } };
const askButton = (tip: any) => findNode(tip, n => n?.props?.["data-subline-ask-ai"] === "");

/** The hover a NameHover renders: Discord's tooltip, and the span around Discord's child. */
function hoverParts(node: any) {
    const tooltip = findNode(node, n => n?.type === "discord-tooltip");
    const target = findNode(node, n => n?.props?.["data-subline-name"] === "");
    return { tooltip, target, tip: tooltip ? deep(tooltip.props.text) : undefined };
}

/**
 * What every place hands Discord for a name: [what came back, Discord's own
 * value there]. Names are translated only where the reader reads: a
 * message's author and an @mention (and the profile card's line).
 */
function everyPlace(original: unknown, name: string, userId = "u2"): Array<[unknown, unknown]> {
    return [
        [P.messageAuthorName(original, name, { message: { author: { id: userId } } }), original],
        [P.mentionName(original, name, { id: userId }), original]
    ];
}

beforeEach(async () => {
    vi.useFakeTimers();
    native.translateBatch.mockReset();
    native.relayStatus.mockReset();
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    answerEverything();
    clearStore();
    __resetTaste();
    __resetSettings();
    __resetWebpackCommon();
    __resetMessagePopover();
    DataStore.__reset();
    resetNameTips();
    settings.store.targetLang = "en";
    settings.store.engine = "relay";
    // A component's own state is stable across renders in React; the test
    // React stub calls the initialiser each time. See useStateStub.
    instanceState.clear();
    rendering = null;
    vi.spyOn(React, "useState").mockImplementation(useStateStub as any);
    await plugin.start!();
    for (let i = 0; i < 20; i++) await Promise.resolve();
});

afterEach(() => {
    plugin.stop!();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("no plan: nothing at all (case 33)", () => {
    it("every place hands back Discord's own value, the profile card gets nothing, and no name is ever sent", async () => {
        await restart(() => DataStore.clearEntitlementForTest());
        for (const [out, own] of everyPlace(ORIGINAL, "王小明")) expect(out).toBe(own);
        expect(P.profileNameLine({ user: { id: "u2", username: "wang" }, displayName: "王小明", pronouns: "他/他" })).toBeNull();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });
});

describe("the \"Names and pronouns\" setting off (case 29)", () => {
    it("no name request at all, every place untouched; statuses and bios are not affected by it", async () => {
        ai();
        settings.store.translateNames = false;
        for (const [out, own] of everyPlace(ORIGINAL, "王小明")) expect(out).toBe(own);
        expect(P.profileNameLine({ user: { id: "u2" }, displayName: "王小明", pronouns: "他/他" })).toBeNull();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
        expect(settings.store.translateSurfaces).toBe(true);
    });

    it("off while a hover is open: the queued name is not sent", async () => {
        ai();
        await rest(hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }))).target);
        deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }));
        settings.store.translateNames = false;
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });

    it("the surfaces setting off does not turn names off", async () => {
        ai();
        settings.store.translateSurfaces = false;
        await rest(hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }))).target);
        deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }));
        await settle();
        expect(nameCalls("relay", "王小明")).toHaveLength(1);
    });
});

describe("✦ off (an Automatic code after its period): names get nothing (0.2.9, no Google)", () => {
    beforeEach(async () => { await automatic(); });

    it("every place hands back Discord's own value, no profile line, and nothing is ever sent", async () => {
        for (const name of ["王小明", "Дмитрий", "ᚠᚩᚱᛗᚢᚾᛞ"]) {
            for (const [out, own] of everyPlace(ORIGINAL, name)) expect(out, name).toBe(own);
            expect(P.profileNameLine({ user: { id: "u2", username: "wang" }, displayName: name, pronouns: "他/他" }), name).toBeNull();
        }
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });
});

describe("a name in another script, ✦ on (case 26; 0.2.9 decision 14)", () => {
    beforeEach(() => ai());

    it("every place wraps Discord's own child, unchanged, in a hover", () => {
        for (const [out, own] of everyPlace(ORIGINAL, "王小明")) {
            const { tooltip, target } = hoverParts(deep(out));
            expect(tooltip).toBeDefined();
            expect(target.children).toEqual([own]);
            // Nothing on screen changes: no style on the span, no tooltip open.
            expect(target.props.style).toBeUndefined();
            expect(tooltip.props.forceOpen).toBe(false);
        }
    });

    it("rendering asks for nothing: a hover that never opens sends nothing", async () => {
        for (let i = 0; i < 50; i++) deep(P.mentionName(ORIGINAL, "王小明", { id: `u${i}` }));
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });

    it("passing over a name (less than the rest time) shows nothing and sends nothing, however many names it crosses", async () => {
        const names = ["王小明", "Дмитрий", "김민준", "محمد", "さくら"];
        for (const name of names) {
            const { target } = hoverParts(deep(P.mentionName(ORIGINAL, name, { id: "u2" })));
            target.props.onMouseEnter();
            await vi.advanceTimersByTimeAsync(NAME_TIP_DWELL_MS - 1);
            expect(hoverParts(deep(P.mentionName(ORIGINAL, name, { id: "u2" }))).tooltip.props.forceOpen, name).toBe(false);
            target.props.onMouseLeave();
        }
        await settle(60_000);
        for (const name of names) expect(hoverParts(deep(P.mentionName(ORIGINAL, name, { id: "u2" }))).tooltip.props.forceOpen, name).toBe(false);
        expect(anyNameCalls()).toEqual([]);
    });

    it("resting on a name asks ✦ once, forced (never skipped); nothing shows while it waits, then \"Translation: ✦ …\", with no button", async () => {
        const render = () => hoverParts(deep(P.messageAuthorName("王小明", "王小明", { message: { author: { id: "u2" } } })));
        await rest(render().target);
        // Waiting: no "Translation: …" that might turn out to be nothing.
        expect(render().tooltip.props.forceOpen).toBe(false);
        await settle();
        const shown = render();
        expect(shown.tooltip.props.forceOpen).toBe(true);
        expect(text(shown.tip)).toBe("Translation: ✦ Wang Xiaoming");
        expect(askButton(shown.tip)).toBeUndefined();
        const sent = nameCalls("relay", "王小明");
        expect(sent).toHaveLength(1);
        expect(JSON.parse(sent[0]![2]).force).toBe(true);
        // The original is never replaced.
        expect(shown.target.children).toEqual(["王小明"]);
    });

    it("cached by text: another place, another hover, nothing more is sent", async () => {
        await rest(hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }))).target);
        deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }));
        await settle();
        for (const [out] of everyPlace(ORIGINAL, "王小明", "u3")) {
            await rest(hoverParts(deep(out)).target);
            expect(text(hoverParts(deep(out)).tip)).toBe("Translation: ✦ Wang Xiaoming");
        }
        await settle(60_000);
        expect(anyNameCalls()).toHaveLength(1);
    });

    it("leaving closes it after a short grace; moving onto the tooltip keeps it open; a click on the name closes it", async () => {
        const render = () => hoverParts(deep(P.mentionName("@王小明", "王小明", { id: "u2" })));
        await rest(render().target);
        // Opening re-renders the name (React would), which asks for it.
        render();
        await settle();
        render().target.props.onMouseLeave();
        expect(render().tooltip.props.forceOpen).toBe(true);
        // Onto the tooltip within the grace: still open.
        await vi.advanceTimersByTimeAsync(NAME_TIP_GRACE_MS - 50);
        expect(render().tooltip.props.forceOpen).toBe(true);
        findNode(render().tip, n => n?.props?.["data-subline-name-tip"] === "").props.onMouseEnter();
        await vi.advanceTimersByTimeAsync(NAME_TIP_GRACE_MS * 3);
        expect(render().tooltip.props.forceOpen).toBe(true);
        // Off the tooltip: closed after the grace.
        findNode(render().tip, n => n?.props?.["data-subline-name-tip"] === "").props.onMouseLeave();
        await vi.advanceTimersByTimeAsync(NAME_TIP_GRACE_MS + 1);
        expect(render().tooltip.props.forceOpen).toBe(false);
        await rest(render().target);
        expect(render().tooltip.props.forceOpen).toBe(true);
        render().target.props.onClick();
        expect(render().tooltip.props.forceOpen).toBe(false);
    });

    it("a click before the rest time is up opens nothing (the popout opens, not the tooltip)", async () => {
        const render = () => hoverParts(deep(P.mentionName("@王小明", "王小明", { id: "u2" })));
        render().target.props.onMouseEnter();
        render().target.props.onClick();
        await settle(60_000);
        expect(render().tooltip.props.forceOpen).toBe(false);
        expect(anyNameCalls()).toEqual([]);
    });

    it("✦ says it is the reader's language: the tooltip never opens, nothing is shown, and it is not asked again", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, skip: true }))
        }));
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" })));
        await rest(render().target);
        render();
        await settle();
        expect(render().tooltip.props.forceOpen).toBe(false);
        expect(askButton(render().tip)).toBeUndefined();
        render();
        await settle(60_000);
        expect(anyNameCalls()).toHaveLength(1);
    });

    it("an empty answer, or one that only hands the name back (case, symbols, fonts aside): the tooltip never opens", async () => {
        const answers: Record<string, string> = {
            "Дмитрий ❀⋆˙": "ДМИТРИЙ",
            "王小明": "  ",
            "김민준": "",
            "Карито": "✦ карито ❀⋆˙"
        };
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "ru", text: answers[m.text] ?? "?", skip: false }))
        }));
        for (const name of Object.keys(answers)) {
            const render = () => hoverParts(deep(P.mentionName(ORIGINAL, name, { id: "u2" })));
            await rest(render().target);
            render();
            await settle();
            expect(render().tooltip.props.forceOpen, name).toBe(false);
            render().target.props.onMouseLeave();
            await settle(1_000);
        }
    });

    it("the relay failing (network, 429, a thrown IPC) never throws out of a place, and the name stays", async () => {
        for (const fail of [
            () => native.translateBatch.mockRejectedValue(new Error("offline")),
            () => native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 429", retryAfterMs: 30_000 }),
            () => native.translateBatch.mockResolvedValue({ ok: false, error: "relay: HTTP 503" })
        ]) {
            fail();
            const render = () => hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" })));
            await rest(render().target);
            render();
            await settle();
            const after = render();
            expect(after.target.children).toEqual([ORIGINAL]);
            expect(after.tooltip.props.forceOpen).toBe(false);
            after.target.props.onMouseLeave();
            await settle(1_000);
        }
    });
});

describe("a name in the reader's own script: nothing at all (owner rule 3)", () => {
    const OWN = ["Rose", "Carito ❀⋆˙", "✦ Carito ❀⋆˙", "𝓒𝓪𝓻𝓲𝓽𝓸", "Ｃａｒｉｔｏ", "Luna ツ", "Lυηα", "ꕤ carito ꕤ", "🌸✨", "2007"];

    for (const plan of ["✦ off", "✦ on"] as const) {
        it(`${plan}: every place hands back Discord's own value, no profile line at all, and nothing is ever sent`, async () => {
            if (plan === "✦ off") await automatic();
            else ai();
            for (const name of OWN) {
                for (const [out, own] of everyPlace(ORIGINAL, name)) expect(out, name).toBe(own);
                expect(P.profileNameLine({ user: { id: "u2", username: "carito" }, displayName: name }), name).toBeNull();
            }
            await settle(60_000);
            expect(anyNameCalls()).toEqual([]);
        });
    }

    it("a Japanese reader: kanji and kana names are nothing; a Hangul one gets its hover", async () => {
        ai();
        settings.store.targetLang = "ja";
        for (const name of ["山田太郎", "さくら🌸", "サクラ❀", "surfer_05", "Carito ❀⋆˙"]) {
            for (const [out, own] of everyPlace(ORIGINAL, name)) expect(out, name).toBe(own);
            // No username: a username is Latin, which a Japanese reader does not read.
            expect(P.profileNameLine({ user: { id: "u2" }, displayName: name }), name).toBeNull();
        }
        expect(hoverParts(deep(P.mentionName(ORIGINAL, "김민준", { id: "u2" }))).tooltip).toBeDefined();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });

    it("a Russian reader: Cyrillic and Latin names are nothing; a Han one gets its hover", async () => {
        ai();
        settings.store.targetLang = "ru";
        for (const name of ["Дмитрий", "✦ Дима ❀⋆˙", "surfer_05", "Carito ❀⋆˙"]) {
            for (const [out, own] of everyPlace(ORIGINAL, name)) expect(out, name).toBe(own);
            expect(P.profileNameLine({ user: { id: "u2", username: "дима" }, displayName: name }), name).toBeNull();
        }
        expect(hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" }))).tooltip).toBeDefined();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });
});

/** ✦ reads "Luna" as Spanish and gives its meaning. */
function answerLunaAsMoon() {
    native.translateBatch.mockImplementation(async (_engine: string, _k: string, payload: string) => ({
        ok: true,
        results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "es", text: "Moon (AI)", skip: false }))
    }));
}

/** The same text as a custom status: an ordinary surface, translated and cached by text. */
async function lunaAsStatus() {
    answerLunaAsMoon();
    __surfaceService()!.want("Luna");
    await settle(60_000);
    for (let i = 0; i < 3; i++) { __surfaceService()!.want("Luna"); await settle(60_000); }
}

describe("a name in the reader's own script never shows a meaning (decision 9)", () => {
    it("the status's ✦ stays off the card and every place, before or after a restart, and no ✦ is offered", async () => {
        ai();
        await lunaAsStatus();
        expect(__surfaceService()!.peek("Luna", false)?.quality?.text).toBe("Moon (AI)");
        const props = { user: { id: "u2", username: "luna" }, displayName: "Luna" };
        expect(P.profileNameLine(props)).toBeNull();
        for (const [out, own] of everyPlace(ORIGINAL, "Luna")) expect(out).toBe(own);
        // The cache is persisted: after a restart it is still not a name's line.
        await restart(ai);
        await settle(5_000);
        expect(__surfaceService()!.peek("Luna", false)?.quality?.text).toBe("Moon (AI)");
        // Names keep their own answers: the status's ✦ is never a name's.
        expect(__surfaceService()!.peek("Luna")).toBeNull();
        expect(P.profileNameLine(props)).toBeNull();
    });
});

describe("the reading language changes (worst case)", () => {
    it("a hover placed for an English reader asks nothing and shows nothing once the reader reads Russian", async () => {
        ai();
        const element = P.mentionName(ORIGINAL, "Дмитрий", { id: "u2" });
        expect(hoverParts(deep(element)).tooltip).toBeDefined();
        settings.store.targetLang = "ru";
        // Rendered again (a translation landed elsewhere, say): Discord's own child only.
        expect(deep(element)).toEqual(ORIGINAL);
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });

    it("a profile line placed for an English reader renders nothing for a Russian one, and asks nothing", async () => {
        ai();
        const element = P.profileNameLine({ user: { id: "u2", username: "dima" }, displayName: "Дмитрий" });
        expect(element).not.toBeNull();
        settings.store.targetLang = "ru";
        expect(deep(element)).toBeNull();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });

    it("the other way: a Cyrillic name, untouched for a Russian reader, gets its hover for a Japanese one", async () => {
        ai();
        settings.store.targetLang = "ru";
        expect(P.mentionName(ORIGINAL, "Сергей", { id: "u2" })).toBe(ORIGINAL);
        settings.store.targetLang = "ja";
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, "Сергей", { id: "u2" })));
        await rest(render().target);
        render();
        await settle();
        expect(nameCalls("relay", "Сергей")).toHaveLength(1);
    });

    it("a Latin name stays untouched when the reader switches to Japanese or Russian: no hover, no line, no request", async () => {
        ai();
        for (const code of ["ja", "ru"]) {
            settings.store.targetLang = code;
            for (const name of ["surfer_05", "Carito ❀⋆˙"]) {
                for (const [out, own] of everyPlace(ORIGINAL, name)) expect(out, `${code}: ${name}`).toBe(own);
                expect(P.profileNameLine({ user: { id: "u2", username: "surfer_05" }, displayName: name }), `${code}: ${name}`).toBeNull();
            }
        }
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });
});

describe("each name's tooltip is its own", () => {
    beforeEach(() => ai());

    it("resting on one name opens its tooltip only; the others on screen stay closed", async () => {
        const a = () => hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" })));
        const b = () => hoverParts(deep(P.mentionName(ORIGINAL, "Дмитрий", { id: "u3" })));
        a(); b();
        await rest(a().target);
        a();
        await settle();
        expect(a().tooltip.props.forceOpen).toBe(true);
        expect(b().tooltip.props.forceOpen).toBe(false);
        expect(nameCalls("relay", "Дмитрий")).toEqual([]);
        // Moving to the other name: it opens once the pointer rests there, the first closes.
        a().target.props.onMouseLeave();
        await rest(b().target);
        b();
        await settle();
        expect(b().tooltip.props.forceOpen).toBe(true);
        expect(a().tooltip.props.forceOpen).toBe(false);
    });

    it("the tooltip takes pointer events (exactly false), so its ✦ can be clicked", () => {
        const { tooltip } = hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" })));
        expect(tooltip.props.disableTooltipPointerEvents).toBe(false);
    });

    it("stopping the plugin closes an open tooltip and drops a pending rest: a restart shows none open", async () => {
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" })));
        await rest(render().target);
        render();
        await settle();
        expect(render().tooltip.props.forceOpen).toBe(true);
        const other = () => hoverParts(deep(P.mentionName(ORIGINAL, "Дмитрий", { id: "u3" })));
        other().target.props.onMouseEnter();
        await restart(ai);
        await settle(60_000);
        expect(render().tooltip.props.forceOpen).toBe(false);
        expect(other().tooltip.props.forceOpen).toBe(false);
        expect(nameCalls("relay", "Дмитрий")).toEqual([]);
    });
});

describe("✦ on a click: runes-only names (case 28, owner decision 2026-10-16)", () => {
    beforeEach(() => ai());
    const RUNES = "ᚠᚩᚱᛗᚢᚾᛞ";

    // The plugin side only: this checks the surfaces' local allowance is
    // spent. The relay counts the request in the plan's daily count like any
    // other relay request (relay/src/index.ts serveBatch).
    it("a runic name is never sent by itself; it offers ✦ alone at once, and ✦ sends one FORCED request and gives the AI's reading", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "non", text: "Formund", skip: false }))
        }));
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, RUNES, { id: "u2" })));
        await rest(render().target);
        render();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
        expect(text(render().tip)).toBe("Translation: ✦");
        const ask = askButton(render().tip);
        // A press on ✦ never reaches Discord's handlers around the name
        // either (the popout opens on mousedown or pointerdown).
        for (const handler of ["onMouseDown", "onPointerDown", "onKeyDown"]) {
            const down = { stopped: 0, stopPropagation() { down.stopped++; }, preventDefault() { } };
            ask.props[handler](down);
            expect(down.stopped, handler).toBe(1);
        }
        expect(anyNameCalls()).toEqual([]);
        const e = { stopped: 0, prevented: 0, stopPropagation() { e.stopped++; }, preventDefault() { e.prevented++; } };
        ask.props.onClick(e);
        expect(e.stopped).toBe(1);
        expect(text(render().tip)).toBe("Translation: ✦ …");
        await settle();
        const relay = nameCalls("relay", RUNES);
        expect(relay).toHaveLength(1);
        const payload = JSON.parse(relay[0][2]);
        expect(payload.force).toBe(true);
        expect(payload.mode).toBeUndefined();
        expect(payload.messages).toHaveLength(1);
        expect(text(render().tip)).toBe("Translation: ✦ Formund");
        expect(askButton(render().tip)).toBeUndefined();
        expect(await DataStore.get(SURFACE_BUDGET_KEY)).toEqual({ day: utcDay(Date.now()), used: 2 });
    });

    it("one or two runes in a name are decoration: no hover at all", async () => {
        for (const name of ["ᛟ", "ᛟᛟ", "✧ᛟ✧"]) {
            const out = P.mentionName(ORIGINAL, name, { id: "u2" });
            expect(out, name).toBe(ORIGINAL);
        }
    });

    it("the AI cannot read it either: the tooltip closes, and ✦ is not offered again", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "en", text: m.text, skip: false }))
        }));
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, RUNES, { id: "u2" })));
        await rest(render().target);
        render();
        await settle();
        askButton(render().tip).props.onClick(CLICK);
        await settle();
        expect(render().tooltip.props.forceOpen).toBe(false);
        expect(askButton(render().tip)).toBeUndefined();
        expect(nameCalls("relay")).toHaveLength(1);
    });

    it("an ordinary surface ✦ (a status) goes to the relay WITHOUT force, so the relay can still skip it", async () => {
        await lunaAsStatus();
        const relay = native.translateBatch.mock.calls.filter(c => c[0] === "relay");
        expect(relay.length).toBeGreaterThan(0);
        for (const c of relay) expect(JSON.parse(c[2])).not.toHaveProperty("force");
    });

    it("a name's forced ✦ and a status's unforced ✦ asked together leave in separate payloads", async () => {
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, RUNES, { id: "u2" })));
        await rest(render().target);
        render();
        await settle();
        // A status's ✦ and the name's ✦ click wait in the same ✦ queue, in
        // the same moment: they still leave as two requests.
        __surfaceService()!.want("Bonjour à tous");
        askButton(render().tip).props.onClick(CLICK);
        expect(__surfaceService()!.waiting("Bonjour à tous", false)).toBe(true);
        expect(__surfaceService()!.waiting(RUNES)).toBe(true);
        await settle(120_000);
        const relay = native.translateBatch.mock.calls.filter(c => c[0] === "relay").map(c => JSON.parse(c[2]));
        const named = relay.filter(p => p.messages.some((m: any) => m.text === RUNES));
        const status = relay.filter(p => p.messages.some((m: any) => m.text === "Bonjour à tous"));
        expect(named).toHaveLength(1);
        expect(status.length).toBeGreaterThan(0);
        for (const p of named) {
            expect(p.force).toBe(true);
            expect(p.messages.map((m: any) => m.text)).toEqual([RUNES]);
        }
        for (const p of status) {
            expect(p).not.toHaveProperty("force");
            expect(p.messages.map((m: any) => m.text)).not.toContain(RUNES);
        }
    });

    it("once today's surfaces allowance is spent: no ✦ offered, no tooltip, nothing goes to the relay", async () => {
        await DataStore.set(SURFACE_BUDGET_KEY, { day: utcDay(Date.now()), used: SURFACE_DAILY_BUDGET });
        await restart(ai);
        // A runes-only name can only ever be asked by a click: no hover at all.
        expect(P.mentionName(ORIGINAL, RUNES, { id: "u2" })).toBe(ORIGINAL);
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, "王小明", { id: "u2" })));
        await rest(render().target);
        render();
        await settle(60_000);
        expect(render().tooltip.props.forceOpen).toBe(false);
        expect(askButton(render().tip)).toBeUndefined();
        expect(anyNameCalls()).toEqual([]);
    });
});

describe("the profile card (case 30)", () => {
    beforeEach(() => ai());

    it("inline under the name: the name and the pronouns translated by ✦ by themselves, small and grey", async () => {
        const props = { user: { id: "u2", username: "wang" }, displayName: "王小明", pronouns: "他/他" };
        deep(P.profileNameLine(props));
        // Nothing while ✦ is on its way.
        expect(deep(P.profileNameLine(props))).toBeNull();
        await settle();
        const line = deep(P.profileNameLine(props));
        expect(line.props["data-subline-surface"]).toBe("profile-names");
        expect(line.props.style.color).toBe("var(--text-muted)");
        expect(text(line)).toBe("✦ Wang Xiaoming · he/him");
        expect(askButton(line)).toBeUndefined();
        expect(nameCalls("relay", "王小明")).toHaveLength(1);
        expect(nameCalls("relay", "他/他")).toHaveLength(1);
    });

    it("pronouns ✦ says are in the reader's language: nothing for them", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true,
            results: JSON.parse(payload).messages.map((m: any) => m.text === "he/him"
                ? { id: m.id, skip: true }
                : { id: m.id, lang: "zh", text: "Wang Xiaoming", skip: false })
        }));
        const props = { user: { id: "u2", username: "wang" }, displayName: "王小明", pronouns: "he/him" };
        deep(P.profileNameLine(props));
        await settle();
        expect(text(deep(P.profileNameLine(props)))).toBe("✦ Wang Xiaoming");
    });

    it("free-text pronouns in a Latin language the reader does not read are translated; the Latin name is not", async () => {
        settings.store.targetLang = "es";
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "en", text: "soy un concepto de discord", skip: false }))
        }));
        const props = { user: { id: "u2", username: "whoiscaritochan" }, displayName: "Carito ❀⋆˙", pronouns: "i'm a discord concept" };
        deep(P.profileNameLine(props));
        await settle();
        expect(text(deep(P.profileNameLine(props)))).toBe("✦ soy un concepto de discord");
        expect(native.translateBatch.mock.calls.flatMap(c => JSON.parse(c[2]).messages.map((m: any) => m.text))).toEqual(["i'm a discord concept"]);
    });

    it("a Latin name with pronouns in another script: the line has the pronouns only, and the name is never sent", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "ru", text: "she/her", skip: false }))
        }));
        const props = { user: { id: "u2", username: "carito" }, displayName: "Carito ❀⋆˙", pronouns: "она/её" };
        deep(P.profileNameLine(props));
        await settle();
        expect(text(deep(P.profileNameLine(props)))).toBe("✦ she/her");
        expect(nameCalls("relay", "Carito ❀⋆˙")).toEqual([]);
        expect(native.translateBatch.mock.calls.flatMap(c => JSON.parse(c[2]).messages.map((m: any) => m.text))).toEqual(["она/её"]);
    });

    it("a ✦ that hands the name back, or the pronouns back, says nothing; two names with one translation show it once", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true,
            results: JSON.parse(payload).messages.map((m: any) => ({
                id: m.id, lang: "zh", skip: false,
                // The name and the pronouns come back unchanged, not as a skip.
                text: ({ "王 小明": "Wang Xiaoming", "王小明": "Wang Xiaoming", "李": "李", "他/他": "他/他" } as Record<string, string>)[m.text] ?? `AI ${m.text}`
            }))
        }));
        const echo = { user: { id: "u2", username: "wang" }, displayName: "李", pronouns: "他/他" };
        deep(P.profileNameLine(echo));
        await settle();
        expect(deep(P.profileNameLine(echo))).toBeNull();
        const twins = { user: { id: "u2", username: "王 小明" }, displayName: "王小明" };
        deep(P.profileNameLine(twins));
        await settle();
        expect(text(deep(P.profileNameLine(twins)))).toBe("✦ Wang Xiaoming");
    });

    it("a runic display name gets \"Translation: ✦\" on the card, never sent by itself; ✦ gives the AI's reading", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "non", text: "Formund", skip: false }))
        }));
        const props = { user: { id: "u2", username: "tha_supremo" }, displayName: "ᚠᚩᚱᛗᚢᚾᛞ" };
        deep(P.profileNameLine(props));
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
        const line = deep(P.profileNameLine(props));
        expect(text(line)).toBe("Translation:✦");
        askButton(line).props.onClick(CLICK);
        expect(text(deep(P.profileNameLine(props)))).toBe("Translation: ✦ …");
        await settle();
        expect(nameCalls("relay", "ᚠᚩᚱᛗᚢᚾᛞ")).toHaveLength(1);
        expect(text(deep(P.profileNameLine(props)))).toBe("✦ Formund");
    });

    it("a runic name beside a readable one: one ✦ on the line, at its end, for the runes only", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true, results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "zh", text: m.text === "王小明" ? "Wang Xiaoming" : "Formund", skip: false }))
        }));
        const props = { user: { id: "u2", username: "ᚠᚩᚱᛗᚢᚾᛞ" }, displayName: "王小明" };
        deep(P.profileNameLine(props));
        await settle();
        const line = deep(P.profileNameLine(props));
        expect(text(line)).toBe("✦ Wang Xiaoming✦");
        expect(findAll(line, n => n?.props?.["data-subline-ask-ai"] === "")).toHaveLength(1);
        askButton(line).props.onClick(CLICK);
        await settle();
        expect(nameCalls("relay", "ᚠᚩᚱᛗᚢᚾᛞ")).toHaveLength(1);
        expect(text(deep(P.profileNameLine(props)))).toBe("✦ Wang Xiaoming · Formund");
        expect(askButton(deep(P.profileNameLine(props)))).toBeUndefined();
    });

    it("the card's ✦ press never reaches Discord's handlers", async () => {
        const props = { user: { id: "u2", username: "tha_supremo" }, displayName: "ᚠᚩᚱᛗᚢᚾᛞ" };
        deep(P.profileNameLine(props));
        await settle();
        const ask = askButton(deep(P.profileNameLine(props)));
        for (const handler of ["onMouseDown", "onPointerDown", "onKeyDown", "onClick"]) {
            const e = { stopped: 0, stopPropagation() { e.stopped++; }, preventDefault() { } };
            ask.props[handler](e);
            expect(e.stopped, handler).toBe(1);
        }
    });

    it("the reader's own profile: nothing", async () => {
        __stubSetCurrentUser({ id: "me", username: "me" });
        expect(P.profileNameLine({ user: { id: "me", username: "wang" }, displayName: "王小明", pronouns: "他/他" })).toBeNull();
        await settle(60_000);
        expect(anyNameCalls()).toEqual([]);
    });

    it("nothing to show: Discord's card, with nothing appended", async () => {
        expect(P.profileNameLine({ user: { id: "u2", username: "rose" }, displayName: "🌸" })).toBeNull();
        expect(P.profileNameLine({ user: { id: "u2" }, displayName: "🌸" })).toBeNull();
        expect(P.profileNameLine({})).toBeNull();
        expect(P.profileNameLine(undefined)).toBeNull();
    });
});

describe("fancy fonts (case 32)", () => {
    it("a Latin name in a font, for a Latin reader: untouched everywhere and never sent", async () => {
        ai();
        for (const [out, own] of everyPlace(ORIGINAL, "𝓓𝓶𝓲𝓽𝓻𝔂")) expect(out).toBe(own);
        expect(P.profileNameLine({ user: { id: "u2" }, displayName: "𝓓𝓶𝓲𝓽𝓻𝔂" })).toBeNull();
        await settle(60_000);
        expect(nameCalls("relay")).toEqual([]);
    });

    it("a decorated or look-alike Latin name, for a Latin reader: untouched everywhere and never sent", async () => {
        ai();
        for (const name of ["Luna ツ", "メLuna", "Lυηα", "xX_ѕℓαуєя_Xx"]) {
            for (const [out, own] of everyPlace(ORIGINAL, name)) expect(out, name).toBe(own);
            expect(P.profileNameLine({ user: { id: "u2", username: "luna" }, displayName: name }), name).toBeNull();
        }
        await settle(60_000);
        expect(nameCalls("relay")).toEqual([]);
    });

    it("beside another script, a font name is sent decoded, never as the font", async () => {
        ai();
        settings.store.targetLang = "ru";
        const render = () => hoverParts(deep(P.mentionName(ORIGINAL, "𝓓𝓶𝓲𝓽𝓻𝔂 | 王小明", { id: "u2" })));
        await rest(render().target);
        render();
        await settle();
        expect(nameCalls("relay", "Dmitry | 王小明")).toHaveLength(1);
        expect(nameCalls("relay", "𝓓𝓶𝓲𝓽𝓻𝔂 | 王小明")).toEqual([]);
        expect(text(render().tip)).toBe("Translation: ✦ AI Dmitry | 王小明");
    });
});

describe("whose name, and which places", () => {
    beforeEach(() => ai());

    it("the reader's own name is never wrapped", () => {
        __stubSetCurrentUser({ id: "me", username: "me" });
        for (const [out, own] of everyPlace(ORIGINAL, "王小明", "me")) expect(out).toBe(own);
    });

    it("a reply preview with no message author: the reader's own name, from userOverride, is never wrapped", () => {
        __stubSetCurrentUser({ id: "me", username: "me" });
        expect(P.messageAuthorName(ORIGINAL, "王小明", { userOverride: { id: "me" } })).toBe(ORIGINAL);
        expect(hoverParts(deep(P.messageAuthorName(ORIGINAL, "王小明", { userOverride: { id: "u2" } }))).tooltip).toBeDefined();
    });

    it("where the reader is PICKING (the member list, the DM list, a voice channel): no handler at all, so nothing is ever wrapped or sent", () => {
        for (const gone of ["memberListName", "dmListName", "voiceUserName"]) expect(P[gone], gone).toBeUndefined();
    });
});

describe("Discord must never break (worst cases)", () => {
    beforeEach(() => ai());

    it("whatever Discord hands over, every place returns its own value and never throws", () => {
        const throwing = new Proxy({}, { get() { throw new Error("boom"); } });
        const odd: unknown[] = [undefined, null, 0, "", {}, [], throwing];
        for (const v of odd) {
            expect(() => P.messageAuthorName(ORIGINAL, v, v)).not.toThrow();
            expect(P.messageAuthorName(ORIGINAL, v, v)).toBe(ORIGINAL);
            expect(P.mentionName(ORIGINAL, v, v)).toBe(ORIGINAL);
            expect(P.profileNameLine(v)).toBeNull();
        }
        // A null or missing child is handed back as it is.
        expect(P.mentionName(null, "王小明", { id: "u2" })).toBeNull();
        expect(P.mentionName(undefined, "王小明", { id: "u2" })).toBeUndefined();
    });

    it("a user record that throws on a read (Discord still building it) hands back Discord's value", () => {
        expect(P.mentionName(ORIGINAL, "王小明", throwingUser())).toBe(ORIGINAL);
        expect(P.profileNameLine({ get user(): unknown { throw new Error("boom"); } })).toBeNull();
    });

    it("a throwing user store (Discord still loading) never throws out of a place", () => {
        vi.spyOn(UserStore, "getCurrentUser").mockImplementation(() => { throw new Error("not ready"); });
        expect(() => P.mentionName(ORIGINAL, "王小明", { id: "u2" })).not.toThrow();
        expect(() => P.profileNameLine({ user: { id: "u2" }, displayName: "王小明" })).not.toThrow();
    });

    it("the plugin stopped (no service) while a hover is still mounted: Discord's child, untouched", () => {
        const element = P.mentionName(ORIGINAL, "王小明", { id: "u2" });
        plugin.stop!();
        expect(__surfaceService()).toBeNull();
        expect(deep(element)).toEqual(ORIGINAL);
    });

    it("the surface service throwing inside a hover renders Discord's child", () => {
        const element = P.mentionName(ORIGINAL, "王小明", { id: "u2" });
        vi.spyOn(__surfaceService()!, "peek").mockImplementation(() => { throw new Error("boom"); });
        expect(deep(element)).toEqual(ORIGINAL);
    });

    it("Discord's Tooltip throwing as it renders (a changed contract): every one of the places still shows Discord's own name", () => {
        const places: [string, () => any, unknown][] = [
            ["message author", () => P.messageAuthorName(ORIGINAL, "王小明", { message: { author: { id: "u2" } } }), ORIGINAL],
            ["mention", () => P.mentionName(ORIGINAL, "王小明", { id: "u2" }), ORIGINAL],
            ["reply preview author", () => P.messageAuthorName(ORIGINAL, "王小明", { userOverride: { id: "u2" } }), ORIGINAL]
        ];
        for (const [where, place, original] of places) {
            const element = place();
            // A hover was placed (not Discord's value handed straight back).
            expect(element, where).not.toBe(original);
            expect(hoverParts(deep(element)).tooltip, where).toBeDefined();
            caught.length = 0;
            __stubTooltipThrows();
            let out: any;
            expect(() => { out = deep(element); }, where).not.toThrow();
            expect(out, where).toEqual(original);
            expect(caught, where).toHaveLength(1);
            __stubTooltipThrows(false);
        }
    });

    it("the profile line sits inside its own boundary: its ✦ throwing as it renders leaves Discord's card untouched", async () => {
        await restart(() => DataStore.setEntitlementForTest({ automatic: true, ai: true, tokenExpiresAt: Date.now() + 7 * DAY_MS }));
        ai();
        const element = P.profileNameLine({ user: { id: "u2" }, displayName: "ᚠᚩᚱᛗᚢᚾᛞ" });
        const boundary = element.type(element.props);
        expect(boundary.type).toBe(ErrorBoundary);
        deep(element);
        await settle();
        // Rendered normally, the line is there, with its ✦ (runes, ✦ on).
        expect(findNode(deep(element), n => n?.props?.["data-subline-ask-ai"] === "")).toBeDefined();
        // The ✦ is a child the line's own try does not cover.
        const was = Object.getOwnPropertyDescriptor(NAMES_COPY, "askAi")!;
        Object.defineProperty(NAMES_COPY, "askAi", { get() { throw new Error("boom"); }, configurable: true });
        try {
            caught.length = 0;
            let out: any = "unset";
            expect(() => { out = deep(element); }).not.toThrow();
            expect(out).toBeNull();
            expect(caught).toHaveLength(1);
        } finally {
            Object.defineProperty(NAMES_COPY, "askAi", was);
        }
    });

    it("a name's ✦ throwing as it renders (inside Discord's tooltip): Discord's own name", async () => {
        await restart(() => DataStore.setEntitlementForTest({ automatic: true, ai: true, tokenExpiresAt: Date.now() + 7 * DAY_MS }));
        ai();
        const element = P.mentionName(ORIGINAL, "ᚠᚩᚱᛗᚢᚾᛞ", { id: "u2" });
        await rest(hoverParts(deep(element)).target);
        deep(element);
        await settle();
        // Rendered normally, the ✦ is in the tooltip (runes, ✦ on).
        __stubTooltipRendersText();
        expect(findNode(deep(element), n => n?.props?.["data-subline-ask-ai"] === "")).toBeDefined();
        const was = Object.getOwnPropertyDescriptor(NAMES_COPY, "askAi")!;
        Object.defineProperty(NAMES_COPY, "askAi", { get() { throw new Error("boom"); }, configurable: true });
        try {
            caught.length = 0;
            let out: any = "unset";
            expect(() => { out = deep(element); }).not.toThrow();
            expect(out).toEqual(ORIGINAL);
            expect(caught).toHaveLength(1);
        } finally {
            Object.defineProperty(NAMES_COPY, "askAi", was);
        }
    });

    it("the surface service throwing inside the profile line renders nothing", () => {
        const element = P.profileNameLine({ user: { id: "u2" }, displayName: "王小明" });
        vi.spyOn(__surfaceService()!, "want").mockImplementation(() => { throw new Error("boom"); });
        expect(deep(element)).toBeNull();
    });
});

/** A user whose id throws when read. */
function throwingUser() {
    return { get id(): string { throw new Error("boom"); } };
}
