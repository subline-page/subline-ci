import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn();
    const relayChannels = vi.fn();
    const relayPrefs = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayChannels, relayPrefs } },
        native: { openExternal: vi.fn() }
    };
    return { translateBatch, readStagedBuildId, relayStatus, relayChannels, relayPrefs };
});

import plugin from "../index";
import { accountKeyFor } from "../account";
import { __resetEntitlement } from "../entitlement";
import { prefsKeyFor } from "../prefs";
import { FOCUS_EVERY_MS, PUSH_DEBOUNCE_MS } from "../prefSync";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __reset as __resetMessagePopover } from "./stubs/api-messagepopover";
import { __resetWebpackCommon, __stubSetCurrentUser, FluxDispatcher } from "./stubs/webpack-common";

/**
 * Subline's settings follow the Discord account, end to end through the
 * renderer: the relay's settings are read once the status says linked and
 * written into Settings, a change in Settings is pushed, an unlinked install
 * never asks, and each Discord account on this computer has its own.
 */

const ANA = "111111111111111111";
const BEA = "222222222222222222";
const HOUR = 60 * 60_000;

async function flush() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
    for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r));
}

function status(linked: boolean) {
    return {
        ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: false, linked,
        tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s"
    };
}

/** The relay's settings for the linked account, and what the plugin sent it. */
let relayPrefs: Record<string, { value: unknown; at: number; }>;
let posted: Record<string, { value: unknown; at: number; }>[];

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 16, 12, 0, 0)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.relayStatus.mockResolvedValue(status(true));
    native.translateBatch.mockResolvedValue({ ok: true, results: [] });
    native.relayChannels.mockResolvedValue({ ok: true, salt: "00000000000000aa", ch: {}, now: Date.now() });
    relayPrefs = {};
    posted = [];
    native.relayPrefs.mockImplementation(async (_c: string, _i: string, json?: string) => {
        if (json !== undefined) {
            const body = JSON.parse(json);
            posted.push(body.prefs);
            for (const [k, e] of Object.entries(body.prefs as Record<string, { value: unknown; at: number; }>)) {
                if (relayPrefs[k] === undefined || e.at > relayPrefs[k]!.at) relayPrefs[k] = e;
            }
        }
        return { ok: true, prefs: structuredClone(relayPrefs), now: Date.now() };
    });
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
    __stubSetCurrentUser({ id: ANA, username: "ana" });
    settings.store.installId = "fedcba9876543210fedcba9876543210";
    settings.store.installBinding = { account: accountKeyFor(ANA), id: "fedcba9876543210fedcba9876543210" };
});

afterEach(() => {
    plugin.stop!();
    vi.unstubAllGlobals();
    clearStore();
    vi.useRealTimers();
});

describe("Subline's settings follow the Discord account", () => {
    it("Spanish chosen on Windows: the Mac reads in Spanish after a restart (the owner's test)", async () => {
        relayPrefs.targetLang = { value: "es", at: Date.now() - 60_000 };
        await plugin.start!();
        await flush();
        expect(native.relayPrefs).toHaveBeenCalled();
        expect(settings.store.targetLang).toBe("es");
        // Taken in, not sent back.
        expect(posted).toEqual([]);
    });

    it("a change in Settings goes to the relay a few seconds later, and only the settings that follow the account", async () => {
        await plugin.start!();
        await flush();
        settings.store.targetLang = "de";
        settings.store.globalAuto = false;
        settings.store.debugLogging = true;
        settings.store.sublineCode = "SUB-SECRET-CODE";
        expect(posted).toEqual([]);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(posted).toHaveLength(1);
        expect(Object.keys(posted[0]!).sort()).toEqual(["globalAuto", "targetLang"]);
        expect(posted[0]).toMatchObject({ targetLang: { value: "de" }, globalAuto: { value: false } });
        expect(JSON.stringify(native.relayPrefs.mock.calls.map(c => c[2]))).not.toContain("SUB-SECRET-CODE");
    });

    it("a change on another computer arrives at the next focus", async () => {
        vi.stubGlobal("window", new EventTarget());
        await plugin.start!();
        await flush();
        relayPrefs.translateNames = { value: false, at: Date.now() + 1 };
        vi.setSystemTime(Date.now() + FOCUS_EVERY_MS);
        (globalThis as any).window.dispatchEvent(new Event("focus"));
        await flush();
        expect(settings.store.translateNames).toBe(false);
    });

    it("not linked: the relay is never asked, and Settings work here exactly as before", async () => {
        native.relayStatus.mockResolvedValue(status(false));
        DataStore.clearEntitlementForTest();
        await plugin.start!();
        await flush();
        settings.store.targetLang = "ja";
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(native.relayPrefs).not.toHaveBeenCalled();
        expect(settings.store.targetLang).toBe("ja");
    });

    it("an older Discord app without the relayPrefs helper: nothing breaks, the settings stay here", async () => {
        delete (globalThis as any).VencordNative.pluginHelpers.VcTranslate.relayPrefs;
        try {
            await plugin.start!();
            await flush();
            settings.store.targetLang = "ja";
            await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
            await flush();
            expect(settings.store.targetLang).toBe("ja");
        } finally {
            (globalThis as any).VencordNative.pluginHelpers.VcTranslate.relayPrefs = native.relayPrefs;
        }
    });

    it("each Discord account on this computer has its own settings, applied the moment it signs in", async () => {
        native.relayPrefs.mockResolvedValue({ ok: false, error: "network" });
        await plugin.start!();
        await flush();
        settings.store.targetLang = "es";
        await flush();
        __stubSetCurrentUser({ id: BEA, username: "bea" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: BEA } });
        await flush();
        settings.store.targetLang = "fr";
        await flush();
        __stubSetCurrentUser({ id: ANA, username: "ana" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: ANA } });
        await flush();
        expect(settings.store.targetLang).toBe("es");
        expect((await DataStore.get<any>(prefsKeyFor(accountKeyFor(BEA)))).vals.targetLang.value).toBe("fr");
        __stubSetCurrentUser({ id: BEA, username: "bea" });
        FluxDispatcher.dispatch("CONNECTION_OPEN", { user: { id: BEA } });
        await flush();
        expect(settings.store.targetLang).toBe("fr");
    });
});
