import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Must exist before index.tsx's module body runs (see index.test.ts).
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const relayPatchHealth = vi.fn().mockResolvedValue(true);
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayPatchHealth } }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayPatchHealth };
});

import plugin from "../index";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { INLINE_REPLACEMENTS, SURFACE_PATCHES } from "../surfaces/patches";
import { __resetGuardCatches, __setGuardProbe, guardCatchesSoFar, SurfaceBoundary, SYM_GUARDED } from "../surfaces/guard";
import ErrorBoundary from "./stubs/components-errorboundary";
import * as DataStore from "./stubs/api-datastore";
import { __resetSettings } from "./stubs/api-settings";
import { __resetWebpackCommon, __stubSetSelectedChannel, React } from "./stubs/webpack-common";

/**
 * EVERY PATCHED-IN PIECE IS CRASH-GUARDED (surfaces/guard.tsx). A handler
 * Discord's code calls hands Discord its own value on ANY throw, and every
 * element it returns renders Discord's own value if it throws while it
 * renders. A patch that calls an unguarded handler fails here.
 */

const P = plugin as any;
const ORIGINAL = { type: "discord-original", props: {}, children: [] };
const GUILD_CHANNEL = { id: "c1", guild_id: "g1", name: "Hilfe beim Kochen" };
const BIO_EL = { type: "discord-bio", props: { userId: "u2", userBio: "Ich liebe Pizza" }, children: [] };
const PARSE = (t: string) => [`<${t}>`];

/** Every $self handler a patch calls, with what Discord hands it and what Discord had there. */
const CASES: Record<string, { args: () => unknown[]; fallback: (args: unknown[]) => unknown; }> = {
    wrapParser: { args: () => ["topic", PARSE], fallback: a => a[1] },
    stageTopicProps: { args: () => ["Bühne für alle heute", GUILD_CHANNEL], fallback: a => ({ children: a[0] }) },
    threadTitleProps: { args: () => ["Wie repariere ich mein Fahrrad?", GUILD_CHANNEL], fallback: a => ({ children: a[0] }) },
    forumTitleChildren: { args: () => [ORIGINAL, GUILD_CHANNEL], fallback: a => a[0] },
    forumTagChildren: { args: () => ["Hilfe gesucht"], fallback: a => a[0] },
    statusTextChildren: { args: () => [ORIGINAL, "Bin gleich zurück"], fallback: a => a[0] },
    bioInPlace: { args: () => [BIO_EL, "Ich liebe Pizza"], fallback: a => a[0] },
    onboardingHeading: { args: () => [ORIGINAL, { title: "Was spielst du gern?", options: [] }], fallback: a => a[0] },
    onboardingOptionLines: { args: () => [{ title: "Rollenspiele", description: "Lange Abende mit Freunden" }], fallback: () => null },
    statusBubbleText: { args: () => ["Bin gleich zurück", { sublineUser: "u2" }], fallback: a => a[0] },
    useSurfaceVersion: { args: () => [], fallback: () => 0 },
    replyQuoteChildren: {
        args: () => [ORIGINAL, { referencedMessage: { message: { id: "q1", channel_id: "c1", content: "Kommst du heute Abend?", author: { id: "u2" } } } }],
        fallback: a => a[0]
    },
    messageAuthorName: { args: () => [ORIGINAL, "王小明", { message: { author: { id: "u2" } } }], fallback: a => a[0] },
    mentionName: { args: () => ["@王小明", "王小明", { id: "u2" }], fallback: a => a[0] },
    profileNameLine: { args: () => [{ user: { id: "u2", username: "wang" }, displayName: "王小明", pronouns: "他" }], fallback: () => null },
    newMessagesBarSummary: { args: () => [{ content: "139 new messages since 4:55 PM", channelId: "123456789012345678" }], fallback: () => null },
    chatSummaryPanel: { args: () => [{ id: "123456789012345678", guild_id: "1", type: 2 }], fallback: () => null }
};

