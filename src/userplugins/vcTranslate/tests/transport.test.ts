import { afterEach, describe, expect, it, vi } from "vitest";

import { hasTransport, isDesktop, isFirefox, onWebAddonGone, transport, WEB_TRANSPORT_GLOBAL } from "../transport";

/**
 * The transport seam: the desktop helpers when they exist, else the browser
 * add-on's web transport, chosen on every call. Desktop-only calls are safe
 * no-ops without the desktop helpers.
 */

const g = globalThis as any;

afterEach(() => {
    delete g.VencordNative;
    delete g[WEB_TRANSPORT_GLOBAL];
});

const NETWORK = [
    "translateBatch", "relayStatus", "relayLink", "relayLinkPoll", "relayMoveStart", "relayMoveFinish", "relayCheckout", "relayRedeem", "relayPatchHealth", "relaySendFeedback", "relayChannels", "relayPrefs"
] as const;
const ME = "111111111111111111";

describe("transport", () => {
    it("uses the desktop helpers when they exist, with the same arguments and answer", async () => {
        const helpers: Record<string, any> = {};
        for (const name of NETWORK) helpers[name] = vi.fn().mockResolvedValue({ from: "desktop", name });
        const webSide: Record<string, any> = {};
        for (const name of NETWORK) webSide[name] = vi.fn().mockResolvedValue({ from: "web", name });
        g.VencordNative = { pluginHelpers: { VcTranslate: helpers } };
        g[WEB_TRANSPORT_GLOBAL] = webSide;

        expect(isDesktop()).toBe(true);
        expect(await transport.translateBatch("relay", "", "{}", undefined, false, "free_x")).toEqual({ from: "desktop", name: "translateBatch" });
        expect(helpers.translateBatch).toHaveBeenCalledWith("relay", "", "{}", undefined, false, "free_x");
        expect(await transport.relayStatus("c", "i", { check: true })).toEqual({ from: "desktop", name: "relayStatus" });
        expect(helpers.relayStatus).toHaveBeenCalledWith("c", "i", { check: true });
        expect(await transport.relayLink("c", "i", "dc", ME)).toEqual({ from: "desktop", name: "relayLink" });
        expect(helpers.relayLink).toHaveBeenCalledWith("c", "i", "dc", ME);
        // 0.2.8: the browser fallback's poll and Move my plan, with the same arguments.
        await transport.relayLinkPoll("c", "i", "state", ME, "123456", "ticket");
        expect(helpers.relayLinkPoll).toHaveBeenCalledWith("c", "i", "state", ME, "123456", "ticket");
        await transport.relayMoveStart("c", "i");
        expect(helpers.relayMoveStart).toHaveBeenCalledWith("c", "i");
        await transport.relayMoveFinish("c", "i", "ticket", "dc", ME);
        expect(helpers.relayMoveFinish).toHaveBeenCalledWith("c", "i", "ticket", "dc", ME);
        await transport.relayCheckout("c", "automatic", "i");
        await transport.relayRedeem("i", "PROMO");
        await transport.relayPatchHealth("i", "{}");
        await transport.relaySendFeedback("i", "{}");
        await transport.relayChannels("c", "i", "{}");
        expect(helpers.relayChannels).toHaveBeenCalledWith("c", "i", "{}");
        await transport.relayPrefs("c", "i", "{}");
        expect(helpers.relayPrefs).toHaveBeenCalledWith("c", "i", "{}");
        for (const name of NETWORK) {
            expect(helpers[name]).toHaveBeenCalledTimes(1);
            expect(webSide[name]).not.toHaveBeenCalled();
        }
    });

    it("uses the web transport when there are no desktop helpers (Vencord's web build has an empty pluginHelpers)", async () => {
        const webSide: Record<string, any> = {};
        for (const name of NETWORK) webSide[name] = vi.fn().mockResolvedValue({ from: "web", name });
        g.VencordNative = { pluginHelpers: {} };
        g[WEB_TRANSPORT_GLOBAL] = webSide;

        expect(isDesktop()).toBe(false);
        expect(hasTransport()).toBe(true);
        expect(await transport.relayLink("c", "i", "dc", ME)).toEqual({ from: "web", name: "relayLink" });
        expect(webSide.relayLink).toHaveBeenCalledWith("c", "i", "dc", ME);
        expect(await transport.relayLinkPoll("c", "i", "state", ME)).toEqual({ from: "web", name: "relayLinkPoll" });
        expect(await transport.relayMoveStart("c", "i")).toEqual({ from: "web", name: "relayMoveStart" });
        expect(await transport.relayMoveFinish("c", "i", "t", "dc", ME)).toEqual({ from: "web", name: "relayMoveFinish" });
        expect(await transport.translateBatch("relay", "", "{}")).toEqual({ from: "web", name: "translateBatch" });
        expect(await transport.relayStatus("c")).toEqual({ from: "web", name: "relayStatus" });
    });

    it("hears the add-on's \"updated under the page\" from the web transport, never on the desktop", () => {
        let told: (() => void) | null = null;
        const off = vi.fn();
        g.VencordNative = { pluginHelpers: {} };
        g[WEB_TRANSPORT_GLOBAL] = { onAddonGone: (fn: () => void) => { told = fn; return off; } };
        const fn = vi.fn();
        const unsubscribe = onWebAddonGone(fn);
        told!();
        expect(fn).toHaveBeenCalledTimes(1);
        unsubscribe();
        expect(off).toHaveBeenCalledTimes(1);
        // The desktop, an older add-on without it, or none at all: nothing, and no throw.
        g.VencordNative = { pluginHelpers: { VcTranslate: {} } };
        expect(() => onWebAddonGone(fn)()).not.toThrow();
        g.VencordNative = { pluginHelpers: {} };
        g[WEB_TRANSPORT_GLOBAL] = {};
        expect(() => onWebAddonGone(fn)()).not.toThrow();
        delete g[WEB_TRANSPORT_GLOBAL];
        expect(() => onWebAddonGone(fn)()).not.toThrow();
    });

    it("chooses on every call, so a transport that appears later is used", async () => {
        await expect(transport.relayStatus("c")).rejects.toThrow(/no transport/);
        g[WEB_TRANSPORT_GLOBAL] = { relayStatus: vi.fn().mockResolvedValue({ ok: false, error: "x" }) };
        expect(await transport.relayStatus("c")).toEqual({ ok: false, error: "x" });
    });

    it("with no transport at all, network calls fail like a broken IPC call, and the two reports never throw", async () => {
        expect(hasTransport()).toBe(false);
        await expect(transport.translateBatch("relay", "", "{}")).rejects.toThrow();
        await expect(transport.relayLink("c", "i", "dc", ME)).rejects.toThrow();
        await expect(transport.relayLinkPoll("c", "i", "s", ME)).rejects.toThrow();
        await expect(transport.relayMoveStart("c", "i")).rejects.toThrow();
        await expect(transport.relayMoveFinish("c", "i", "t", "dc", ME)).rejects.toThrow();
        await expect(transport.relayCheckout("c", "automatic")).rejects.toThrow();
        await expect(transport.relayRedeem("i", "P")).rejects.toThrow();
        expect(await transport.relayPatchHealth("i", "{}")).toBe(false);
        expect(await transport.relaySendFeedback("i", "{}")).toEqual({ ok: false, error: "unavailable" });
        // The 🌐 sync: no transport is "unavailable", and the choices stay on this computer.
        expect(await transport.relayChannels("c", "i")).toEqual({ ok: false, error: "unavailable" });
        expect(await transport.relayPrefs("c", "i")).toEqual({ ok: false, error: "unavailable" });
    });

    it("desktop-only calls are safe no-ops without the desktop helpers, and never reach the web transport", async () => {
        const webSide = { reportStatus: vi.fn(), readStagedBuildId: vi.fn(), readAppSignals: vi.fn(), askHelperForUpdate: vi.fn() };
        g.VencordNative = { pluginHelpers: {} };
        g[WEB_TRANSPORT_GLOBAL] = webSide;
        expect(await transport.reportStatus("{}")).toBe(false);
        expect(await transport.readStagedBuildId()).toBeNull();
        expect(await transport.readAppSignals()).toEqual({ managed: false, appVersion: null, cannotRepair: false, mac: false });
        expect(webSide.reportStatus).not.toHaveBeenCalled();
        expect(webSide.readStagedBuildId).not.toHaveBeenCalled();
        expect(webSide.readAppSignals).not.toHaveBeenCalled();
        // No background helper in a browser: the store updates the add-on.
        expect(await transport.askHelperForUpdate("b", "0.2.8")).toBe("no-helper");
        expect(webSide.askHelperForUpdate).not.toHaveBeenCalled();
    });

    it("desktop-only calls go to the desktop helpers when they exist", async () => {
        const helpers = {
            reportStatus: vi.fn().mockResolvedValue(true),
            readStagedBuildId: vi.fn().mockResolvedValue("abc"),
            readAppSignals: vi.fn().mockResolvedValue({ managed: true, appVersion: "0.2.6", cannotRepair: false })
        };
        g.VencordNative = { pluginHelpers: { VcTranslate: helpers } };
        expect(await transport.reportStatus("{\"a\":1}")).toBe(true);
        expect(helpers.reportStatus).toHaveBeenCalledWith("{\"a\":1}");
        expect(await transport.readStagedBuildId()).toBe("abc");
        expect(await transport.readAppSignals()).toEqual({ managed: true, appVersion: "0.2.6", cannotRepair: false });
    });

    it("asks the background helper for a new build through the desktop helpers (helperKick.ts)", async () => {
        const askHelperForUpdate = vi.fn().mockResolvedValue("kick");
        g.VencordNative = { pluginHelpers: { VcTranslate: { askHelperForUpdate } } };
        expect(await transport.askHelperForUpdate("abc", "0.2.8")).toBe("kick");
        expect(askHelperForUpdate).toHaveBeenCalledWith("abc", "0.2.8");
    });

    it("an older main process without the ask rejects, which the caller catches (never a crash)", async () => {
        g.VencordNative = { pluginHelpers: { VcTranslate: {} } };
        await expect(transport.askHelperForUpdate("abc", "0.2.8")).rejects.toThrow();
    });

    it("the share image's clipboard write goes to the desktop helpers only; a browser answers false and never reaches the web transport", async () => {
        const copyImagePng = vi.fn().mockResolvedValue(true);
        g.VencordNative = { pluginHelpers: { VcTranslate: { copyImagePng } } };
        expect(await transport.copyImagePng("data:image/png;base64,AAAA")).toBe(true);
        expect(copyImagePng).toHaveBeenCalledWith("data:image/png;base64,AAAA");
        delete g.VencordNative;
        const webSide = { copyImagePng: vi.fn().mockResolvedValue(true) };
        g[WEB_TRANSPORT_GLOBAL] = webSide;
        expect(await transport.copyImagePng("data:image/png;base64,AAAA")).toBe(false);
        expect(webSide.copyImagePng).not.toHaveBeenCalled();
        // An older main process without it rejects; the share panel catches that and offers Save.
        g.VencordNative = { pluginHelpers: { VcTranslate: {} } };
        await expect(transport.copyImagePng("data:image/png;base64,AAAA")).rejects.toThrow();
    });
});

describe("isFirefox: the review request's store choice", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("Firefox's user agent only; Chrome, Edge, none, odd or throwing is not Firefox", () => {
        vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0" });
        expect(isFirefox()).toBe(true);
        vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0" });
        expect(isFirefox()).toBe(false);
        vi.stubGlobal("navigator", undefined);
        expect(isFirefox()).toBe(false);
        vi.stubGlobal("navigator", { userAgent: 42 });
        expect(isFirefox()).toBe(false);
        vi.stubGlobal("navigator", { get userAgent() { throw new Error("gone"); } });
        expect(isFirefox()).toBe(false);
    });
});
