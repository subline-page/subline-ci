import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The "Subline updated, restart Discord" notice, wired through the real plugin
 * start(). QUIET UPDATES (owner, 2026-12-22): it shows only when the staged
 * build's restartFor names this Discord's channel, or this Subline is broken
 * here. When it shows, Restart stays the one button, and "What's new" is an
 * inline link to the releases page. No version, no link.
 */
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const readStagedVersion = vi.fn().mockResolvedValue(null);
    const readStagedUpdate = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, readStagedVersion, readStagedUpdate, relayStatus } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, readStagedVersion, readStagedUpdate, relayStatus, openExternal };
});

import { PLUGIN_VERSION } from "../buildStamp";
import plugin from "../index";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { noteGuardCatch, __resetGuardCatches } from "../surfaces/guard";
import { UPDATE_NOTICE_COPY } from "../updateNotice";
import * as DataStore from "./stubs/api-datastore";
import { __resetNotices, shownNotices } from "./stubs/api-notices";
import { __resetSettings } from "./stubs/api-settings";
import { __resetWebpackCommon } from "./stubs/webpack-common";

const NEWER = "aa11bb22cc33dd44";
/** One patch above the running version: the version a fix for it would have. */
const NEXT = PLUGIN_VERSION.replace(/\d+$/, d => String(Number(d) + 1));
const stageCanaryFix = (version: string | null = NEXT) =>
    native.readStagedUpdate.mockResolvedValue({ buildId: NEWER, version, restartFor: { canary: NEXT } });
const setChannel = (c: string | undefined) => {
    if (c === undefined) delete (globalThis as any).GLOBAL_ENV;
    else (globalThis as any).GLOBAL_ENV = { RELEASE_CHANNEL: c };
};

async function flush() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
}

const mine = () => shownNotices.filter(n => n.buttonText === UPDATE_NOTICE_COPY.button);

/** Find the inline "What's new" link in the rendered message. */
function whatsNewLink(node: any): any {
    if (node === null || typeof node !== "object") return null;
    if (Array.isArray(node)) {
        for (const c of node) { const f = whatsNewLink(c); if (f) return f; }
        return null;
    }
    const kids = node.children ?? node.props?.children;
    if (node.type === "a" && (kids === UPDATE_NOTICE_COPY.whatsNew || (Array.isArray(kids) && kids.includes(UPDATE_NOTICE_COPY.whatsNew)))) return node;
    return whatsNewLink(kids);
}

beforeEach(() => {
    vi.useFakeTimers();
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    native.readStagedVersion.mockResolvedValue(null);
    native.readStagedUpdate.mockResolvedValue(null);
    setChannel("canary");
    __resetGuardCatches();
    native.relayStatus.mockResolvedValue({ ok: false, error: "status unavailable" });
    native.translateBatch.mockResolvedValue({ ok: true, results: [] });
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
    setChannel(undefined);
    __resetGuardCatches();
    clearStore();
    vi.useRealTimers();
});