/** Every `$self.<name>` in every replacement, and the replacements with none. */
function patchCalls() {
    const handlers = new Set<string>();
    const inline: string[] = [];
    for (const p of SURFACE_PATCHES) {
        for (const r of p.replacement) {
            const names = [...r.replace.matchAll(/\$self\.([A-Za-z0-9_$]+)/g)].map(m => m[1]!);
            if (names.length === 0) inline.push(r.replace);
            for (const n of names) handlers.add(n);
        }
    }
    return { handlers: [...handlers].sort(), inline };
}

/** A value that throws on every read: a record Discord changed or is still building. */
function throwing(): any {
    const boom = () => { throw new Error("boom"); };
    return new Proxy({}, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom });
}

/** Render a tree all the way down, with Vencord's ErrorBoundary semantics (catch, onError, fallback with wrappedProps). */
function render(node: any): any {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(render);
    if (node.type === ErrorBoundary) {
        let kids = node.children;
        while (Array.isArray(kids) && kids.length === 1) kids = kids[0];
        try {
            return render(kids);
        } catch (error) {
            node.props?.onError?.({ error, errorInfo: {}, props: node.props?.wrappedProps });
            const fallback = node.props?.fallback;
            return typeof fallback === "function" ? render(fallback({ wrappedProps: node.props?.wrappedProps, error })) : null;
        }
    }
    if (typeof node.type === "function") return render(node.type({ ...(node.props ?? {}), children: node.children }));
    return { ...node, children: render(node.children) };
}

async function settle(ms = 5_000) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 30; i++) await Promise.resolve();
}

function answerEverything() {
    native.translateBatch.mockImplementation(async (engine: string, _key: string, payload: string) => ({
        ok: true,
        results: JSON.parse(payload).messages.map((m: any) => ({
            id: m.id, lang: "de", text: `${engine === "relay" ? "sharp" : "rough"}: ${m.text}`, skip: false,
            ...(engine === "google" ? { conf: 0.99 } : {})
        }))
    }));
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
    DataStore.__reset();
    settings.store.targetLang = "en";
    // A paid install (the default test plan owns Automatic and AI) with ✦:
    // every handler runs its real body, not the "not paid" early return.
    settings.store.engine = "relay";
    settings.store.sublineCode = "slp_paid";
    __stubSetSelectedChannel("c1");
    await plugin.start!();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    __resetGuardCatches();
});

afterEach(() => {
    __setGuardProbe(null);
    vi.restoreAllMocks();
    plugin.stop!();
    vi.useRealTimers();
});

describe("every patch calls only guarded handlers", () => {
    it("every $self handler in every replacement is a guarded function on the plugin", () => {
        const { handlers } = patchCalls();
        expect(handlers.length).toBeGreaterThan(0);
        for (const name of handlers) {
            expect({ name, type: typeof P[name] }).toEqual({ name, type: "function" });
            expect({ name, guarded: P[name]?.[SYM_GUARDED] === true }).toEqual({ name, guarded: true });
        }
    });

    it("this test covers exactly the handlers the patches call (a new handler needs a case here)", () => {
        expect(Object.keys(CASES).sort()).toEqual(patchCalls().handlers);
    });

    it("a replacement with no handler is one of the reviewed inline insertions, exactly", () => {
        for (const text of patchCalls().inline) expect(INLINE_REPLACEMENTS).toContain(text);
    });
});

