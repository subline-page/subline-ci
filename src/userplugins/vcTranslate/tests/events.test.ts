import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FUNNEL_EVENTS, postEvent, RELAY_EVENT_URL } from "../engines/relay";
import { __resetEventsForTests, priceSeenApplies, sendEvent, setEventSource } from "../events";
import { relayEvent } from "../native";
import { transport, WEB_TRANSPORT_GLOBAL } from "../transport";

/**
 * FUNNEL STEPS (relay POST /v1/event): fire and forget, once per step per
 * session, never a throw, nothing without an install id or a transport.
 */

const g = globalThis as any;
const INSTALL = "free_" + "a".repeat(32);
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function desktopWith(relayEvent: (...args: any[]) => any) {
    g.VencordNative = { pluginHelpers: { VcTranslate: { relayEvent } } };
}

beforeEach(() => {
    __resetEventsForTests();
});

afterEach(() => {
    delete g.VencordNative;
    delete g[WEB_TRANSPORT_GLOBAL];
    __resetEventsForTests();
});

describe("sendEvent", () => {
    it("sends each step once per session, with the credential, the install and the name", async () => {
        const fn = vi.fn().mockResolvedValue(true);
        desktopWith(fn);
        setEventSource(() => ({ credential: INSTALL, install: INSTALL }));
        sendEvent("link_prompt");
        sendEvent("link_prompt");
        sendEvent("link_open");
        await flush();
        sendEvent("link_prompt");
        await flush();
        expect(fn.mock.calls).toEqual([[INSTALL, INSTALL, "link_prompt"], [INSTALL, INSTALL, "link_open"]]);
    });

    it("returns at once: nothing is awaited by the caller", () => {
        let resolve!: (v: boolean) => void;
        desktopWith(vi.fn(() => new Promise<boolean>(r => { resolve = r; })));
        setEventSource(() => ({ credential: INSTALL, install: INSTALL }));
        expect(sendEvent("link_done")).toBeUndefined();
        resolve?.(true);
    });

    it("never throws and never retries when the call fails, rejects or throws", async () => {
        const rejecting = vi.fn().mockRejectedValue(new Error("ipc down"));
        desktopWith(rejecting);
        setEventSource(() => ({ credential: INSTALL, install: INSTALL }));
        expect(() => sendEvent("link_cancel")).not.toThrow();
        await flush();
        sendEvent("link_cancel");
        await flush();
        expect(rejecting).toHaveBeenCalledTimes(1);

        const throwing = vi.fn(() => { throw new Error("sync throw"); });
        desktopWith(throwing);
        expect(() => sendEvent("price_seen")).not.toThrow();
        await flush();
        expect(throwing).toHaveBeenCalledTimes(1);

        setEventSource(() => { throw new Error("source broke"); });
        expect(() => sendEvent("link_open")).not.toThrow();
    });

    it("sends nothing without an install id, and the step can still go once there is one", async () => {
        const fn = vi.fn().mockResolvedValue(true);
        desktopWith(fn);
        let who: { credential: string; install: string; } | null = null;
        setEventSource(() => who);
        sendEvent("link_prompt");
        await flush();
        expect(fn).not.toHaveBeenCalled();
        who = { credential: "slp_code", install: INSTALL };
        sendEvent("link_prompt");
        await flush();
        expect(fn).toHaveBeenCalledWith("slp_code", INSTALL, "link_prompt");
    });

    it("sends nothing when not configured (no source, or no transport)", async () => {
        const fn = vi.fn().mockResolvedValue(true);
        desktopWith(fn);
        sendEvent("link_prompt");
        await flush();
        expect(fn).not.toHaveBeenCalled();
        delete g.VencordNative;
        setEventSource(() => ({ credential: INSTALL, install: INSTALL }));
        expect(() => sendEvent("link_prompt")).not.toThrow();
        await flush();
    });

    it("an unknown name is never sent", async () => {
        const fn = vi.fn().mockResolvedValue(true);
        desktopWith(fn);
        setEventSource(() => ({ credential: INSTALL, install: INSTALL }));
        sendEvent("something_else" as any);
        await flush();
        expect(fn).not.toHaveBeenCalled();
    });
});

