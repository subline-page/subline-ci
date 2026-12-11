import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The ask for a new build (helperKick.ts), wired through the real plugin
 * start(): first a minute after start, then every 5 minutes, through the
 * transport (0.2.8: the desktop helpers; nothing in a browser), and gone
 * after stop(). A failing ask never reaches Discord.
 */
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const readAppSignals = vi.fn();
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const askHelperForUpdate = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, readAppSignals, relayStatus, askHelperForUpdate } },
        native: { openExternal: vi.fn() }
    };
    return { translateBatch, readStagedBuildId, readAppSignals, relayStatus, askHelperForUpdate };
});

import { BUILD_ID, PLUGIN_VERSION } from "../buildStamp";
import plugin from "../index";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import * as DataStore from "./stubs/api-datastore";
import { __resetNotices } from "./stubs/api-notices";
import { __resetSettings } from "./stubs/api-settings";
import { __resetWebpackCommon } from "./stubs/webpack-common";

const helpers = (globalThis as any).VencordNative.pluginHelpers.VcTranslate;

async function flush() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
}

beforeEach(() => {
    vi.useFakeTimers();
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.readAppSignals.mockResolvedValue({ managed: false, appVersion: null, cannotRepair: false });
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    native.translateBatch.mockResolvedValue({ ok: true, results: [] });
    native.askHelperForUpdate.mockResolvedValue("same");
    (globalThis as any).VencordNative.pluginHelpers.VcTranslate = helpers;
    clearStore();
    __resetTaste();
    __resetSettings();
    __resetWebpackCommon();
    __resetNotices();
    DataStore.__reset();
    settings.store.engine = "google";
});

afterEach(() => {
    plugin.stop!();
    (globalThis as any).VencordNative.pluginHelpers.VcTranslate = helpers;
    clearStore();
    vi.useRealTimers();
});

describe("asking the background helper for a new build", () => {
    it("asks a minute after start with this build, then every 5 minutes", async () => {
        await plugin.start!();
        await flush();
        expect(native.askHelperForUpdate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(native.askHelperForUpdate).toHaveBeenCalledTimes(1);
        expect(native.askHelperForUpdate).toHaveBeenCalledWith(BUILD_ID, PLUGIN_VERSION);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(native.askHelperForUpdate).toHaveBeenCalledTimes(2);
    });

    it("stops asking after stop()", async () => {
        await plugin.start!();
        plugin.stop!();
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        expect(native.askHelperForUpdate).not.toHaveBeenCalled();
    });

    it("a failing ask, or an older app without it, never throws into Discord", async () => {
        native.askHelperForUpdate.mockRejectedValue(new Error("EPIPE"));
        await plugin.start!();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(native.askHelperForUpdate).toHaveBeenCalledTimes(1);
        const { askHelperForUpdate: _, ...older } = helpers;
        (globalThis as any).VencordNative.pluginHelpers.VcTranslate = older;
        // An unhandled rejection here fails the run (vitest reports it).
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await flush();
    });
});
