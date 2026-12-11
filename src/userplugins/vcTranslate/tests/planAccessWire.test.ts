import { describe, expect, it, vi } from "vitest";

import { AI_ONLY_HEADER, fetchRelayStatus } from "../engines/relay";
import { relayStatus } from "../native";

/**
 * 0.2.9 ON THE WIRE. The relay's `access` object (planAccess.ts) and
 * `accessUnknown` come through the relay engine's parser and across the main
 * process (native.ts, which the browser add-on's background runs too, so the
 * add-on gets the same button and panels), field by field. A malformed
 * `access` is dropped, never trusted. The AI-only marker goes on every call,
 * or the relay answers as 0.2.8.
 */

const EV = {} as never;
const INSTALL = "free_" + "e".repeat(32);
const ACCESS = {
    state: "on", kind: "new", periodDays: 3, startedAt: 1_700_000_000_000, endsAt: 1_700_259_200_000, daysLeft: 2,
    boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false, resetsAt: 1_700_006_400_000
};
const body = (extra: Record<string, unknown>) => ({
    ok: true, linked: true, automatic: false, ai: true, previews: { used: 0, cap: 0 }, token: "t.s", tokenExpiresAt: 1_800_000_000_000, now: 1_700_000_000_000, ...extra
});
const answer = (json: unknown) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => json });

describe("the relay's access, parsed and carried", () => {
    it("fetchRelayStatus parses access and check.gives, and sends the AI-only marker", async () => {
        const fetchImpl = answer(body({ access: ACCESS, check: { valid: true, automatic: false, ai: false, gives: "promo" } }));
        const out = await fetchRelayStatus(INSTALL, fetchImpl as any, INSTALL);
        expect(out.access).toEqual(ACCESS);
        expect(out.check).toEqual({ valid: true, automatic: false, ai: false, gives: "promo" });
        expect(fetchImpl.mock.calls[0][1].headers[AI_ONLY_HEADER]).toBe("1");
    });

    it("a malformed access is left out; a 0.2.8 relay's answer has none", async () => {
        expect((await fetchRelayStatus(INSTALL, answer(body({ access: { state: "forever" } })) as any, INSTALL)).access).toBeUndefined();
        expect((await fetchRelayStatus(INSTALL, answer(body({})) as any, INSTALL)).access).toBeUndefined();
    });

    it("native relayStatus carries access and accessUnknown across, only when stated", async () => {
        const orig = globalThis.fetch;
        try {
            globalThis.fetch = answer(body({ access: ACCESS })) as any;
            expect(await relayStatus(EV, INSTALL, INSTALL)).toMatchObject({ ok: true, ai: true, access: ACCESS });
            globalThis.fetch = answer(body({ accessUnknown: true, ai: undefined, token: undefined, tokenExpiresAt: undefined })) as any;
            const unknown = await relayStatus(EV, INSTALL, INSTALL) as any;
            expect(unknown.accessUnknown).toBe(true);
            expect(unknown.access).toBeUndefined();
            globalThis.fetch = answer(body({})) as any;
            const plain = await relayStatus(EV, INSTALL, INSTALL) as any;
            expect(plain.access).toBeUndefined();
            expect(plain.accessUnknown).toBeUndefined();
        } finally {
            globalThis.fetch = orig;
        }
    });
});