describe("any throw inside a handler gives Discord its own value", () => {
    for (const name of Object.keys(CASES)) {
        it(`${name}: a throw anywhere inside returns Discord's value and is noted once`, () => {
            const { args, fallback } = CASES[name]!;
            const a = args();
            __setGuardProbe(() => { throw new Error("boom"); });
            const out = P[name](...a);
            expect(out).toEqual(fallback(a));
            expect(guardCatchesSoFar()).toEqual([name]);
        });
    }

    it("wrapParser's wrapped parser: a throw in Subline's part returns Discord's own output and is noted", () => {
        const wrapped = P.wrapParser("topic", PARSE);
        __setGuardProbe(() => { throw new Error("boom"); });
        expect(wrapped("Hier wird geplaudert", true, { channelId: "c1" })).toEqual(["<Hier wird geplaudert>"]);
        expect(guardCatchesSoFar()).toEqual(["wrapParser"]);
    });

    it("wrapParser's wrapped parser: Discord's own parser throwing stays Discord's (not caught, not noted)", () => {
        const wrapped = P.wrapParser("topic", () => { throw new Error("discord's own"); });
        expect(() => wrapped("Hier wird geplaudert", true, { channelId: "c1" })).toThrow("discord's own");
        expect(guardCatchesSoFar()).toEqual([]);
    });

    it("Subline's own state throwing (the settings store): every handler returns Discord's value, none throws", () => {
        vi.spyOn(settings as any, "store", "get").mockReturnValue(throwing());
        for (const [name, { args, fallback }] of Object.entries(CASES)) {
                if (name === "wrapParser") continue;   // its wrapped parser below
                const a = args();
                let out: unknown;
                expect(() => { out = P[name](...a); }, name).not.toThrow();
                expect({ name, out }).toEqual({ name, out: fallback(a) });
            }
            const wrapped = P.wrapParser("topic", PARSE);
            expect(wrapped("Hier wird geplaudert", true, { channelId: "c1" })).toEqual(["<Hier wird geplaudert>"]);
            expect(guardCatchesSoFar().length).toBeGreaterThan(0);
    });

    /**
     * Discord's value, or Subline's element inside a SurfaceBoundary that
     * falls back to it; and rendering it never throws.
     */
    function expectSafe(name: string, out: unknown, original: unknown, renders = true) {
        const props = name === "stageTopicProps" || name === "threadTitleProps";
        const node = props ? (out as any).children : out;
        const ok = node === original || ((node as any)?.type === SurfaceBoundary && (node as any).props.original === original);
        expect({ name, ok }).toEqual({ name, ok: true });
        if (renders && node !== original) expect(() => render(node), name).not.toThrow();
    }

    it("arguments that throw on every read (a Discord change): no handler throws, and each gives Discord's value or a boundary falling back to it", () => {
        for (const [name, { args, fallback }] of Object.entries(CASES)) {
            // No argument after Discord's own value: nothing here to throw.
            if (name === "useSurfaceVersion" || name === "forumTagChildren") continue;
            const a = args();
            // Everything after Discord's own value throws when read.
            const bad = [a[0], ...a.slice(1).map(() => throwing())];
            let out: unknown;
            expect(() => { out = P[name](...bad); }, name).not.toThrow();
            if (name === "wrapParser") expect(out).toBe(bad[1]);
            else expectSafe(name, out, name === "profileNameLine" ? null : fallback(bad) === null ? null : bad[0]);
        }
        // Discord's own value itself throwing on a read.
        for (const [name, { args, fallback }] of Object.entries(CASES)) {
            if (name === "useSurfaceVersion" || name === "wrapParser") continue;
            const a = args();
            const t = throwing();
            const all = [t, ...a.slice(1).map(() => throwing())];
            let out: unknown;
            expect(() => { out = P[name](...all); }, name).not.toThrow();
            // Not rendered: Discord's own value throwing as it renders is Discord's.
            // A handler that appends a child had nothing there: null.
            expectSafe(name, out, fallback(a) === null ? null : t, false);
        }
    });

    it("wrapParser's wrapped parser with arguments that throw on every read: Discord's output", () => {
        const wrapped = P.wrapParser("voice-status", PARSE);
        expect(wrapped("Am Zocken mit Freunden", true, throwing())).toEqual(["<Am Zocken mit Freunden>"]);
    });
});

