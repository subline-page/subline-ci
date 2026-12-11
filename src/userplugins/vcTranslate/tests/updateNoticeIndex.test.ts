import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The "Subline updated, restart Discord" notice, wired through the real plugin
 * start(): Restart stays the one button, and "What's new" is an inline link to
 * the staged version's release page. No version, no link.
 */
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const readStagedVersion = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" });
    const openExternal = vi.fn();
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, readStagedVersion, relayStatus } },
        native: { openExternal }
    };
    return { translateBatch, readStagedBuildId, readStagedVersion, relayStatus, openExternal };
});

import plugin from "../index";
import settings from "../settings";
import { clearStore } from "../store";
import { __resetTaste } from "../taste";
import { UPDATE_NOTICE_COPY } from "../updateNotice";
import * as DataStore from "./stubs/api-datastore";
import { __resetNotices, shownNotices } from "./stubs/api-notices";
import { __resetSettings } from "./stubs/api-settings";
import { __resetWebpackCommon } from "./stubs/webpack-common";

const NEWER = "aa11bb22cc33dd44";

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
    clearStore();
    vi.useRealTimers();
});

describe("the update notice in Discord", () => {
    it("a staged 0.2.9: one notice, Restart button, and What's new opens that release page", async () => {
        native.readStagedBuildId.mockResolvedValue(NEWER);
        native.readStagedVersion.mockResolvedValue("0.2.9");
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

    it("an unknown version: the notice shows, with no What's new link", async () => {
        native.readStagedBuildId.mockResolvedValue(NEWER);
        native.readStagedVersion.mockResolvedValue(null);
        await plugin.start!();
        await flush();

        expect(mine()).toHaveLength(1);
        expect(whatsNewLink(mine()[0]!.message)).toBeNull();
        expect(mine()[0]!.message).toBe(UPDATE_NOTICE_COPY.text);
    });

    it("a garbage version from disk: no link, nothing opened", async () => {
        native.readStagedBuildId.mockResolvedValue(NEWER);
        native.readStagedVersion.mockResolvedValue("0.2.9/../../evil");
        await plugin.start!();
        await flush();

        expect(mine()).toHaveLength(1);
        expect(whatsNewLink(mine()[0]!.message)).toBeNull();
        expect(native.openExternal).not.toHaveBeenCalled();
    });

    it("an older main process without the version reader: the notice still shows", async () => {
        native.readStagedBuildId.mockResolvedValue(NEWER);
        const helpers = (globalThis as any).VencordNative.pluginHelpers.VcTranslate;
        const saved = helpers.readStagedVersion;
        delete helpers.readStagedVersion;
        try {
            await plugin.start!();
            await flush();
            expect(mine()).toHaveLength(1);
            expect(whatsNewLink(mine()[0]!.message)).toBeNull();
        } finally {
            helpers.readStagedVersion = saved;
        }
    });

    it("a version read that never answers: the notice shows within the timeout", async () => {
        native.readStagedBuildId.mockResolvedValue(NEWER);
        native.readStagedVersion.mockReturnValue(new Promise(() => { }));
        await plugin.start!();
        await flush();
        expect(mine()).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
        expect(mine()).toHaveLength(1);
        expect(whatsNewLink(mine()[0]!.message)).toBeNull();
    });

    it("Restart is still the button", async () => {
        native.readStagedBuildId.mockResolvedValue(NEWER);
        native.readStagedVersion.mockResolvedValue("0.2.9");
        await plugin.start!();
        await flush();
        expect(mine()[0]!.buttonText).toBe("Restart Discord");
    });
});
