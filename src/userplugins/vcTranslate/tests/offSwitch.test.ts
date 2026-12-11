import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Must exist before index.tsx's module body runs (see index.test.ts).
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus } }
    };
    return { translateBatch, readStagedBuildId, relayStatus };
});

import plugin from "../index";
import { fetchRelayStatus } from "../engines/relay";
import { relayStatus as nativeRelayStatus } from "../native";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { FEATURE_IDS } from "../surfaces/features";
import { SurfaceBoundary } from "../surfaces/guard";
import * as DataStore from "./stubs/api-datastore";
import { accessories } from "./stubs/api-messageaccessories";
import { __resetSettings } from "./stubs/api-settings";
import { __resetWebpackCommon, __stubSetSelectedChannel, FluxDispatcher } from "./stubs/webpack-common";

/**
 * THE OFF SWITCH, plugin half. The relay's status answer carries `off`
 * (relay/src/v2.ts statusBody / notLinkedBody). The plugin keeps the last
 * list a status answer stated; anything else (relay down, an error answer,
 * the field left out or malformed) keeps it. Never told: everything on. A
 * switched-off feature's handler gives Discord its own value; `messages` off
 * renders no translation and sends nothing.
 */

const HOUR = 3_600_000;
const ORIGINAL = { type: "discord-original", props: {}, children: [] };
const GUILD_CHANNEL = { id: "c1", guild_id: "g1", name: "Hilfe beim Kochen" };
const BIO_EL = { type: "discord-bio", props: { userId: "u2", userBio: "Ich liebe Pizza" }, children: [] };
const PARSE = (t: string) => [`<${t}>`];

/** A v2 status answer, as native.relayStatus hands it to the renderer. */
const v2 = (extra: Record<string, unknown> = {}) => ({
    ok: true, plan: "", used: 0, cap: 0, linked: true, automatic: true, ai: true,
    tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s", ...extra
});

async function flush() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
}
async function settle(ms = 5_000) {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
}
async function restart() {
    plugin.stop!();
    await plugin.start!();
    await flush();
}

function render(node: any): any {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(render);
    if (typeof node.type === "function") return render(node.type({ ...(node.props ?? {}), children: node.children }));
    return { ...node, children: render(node.children) };
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 15, 12)));
    native.translateBatch.mockReset();
    native.translateBatch.mockImplementation(async (engine: string, _key: string, payload: string) => ({
        ok: true,
        results: JSON.parse(payload).messages.map((m: any) => ({
            id: m.id, lang: "de", text: `${engine === "relay" ? "sharp" : "rough"}: ${m.text}`, skip: false,
            ...(engine === "google" ? { conf: 0.99 } : {})
        }))
    }));
    native.relayStatus.mockReset();
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    clearStore();
    __resetTaste();
    __resetSettings();
    __resetWebpackCommon();
    DataStore.__reset();
    settings.store.targetLang = "en";
    settings.store.globalAuto = true;
    settings.store.engine = "relay";
    settings.store.sublineCode = "slp_paid";
    __stubSetSelectedChannel("c1");
});

