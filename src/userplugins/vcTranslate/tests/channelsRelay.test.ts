import { describe, expect, it, vi } from "vitest";

import { fetchRelayChannels, RELAY_CHANNELS_URL } from "../engines/relay";
import { relayChannels } from "../native";

/** The 🌐 sync's wire: GET / POST /v1/channels, never throwing, short error words only. */

const INSTALL = "free_" + "a".repeat(32);
const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

describe("fetchRelayChannels", () => {
    it("GET sends the v2 headers and keeps only well-formed entries", async () => {
        const fetchImpl = vi.fn(reply(200, {
            ok: true, salt: "0123456789abcdef", now: 5,
            ch: { "00000000000000aa": { s: "on", at: 3 }, "BAD": { s: "on", at: 1 }, "00000000000000bb": { s: "maybe", at: 1 }, "00000000000000cc": { s: "off", at: "1" } }
        }));
        const out = await fetchRelayChannels("CODE", INSTALL, undefined, fetchImpl as any);
        expect(out).toEqual({ ok: true, salt: "0123456789abcdef", now: 5, ch: { "00000000000000aa": { s: "on", at: 3 } } });
        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(RELAY_CHANNELS_URL);
        expect(init.method).toBe("GET");
        expect((init.headers as Record<string, string>)["x-subline-install"]).toBe(INSTALL);
        expect((init.headers as Record<string, string>)["x-subline-api"]).toBe("3");
    });

    it("POST sends the body and maps every refusal to a short word", async () => {
        const cases: [number, unknown, string][] = [
            [409, { ok: false, error: "not_linked" }, "not_linked"],
            [409, { ok: false, error: "salt_changed" }, "salt_changed"],
            [400, { ok: false, error: "bad request" }, "rejected"],
            [413, { ok: false, error: "payload too large" }, "rejected"],
            [429, { ok: false, error: "rate_limited" }, "rate_limited"],
            [503, { ok: false, error: "unavailable" }, "unavailable"],
            [200, { ok: true, salt: "not hex" }, "unavailable"]
        ];
        for (const [status, body, word] of cases) {
            const out = await fetchRelayChannels("CODE", INSTALL, "{}", reply(status, body) as any);
            expect([status, out]).toEqual([status, { ok: false, error: word, status }]);
        }
    });

    it("a relay that never answers is 'network' after the timeout, never a hang or a throw", async () => {
        vi.useFakeTimers();
        try {
            const never = (_: unknown, init: RequestInit) => new Promise<Response>((_, reject) => {
                init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
            });
            const p = fetchRelayChannels("CODE", INSTALL, undefined, never as any, 1_000);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await p).toEqual({ ok: false, error: "network" });
        } finally {
            vi.useRealTimers();
        }
    });

    it("the main-process call refuses an oversized body before any network", async () => {
        const spy = vi.spyOn(globalThis, "fetch");
        expect(await relayChannels(undefined as any, "CODE", INSTALL, "x".repeat(9_000))).toEqual({ ok: false, error: "rejected" });
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});