describe("priceSeenApplies", () => {
    it("only a linked account with no plan and no code", () => {
        expect(priceSeenApplies({ linkState: "linked", level: "none", code: "" })).toBe(true);
        expect(priceSeenApplies({ linkState: "unlinked", level: "none", code: "" })).toBe(false);
        expect(priceSeenApplies({ linkState: "unknown", level: "none", code: "" })).toBe(false);
        expect(priceSeenApplies({ linkState: "linked", level: "automatic", code: "" })).toBe(false);
        expect(priceSeenApplies({ linkState: "linked", level: "ai", code: "" })).toBe(false);
        expect(priceSeenApplies({ linkState: "linked", level: "none", code: "slp_x" })).toBe(false);
    });
});

describe("transport.relayEvent", () => {
    it("false with no transport, or an older main process without it; never rejects", async () => {
        expect(await transport.relayEvent("c", "i", "link_open")).toBe(false);
        g.VencordNative = { pluginHelpers: { VcTranslate: {} } };
        expect(await transport.relayEvent("c", "i", "link_open")).toBe(false);
        desktopWith(vi.fn().mockRejectedValue(new Error("x")));
        expect(await transport.relayEvent("c", "i", "link_open")).toBe(false);
    });

    it("the web transport when there are no desktop helpers", async () => {
        const fn = vi.fn().mockResolvedValue(true);
        g[WEB_TRANSPORT_GLOBAL] = { relayEvent: fn };
        expect(await transport.relayEvent("c", "i", "link_done")).toBe(true);
        expect(fn).toHaveBeenCalledWith("c", "i", "link_done");
    });
});

describe("postEvent (the request)", () => {
    it("POSTs {\"e\": name} to /v1/event with the relay headers", async () => {
        const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        expect(await postEvent("slp_code", INSTALL, "price_seen", fetchImpl as any)).toBe(true);
        expect(RELAY_EVENT_URL).toBe("https://relay.subline.page/v1/event");
        const [url, init] = fetchImpl.mock.calls[0]!;
        expect(url).toBe(RELAY_EVENT_URL);
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body)).toEqual({ e: "price_seen" });
        expect(init.headers.authorization).toBe("Bearer slp_code");
        expect(init.headers["x-subline-install"]).toBe(INSTALL);
        expect(init.headers["x-subline-api"]).toBe("3");
        expect(init.headers["x-subline-client"]).toMatch(/^vcTranslate\//);
        expect(init.headers["content-type"]).toBe("application/json");
    });

    it("every contract name, and only those", () => {
        expect([...FUNNEL_EVENTS]).toEqual([
            "link_prompt", "link_open", "link_done", "link_cancel", "price_seen",
            "last_day_shown", "last_day_subscribe", "last_day_later", "ended_shown", "plan_button",
            "price_seen_ended", "price_seen_button", "price_seen_other",
            "sub_ended_monthly", "sub_ended_annual", "sub_ended_lifetime",
            "sub_button_monthly", "sub_button_annual", "sub_button_lifetime",
            "sub_other_monthly", "sub_other_annual", "sub_other_lifetime",
            "code_tap", "elsewhere_tap",
            "confirm_shown", "confirm_yes", "confirm_no_account",
            "co_opened", "co_blocked", "co_unreachable",
            "close_ended", "close_button", "close_other",
            "paid_on",
            "sum_bar", "sum_click", "sum_free_tap",
            "heard_server", "heard_friend", "heard_reddit", "heard_video", "heard_search", "heard_store", "heard_other"
        ]);
    });

    it("a network failure or a timeout is false, never a throw", async () => {
        expect(await postEvent("c", INSTALL, "link_open", vi.fn().mockRejectedValue(new TypeError("fetch failed")) as any)).toBe(false);
        expect(await postEvent("c", INSTALL, "link_open", vi.fn().mockResolvedValue(new Response(null, { status: 500 })) as any)).toBe(false);
        vi.useFakeTimers();
        try {
            const hanging = vi.fn((_u: string, init: any) => new Promise((_, reject) => {
                init.signal.addEventListener("abort", () => reject(new Error("aborted")));
            }));
            const p = postEvent("c", INSTALL, "link_open", hanging as any, 100);
            await vi.advanceTimersByTimeAsync(150);
            expect(await p).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("the main process sends only known names with string credentials", async () => {
        const realFetch = g.fetch;
        const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        g.fetch = fetchSpy;
        try {
            expect(await relayEvent(null as any, "c", INSTALL, "evil")).toBe(false);
            expect(await relayEvent(null as any, 5 as any, INSTALL, "link_open")).toBe(false);
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(await relayEvent(null as any, "c", INSTALL, "link_open")).toBe(true);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        } finally {
            g.fetch = realFetch;
        }
    });
});