describe("quiet updates in Discord", () => {
    it("a normal release staged: no notice, not after an hour either", async () => {
        native.readStagedUpdate.mockResolvedValue({ buildId: NEWER, version: NEXT, restartFor: {} });
        await plugin.start!();
        await flush();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        await flush();
        expect(mine()).toHaveLength(0);
    });

    it("a Canary fix seen from Stable: no notice", async () => {
        setChannel("stable");
        stageCanaryFix();
        await plugin.start!();
        await flush();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await flush();
        expect(mine()).toHaveLength(0);
    });

    it("a Canary fix seen from PTB: no notice", async () => {
        setChannel("ptb");
        stageCanaryFix();
        await plugin.start!();
        await flush();
        expect(mine()).toHaveLength(0);
    });

    it("no GLOBAL_ENV, a Stable window (discord.com): a Canary fix stays quiet", async () => {
        setChannel(undefined);
        (globalThis as any).location = { hostname: "discord.com" };
        try {
            stageCanaryFix();
            await plugin.start!();
            await flush();
            expect(mine()).toHaveLength(0);
        } finally {
            delete (globalThis as any).location;
        }
    });

    it("no GLOBAL_ENV, a Canary window (canary.discord.com): the Canary fix prompts", async () => {
        setChannel(undefined);
        (globalThis as any).location = { hostname: "canary.discord.com" };
        try {
            stageCanaryFix();
            await plugin.start!();
            await flush();
            expect(mine()).toHaveLength(1);
        } finally {
            delete (globalThis as any).location;
        }
    });

    it("broken here (a crash guard caught a throw) and a normal release staged: the notice shows", async () => {
        setChannel("stable");
        native.readStagedUpdate.mockResolvedValue({ buildId: NEWER, version: NEXT, restartFor: {} });
        await plugin.start!();
        await flush();
        expect(mine()).toHaveLength(0);
        noteGuardCatch("MessageAccessory" as any, new Error("Discord changed"));
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(mine()).toHaveLength(1);
    });

    it("broken here but the staged build is the running one: no notice", async () => {
        const { BUILD_ID } = await import("../buildStamp");
        native.readStagedUpdate.mockResolvedValue({ buildId: BUILD_ID, version: PLUGIN_VERSION, restartFor: { canary: NEXT } });
        noteGuardCatch("MessageAccessory" as any, new Error("x"));
        await plugin.start!();
        await flush();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await flush();
        expect(mine()).toHaveLength(0);
    });

    it("an older main process without readStagedUpdate: no notice, nothing thrown", async () => {
        const helpers = (globalThis as any).VencordNative.pluginHelpers.VcTranslate;
        const saved = helpers.readStagedUpdate;
        delete helpers.readStagedUpdate;
        native.readStagedBuildId.mockResolvedValue(NEWER);
        try {
            await plugin.start!();
            await flush();
            await vi.advanceTimersByTimeAsync(2 * 60_000);
            await flush();
            expect(mine()).toHaveLength(0);
        } finally {
            helpers.readStagedUpdate = saved;
        }
    });

    it("the browser add-on (no desktop helpers): never reads the disk, never prompts", async () => {
        const saved = (globalThis as any).VencordNative;
        (globalThis as any).VencordNative = { native: { openExternal: native.openExternal } };
        try {
            await plugin.start!();
            await flush();
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            await flush();
            expect(mine()).toHaveLength(0);
            expect(native.readStagedUpdate).not.toHaveBeenCalled();
        } finally {
            (globalThis as any).VencordNative = saved;
        }
    });
});

describe("the update notice in Discord, when it shows", () => {
    it("a Canary fix on Canary: one notice, Restart button, and What's new opens the releases page", async () => {
        stageCanaryFix();
        await plugin.start!();
        await flush();

        expect(mine()).toHaveLength(1);
        const notice = mine()[0]!;
        expect(JSON.stringify(notice.message)).toContain(JSON.stringify(UPDATE_NOTICE_COPY.text));
        const link = whatsNewLink(notice.message);
        expect(link).not.toBeNull();
        link.props.onClick();
        expect(native.openExternal).toHaveBeenCalledTimes(1);
        expect(native.openExternal).toHaveBeenCalledWith("https://github.com/subline-page/subline/releases");
        // Reading the notes does not take the restart notice down.
        expect(mine()).toHaveLength(1);
    });

    it("an unknown staged version cannot prove it holds the fix: quiet (the break net still applies)", async () => {
        stageCanaryFix(null);
        await plugin.start!();
        await flush();
        expect(mine()).toHaveLength(0);
    });

    it("broken here with an unknown version: the notice shows, with no What's new link", async () => {
        native.readStagedUpdate.mockResolvedValue({ buildId: NEWER, version: null, restartFor: {} });
        noteGuardCatch("MessageAccessory" as any, new Error("x"));
        await plugin.start!();
        await flush();
        expect(mine()).toHaveLength(1);
        expect(whatsNewLink(mine()[0]!.message)).toBeNull();
        expect(mine()[0]!.message).toBe(UPDATE_NOTICE_COPY.text);
    });

    it("a garbage version from disk: no link, nothing opened", async () => {
        native.readStagedUpdate.mockResolvedValue({ buildId: NEWER, version: "0.2.9/../../evil", restartFor: {} });
        noteGuardCatch("MessageAccessory" as any, new Error("x"));
        await plugin.start!();
        await flush();
        expect(mine()).toHaveLength(1);
        expect(whatsNewLink(mine()[0]!.message)).toBeNull();
        expect(native.openExternal).not.toHaveBeenCalled();
    });

    it("Restart is still the button", async () => {
        stageCanaryFix();
        await plugin.start!();
        await flush();
        expect(mine()[0]!.buttonText).toBe("Restart Discord");
    });
});
