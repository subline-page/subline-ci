import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The browser add-on names the OS on every relay request (0.2.15), as the
 * desktop does: background.ts reads runtime.getPlatformInfo() once and hands
 * the word to the plugin's relay headers. Loaded here with a fake browser.
 */
function fakeBrowser(platform: () => unknown) {
    return {
        runtime: {
            id: "addon-id",
            getManifest: () => ({ version: "0.2.15", manifest_version: 3 }),
            onMessage: { addListener: vi.fn() },
            getPlatformInfo: platform
        }
    };
}

afterEach(() => {
    vi.resetModules();
    delete (globalThis as any).chrome;
});

async function headersWith(platform: () => unknown) {
    (globalThis as any).chrome = fakeBrowser(platform);
    // A specifier the type check does not follow: the background pulls in the whole plugin.
    const background = "../packaging/browser/background";
    await import(/* @vite-ignore */ background);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const { relayHeaders } = await import("../../src/userplugins/vcTranslate/engines/relay");
    return relayHeaders("cred", "free_" + "0".repeat(32));
}

describe("the add-on's x-subline-os", () => {
    it("Windows, Mac and Linux by their word; a Chromebook is other", async () => {
        for (const [os, word] of [["win", "win"], ["mac", "mac"], ["linux", "linux"], ["cros", "other"]] as const) {
            vi.resetModules();
            const h = await headersWith(() => Promise.resolve({ os }));
            expect(h["x-subline-os"], os).toBe(word);
            expect(h["x-subline-app"]).toBe("addon/0.2.15");
        }
    });

    it("a browser that cannot say, or refuses, sends no header and breaks nothing", async () => {
        expect((await headersWith(() => Promise.reject(new Error("no"))))["x-subline-os"]).toBeUndefined();
        vi.resetModules();
        expect((await headersWith(() => { throw new Error("gone"); }))["x-subline-os"]).toBeUndefined();
        vi.resetModules();
        expect((await headersWith(() => undefined))["x-subline-os"]).toBeUndefined();
    });
});