describe("every element a handler returns renders Discord's own value if it throws while rendering", () => {
    it("SurfaceBoundary: a child that throws renders Discord's original and is noted under its handler", () => {
        const Boom = () => { throw new Error("render boom"); };
        const tree = SurfaceBoundary({ handler: "bioInPlace", original: ORIGINAL, children: React.createElement(Boom, null) });
        expect(render(tree)).toEqual(ORIGINAL);
        expect(guardCatchesSoFar()).toEqual(["bioInPlace"]);
    });

    it("each handler's element sits in a SurfaceBoundary whose fallback is Discord's value, and renders it when a hook throws", async () => {
        // Warm the caches, so every handler has a translation to show.
        const warm = () => {
            for (const name of Object.keys(CASES)) {
                if (name === "wrapParser" || name === "useSurfaceVersion") continue;
                render(P[name](...CASES[name]!.args()));
            }
            render(P.wrapParser("topic", PARSE)("Hier wird geplaudert", true, { channelId: "c1" }));
        };
        warm();
        await settle();
        warm();
        await settle();

        const elements: Array<[string, unknown, unknown]> = [];
        for (const [name, { args, fallback }] of Object.entries(CASES)) {
            if (name === "wrapParser" || name === "useSurfaceVersion") continue;
            const a = args();
            const out = P[name](...a);
            const node = name === "stageTopicProps" || name === "threadTitleProps" ? out.children : out;
            const original = name === "stageTopicProps" || name === "threadTitleProps" ? a[0] : fallback(a);
            elements.push([name, node, original]);
        }
        elements.push(["wrapParser", P.wrapParser("topic", PARSE)("Hier wird geplaudert", true, { channelId: "c1" }), ["<Hier wird geplaudert>"]]);

        for (const [name, node, original] of elements) {
            expect({ name, boundary: (node as any)?.type === SurfaceBoundary }).toEqual({ name, boundary: true });
            expect({ name, original: (node as any).props.original }).toEqual({ name, original });
        }

        // Every Subline component starts with a hook: make React's hooks throw.
        vi.spyOn(React, "useReducer").mockImplementation(() => { throw new Error("hook boom"); });
        for (const [name, node, original] of elements) {
            expect({ name, shown: render(node) }).toEqual({ name, shown: original });
        }
    });
});

describe("a guard catch reaches the relay (guardHealth.ts), handler names only", () => {
    it("60 s after the first catch: one report through the patch health path, no text, no ids", async () => {
        // A fresh session with no earlier catches.
        plugin.stop!();
        __resetGuardCatches();
        await plugin.start!();
        await settle(1_000);
        native.relayPatchHealth.mockClear();
        __setGuardProbe(() => { throw new Error("Ich liebe Pizza u2"); });
        P.bioInPlace(BIO_EL, "Ich liebe Pizza");
        P.mentionName("@王小明", "王小明", { id: "u2" });
        P.bioInPlace(BIO_EL, "Ich liebe Pizza");
        __setGuardProbe(null);
        await settle(59_000);
        expect(native.relayPatchHealth).not.toHaveBeenCalled();
        await settle(2_000);
        expect(native.relayPatchHealth).toHaveBeenCalledTimes(1);
        const body = native.relayPatchHealth.mock.calls[0]![1] as string;
        const report = JSON.parse(body);
        expect(Object.keys(report).sort()).toEqual(["build", "channel", "discordBuild", "failed", "plugin", "v"]);
        expect(report.failed).toEqual([
            { plugin: "VcTranslate", find: "guard:bioInPlace", state: "threw" },
            { plugin: "VcTranslate", find: "guard:mentionName", state: "threw" }
        ]);
        for (const leak of ["Ich liebe", "Pizza", "u2", "王小明", "boom"]) expect(body).not.toContain(leak);
        // The same Discord build, the same day: never again.
        __setGuardProbe(() => { throw new Error("boom"); });
        P.messageAuthorName("王小明", "王小明", { message: { author: { id: "u2" } } });
        __setGuardProbe(null);
        plugin.stop!();
        await plugin.start!();
        await settle(61_000);
        expect(native.relayPatchHealth).toHaveBeenCalledTimes(1);
    });

    it("a catch before the plugin started (a parser Discord loaded first) is reported too", async () => {
        plugin.stop!();
        __resetGuardCatches();
        native.relayPatchHealth.mockClear();
        const wrapped = P.wrapParser("topic", PARSE);
        __setGuardProbe(() => { throw new Error("boom"); });
        wrapped("Hier wird geplaudert", true, { channelId: "c1" });
        __setGuardProbe(null);
        await plugin.start!();
        await settle(61_000);
        expect(native.relayPatchHealth).toHaveBeenCalledTimes(1);
        expect(JSON.parse(native.relayPatchHealth.mock.calls[0]![1]).failed).toEqual([{ plugin: "VcTranslate", find: "guard:wrapParser", state: "threw" }]);
    });
});