afterEach(() => {
    plugin.stop!();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("reading `off` from the status answer (engines/relay.ts)", () => {
    const ok = (body: any) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
    const read = async (off: unknown) =>
        (await fetchRelayStatus("slp_code", ok({ ok: true, automatic: true, ai: false, tokenExpiresAt: 5, off }) as any)).off;

    it("reads the list the relay sends, known ids only, in the table's order", async () => {
        expect(await read(["bio", "topic"])).toEqual(["topic", "bio"]);
        expect(await read([])).toEqual([]);
        expect(await read(["messages"])).toEqual(["messages"]);
        // A newer relay's feature this build does not know: dropped, the rest kept.
        expect(await read(["bio", "new-thing"])).toEqual(["bio"]);
    });

    it("anything malformed is 'not stated': not an array, a number, 41 items, a bad id, a non-string", async () => {
        for (const bad of [undefined, null, "bio", 7, { bio: true }, Array(41).fill("bio"), ["Bio"], ["bio", 3], ["bio", ""], ["-bio"], ["a".repeat(33)]]) {
            expect({ bad, off: await read(bad) }).toEqual({ bad, off: undefined });
        }
        expect(await read(Array(40).fill("bio"))).toEqual(["bio"]);
    });

    it("the main process passes it to the renderer, and only when stated", async () => {
        const body = (off?: unknown) => ({ ok: true, automatic: true, ai: false, tokenExpiresAt: 5, ...(off !== undefined ? { off } : {}) });
        vi.stubGlobal("fetch", ok(body(["bio"])));
        expect((await nativeRelayStatus({} as any, "slp_code") as any).off).toEqual(["bio"]);
        vi.stubGlobal("fetch", ok(body()));
        expect("off" in (await nativeRelayStatus({} as any, "slp_code") as any)).toBe(false);
        vi.stubGlobal("fetch", ok(body(42)));
        expect("off" in (await nativeRelayStatus({} as any, "slp_code") as any)).toBe(false);
    });
});

describe("the plugin keeps the last list a status answer stated", () => {
    it("never told: everything on", async () => {
        await plugin.start!();
        await flush();
        expect(settings.store.remoteOff).toEqual([]);
    });

    it("a stated list is kept; relay down, an error answer, a missing field and a malformed field all keep it", async () => {
        native.relayStatus.mockResolvedValue(v2({ off: ["bio", "name-mention"] }));
        await plugin.start!();
        await flush();
        expect(settings.store.remoteOff).toEqual(["bio", "name-mention"]);

        for (const answer of [
            { ok: false, error: "status unavailable" },                    // relay down
            { ok: false, error: "relay: HTTP 500", status: 500 },          // an error answer
            v2(),                                                          // field left out (the relay's read failed)
            v2({ off: "bio" }), v2({ off: 3 }), v2({ off: Array(41).fill("topic") }), v2({ off: ["Bio"] })   // malformed
        ]) {
            native.relayStatus.mockResolvedValue(answer);
            await restart();
            expect({ answer, off: settings.store.remoteOff }).toEqual({ answer, off: ["bio", "name-mention"] });
        }
        native.relayStatus.mockRejectedValue(new Error("IPC gone"));
        await restart();
        expect(settings.store.remoteOff).toEqual(["bio", "name-mention"]);
    });

    it("[] turns everything back on", async () => {
        native.relayStatus.mockResolvedValue(v2({ off: ["bio"] }));
        await plugin.start!();
        await flush();
        native.relayStatus.mockResolvedValue(v2({ off: [] }));
        await restart();
        expect(settings.store.remoteOff).toEqual([]);
    });

    it("the not-linked answer carries it too", async () => {
        native.relayStatus.mockResolvedValue({ ok: true, plan: "", used: 0, cap: 0, linked: false, automatic: false, ai: false, token: "t.s", tokenExpiresAt: Date.now() + HOUR, off: ["topic"] });
        await plugin.start!();
        await flush();
        expect(settings.store.remoteOff).toEqual(["topic"]);
    });

    it("written only when it changed", async () => {
        native.relayStatus.mockResolvedValue(v2({ off: ["bio"] }));
        await plugin.start!();
        await flush();
        const first = settings.store.remoteOff;
        await restart();
        expect(settings.store.remoteOff).toBe(first);
    });
});

describe("a switched-off feature gives Discord its own value", () => {
    /** Each handler, what Discord hands it, what Discord had there, and its features. */
    const CASES: Array<{ name: string; args: () => unknown[]; fallback: (a: unknown[]) => unknown; features: string[]; }> = [
        { name: "stageTopicProps", args: () => ["Bühne für alle heute", GUILD_CHANNEL], fallback: a => ({ children: a[0] }), features: ["stage-topic"] },
        { name: "threadTitleProps", args: () => ["Wie repariere ich mein Fahrrad?", GUILD_CHANNEL], fallback: a => ({ children: a[0] }), features: ["thread-title"] },
        { name: "forumTitleChildren", args: () => [ORIGINAL, GUILD_CHANNEL], fallback: a => a[0], features: ["forum-title"] },
        { name: "forumTagChildren", args: () => ["Hilfe gesucht"], fallback: a => a[0], features: ["forum-tag"] },
        { name: "statusTextChildren", args: () => [ORIGINAL, "Bin gleich zurück"], fallback: a => a[0], features: ["status-list"] },
        { name: "bioInPlace", args: () => [BIO_EL, "Ich liebe Pizza"], fallback: a => a[0], features: ["bio"] },
        { name: "onboardingHeading", args: () => [ORIGINAL, { title: "Was spielst du gern?", options: [] }], fallback: a => a[0], features: ["onboarding"] },
        { name: "onboardingOptionLines", args: () => [{ title: "Rollenspiele", description: "Lange Abende mit Freunden" }], fallback: () => null, features: ["onboarding"] },
        { name: "statusBubbleText", args: () => ["Bin gleich zurück", { sublineUser: "u2" }], fallback: a => a[0], features: ["status-profile"] },
        {
            name: "replyQuoteChildren",
            args: () => [ORIGINAL, { referencedMessage: { message: { id: "q1", channel_id: "c1", content: "Kommst du heute Abend?", author: { id: "u2" } } } }],
            fallback: a => a[0], features: ["reply-quote"]
        },
        { name: "messageAuthorName", args: () => [ORIGINAL, "王小明", { message: { author: { id: "u2" } } }], fallback: a => a[0], features: ["name-message"] },
        { name: "mentionName", args: () => ["@王小明", "王小明", { id: "u2" }], fallback: a => a[0], features: ["name-mention"] },
        { name: "profileNameLine", args: () => [{ user: { id: "u2", username: "wang" }, displayName: "王小明", pronouns: "他" }], fallback: () => null, features: ["name-profile"] }
    ];
    const PARSERS: Array<[string, string]> = [
        ["topic", "topic"], ["topic-truncated", "topic"], ["voice-status", "voice-status"], ["rule", "rules"], ["guidelines", "guidelines"], ["event", "event"]
    ];
    const P = plugin as any;
    const parsed = (parser: string) => P.wrapParser(parser, PARSE)("Hier wird geplaudert", true, { channelId: "c1", guildId: "g1" });

    async function startWarm() {
        await plugin.start!();
        await flush();
        for (let i = 0; i < 2; i++) {
            for (const c of CASES) render(P[c.name](...c.args()));
            for (const [p] of PARSERS) render(parsed(p));
            await settle();
        }
    }

    it("each handler: Subline's element while on, Discord's own value once its feature is off, back when on", async () => {
        await startWarm();
        for (const c of CASES) {
            const a = c.args();
            settings.store.remoteOff = [];
            const on = P[c.name](...a);
            const onNode = c.name.endsWith("Props") ? on.children : on;
            expect({ name: c.name, on: onNode?.type === SurfaceBoundary }).toEqual({ name: c.name, on: true });

            settings.store.remoteOff = c.features;
            const off = P[c.name](...a);
            if (c.name.endsWith("Props")) expect({ name: c.name, off }).toEqual({ name: c.name, off: c.fallback(a) });
            else expect({ name: c.name, same: off === c.fallback(a) }).toEqual({ name: c.name, same: true });

            // Every OTHER feature off leaves this one on.
            settings.store.remoteOff = FEATURE_IDS.filter(f => !c.features.includes(f));
            const others = P[c.name](...a);
            const othersNode = c.name.endsWith("Props") ? others.children : others;
            expect({ name: c.name, on: othersNode?.type === SurfaceBoundary }).toEqual({ name: c.name, on: true });
        }
    });

    it("each wrapped parser: Discord's own output once its feature is off", async () => {
        await startWarm();
        for (const [parser, feature] of PARSERS) {
            settings.store.remoteOff = [];
            expect({ parser, on: parsed(parser)?.type === SurfaceBoundary }).toEqual({ parser, on: true });
            settings.store.remoteOff = [feature];
            expect({ parser, off: parsed(parser) }).toEqual({ parser, off: ["<Hier wird geplaudert>"] });
        }
    });

    it("the profile status bubble's measuring hook still runs its hooks when off, and gives 0", async () => {
        await startWarm();
        settings.store.remoteOff = ["status-profile"];
        expect(P.useSurfaceVersion()).toBe(0);
    });

    it("off from a status answer reaches the handlers with no restart", async () => {
        await startWarm();
        const a = CASES.find(c => c.name === "bioInPlace")!.args();
        expect(P.bioInPlace(...a)?.type).toBe(SurfaceBoundary);
        native.relayStatus.mockResolvedValue(v2({ off: ["bio"] }));
        await restart();
        expect(P.bioInPlace(...a)).toBe(a[0]);
    });
});

describe("message translation off", () => {
    const msg = (id: string, content: string) => ({ id, channel_id: "c1", content, author: { id: "u2", username: "ana" } });
    const accessory = (message: unknown) => {
        const el: any = plugin.renderMessageAccessory!({ message } as any);
        return render(el);
    };
    const surfaceAccessory = (message: unknown) => render(accessories.get("VcTranslateSurfaces")!.render({ message }));

    it("renders no translation under a message and sends nothing; on again, it translates", async () => {
        native.relayStatus.mockResolvedValue(v2({ off: ["messages"] }));
        await plugin.start!();
        await flush();
        expect(settings.store.remoteOff).toEqual(["messages"]);
        const m = msg("m1", "hola que tal amigo, como estas hoy");
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: m });
        await settle(30_000);
        expect(native.translateBatch).not.toHaveBeenCalled();
        expect(accessory(m)).toBeNull();
        const embed = { ...m, id: "m2", content: "", embeds: [{ rawTitle: "Neue Pizzeria in der Stadt" }], poll: null, messageSnapshots: [] };
        expect(surfaceAccessory(embed)).toBeNull();
        await settle(30_000);
        expect(native.translateBatch).not.toHaveBeenCalled();

        settings.store.remoteOff = [];
        FluxDispatcher.dispatch("MESSAGE_CREATE", { message: msg("m3", "hola que tal amigo, como estas hoy") });
        await settle(30_000);
        expect(native.translateBatch).toHaveBeenCalled();
    });
});
