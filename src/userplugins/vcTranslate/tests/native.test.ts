import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock at the module boundary: translateBatch calls the relay engine
// directly, so this is the only seam. Without it these tests would hit the
// network. PARTIAL mock: only the network-calling functions are replaced.
vi.mock("../engines/relay", async importOriginal => ({
    // `as`, not a type argument: `vi` is untyped when this file is compiled
    // inside the Vencord checkout (vitest resolves only from this repo), and a
    // type argument on an untyped call is a hard TS error there.
    ...(await importOriginal() as typeof import("../engines/relay")),
    translateWithRelayDetailed: vi.fn(),
    fetchRelayStatus: vi.fn(),
    fetchRelayCheckout: vi.fn(),
    fetchRelayRedeem: vi.fn(),
    fetchRelayLink: vi.fn()
}));

import { fetchRelayCheckout, fetchRelayLink, fetchRelayRedeem, fetchRelayStatus, translateWithRelayDetailed } from "../engines/relay";
import { relayCheckout, relayLink, relayRedeem, relayStatus, translateBatch } from "../native";
import { SEND_IN_FETCH_TIMEOUT_MS } from "../engines/relay";
import { HttpError } from "../httpError";
import type { BatchRequest, Result } from "../types";

const relay = vi.mocked(translateWithRelayDetailed);
const relayStatusFetch = vi.mocked(fetchRelayStatus);

const req: BatchRequest = {
    messages: [{ id: "1", author: "ana", text: "hola" }],
    context: [],
    targetLang: "en"
};
const reqJson = JSON.stringify(req);

// Vencord injects the IpcMainInvokeEvent; nothing in translateBatch touches it,
// so a bare cast keeps electron out of this package's dependency graph.
const EV = {} as never;

/**
 * Drive translateBatch to completion under fake timers so the 1000ms retry
 * backoff does not make every retry test take a real second.
 */
async function run(engine: string, apiKey: string, json = reqJson, install?: string) {
    const p = translateBatch(EV, engine as never, apiKey, json, undefined, false, install);
    const settled = Promise.allSettled([p]);
    await vi.runAllTimersAsync();
    const [outcome] = await settled;
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
}

/** A relay failure as engines/relay.ts throws it: an HttpError, with what the relay's body said. */
function relayError(status: number, word?: string, extra: Record<string, unknown> = {}): Error {
    const err = new HttpError(`relay: HTTP ${status}${word ? ` ${word}` : ""}`, status, extra.retryAfterMs as number | undefined);
    if (word !== undefined) (err as any).errorCode = word;
    Object.assign(err, extra);
    return err;
}

beforeEach(() => {
    vi.useFakeTimers();
    relay.mockReset();
    relayStatusFetch.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("translateBatch — request payload", () => {
    it("rejects a malformed request payload without calling any engine", async () => {
        const res = await run("relay", "", "not json");
        expect(res).toEqual({ ok: false, error: "bad request payload" });
        expect(relay).not.toHaveBeenCalled();
    });
});

describe("translateBatch — the relay is the one engine (0.2.9)", () => {
    it("passes the relay's results, ceiling, counts and clock through", async () => {
        const results: Result[] = [{ id: "1", lang: "es", text: "hello", skip: false }];
        relay.mockResolvedValue({ results, rpmLimit: 60, used: 2, cap: 5, serverNow: 1_700_000_000_000 });

        const res = await run("relay", "slp_code", reqJson, "free_" + "a".repeat(32));

        expect(res).toEqual({ ok: true, results, quotaLimitPerMinute: 60, quotaUsed: 2, quotaCap: 5, serverNow: 1_700_000_000_000 });
        expect(relay).toHaveBeenCalledTimes(1);
        expect(relay.mock.calls[0][0]).toEqual(req);
        expect(relay.mock.calls[0][1]).toBe("slp_code");
        expect(relay.mock.calls[0][3]).toBe("free_" + "a".repeat(32));
    });

    it("refuses Google, the judge and every bring-your-own-key engine, sending nothing anywhere", async () => {
        // Worst case: an old setting, a stale renderer or the add-on's bridge
        // names an engine this build does not run. Nothing may leave for it,
        // and the refusal is a 4xx: it is not retried.
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);
        try {
            for (const engine of ["google", "judge", "claude", "gemini", "groq", "", "relay "]) {
                const res = await run(engine, "AIza-or-sk-key");
                expect(res.ok, engine).toBe(false);
                expect((res as { error: string }).error, engine).toMatch(/HTTP 400 engine not available/);
            }
            expect(relay).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("translateBatch — isRetryable classifier boundaries", () => {
    // Only failures that can plausibly succeed a second later are retried,
    // once: a 5xx, a network error. A 4xx repeats identically.

    it("does not retry a 401 — the same refused code fails identically", async () => {
        relay.mockRejectedValue(relayError(401));
        const res = await run("relay", "bad");
        expect(relay).toHaveBeenCalledTimes(1);
        expect(res).toEqual({ ok: false, error: "relay: HTTP 401", retryAfterMs: undefined });
    });

    it("does not retry a 400, a 402 or a 403 either", async () => {
        for (const status of [400, 402, 403]) {
            relay.mockReset();
            relay.mockRejectedValue(relayError(status));
            await run("relay", "k");
            expect(relay, String(status)).toHaveBeenCalledTimes(1);
        }
    });

    it("does NOT retry a 429 — the retry is a guaranteed second failure at double the cost", async () => {
        relay.mockRejectedValue(relayError(429));
        await run("relay", "k");
        expect(relay).toHaveBeenCalledTimes(1);
    });

    it("retries a 500 and a 503 once", async () => {
        for (const status of [500, 503]) {
            relay.mockReset();
            relay.mockRejectedValue(relayError(status));
            await run("relay", "k");
            expect(relay, String(status)).toHaveBeenCalledTimes(2);
        }
    });

    it("retries a bare network error once", async () => {
        relay.mockRejectedValue(new Error("fetch failed"));
        await run("relay", "k");
        expect(relay).toHaveBeenCalledTimes(2);
    });

    it("a Send in message is never retried (it may have been counted), and waits 10 s at most", async () => {
        const sendIn = JSON.stringify({ ...req, sendIn: true });
        for (const err of [relayError(500), new Error("fetch failed")]) {
            relay.mockReset();
            relay.mockRejectedValue(err);
            const res = await run("relay", "k", sendIn);
            expect(res.ok).toBe(false);
            expect(relay).toHaveBeenCalledTimes(1);
            expect(relay.mock.calls[0]![4]).toBe(SEND_IN_FETCH_TIMEOUT_MS);
        }
        expect(SEND_IN_FETCH_TIMEOUT_MS).toBe(10_000);
        // Any other request keeps its one retry and the usual wait.
        relay.mockReset();
        relay.mockRejectedValue(relayError(500));
        await run("relay", "k");
        expect(relay).toHaveBeenCalledTimes(2);
        expect(relay.mock.calls[0]![4]).toBeUndefined();
    });

    it("succeeds on the retry when the relay comes back", async () => {
        relay.mockRejectedValueOnce(relayError(503)).mockResolvedValueOnce({ results: [{ id: "1", skip: true }] });
        const res = await run("relay", "k");
        expect(res).toMatchObject({ ok: true, results: [{ id: "1", skip: true }] });
    });
});

describe("translateBatch — retryAfterMs", () => {
    it("prefers the relay's own retry hint over the 30s default", async () => {
        relay.mockRejectedValue(relayError(429, undefined, { retryAfterMs: 5_000 }));
        const res = await run("relay", "k");
        expect(res).toEqual({ ok: false, error: "relay: HTTP 429", retryAfterMs: 5_000 });
    });

    it("falls back to the 30s default when the relay attached no hint", async () => {
        relay.mockRejectedValue(relayError(429));
        const res = await run("relay", "k");
        expect((res as { retryAfterMs?: number }).retryAfterMs).toBe(30_000);
    });

    it("ignores a non-numeric retryAfterMs property rather than trusting it blindly", async () => {
        const err = relayError(429);
        (err as { retryAfterMs?: unknown }).retryAfterMs = "soon";
        relay.mockRejectedValue(err);
        const res = await run("relay", "k");
        expect((res as { retryAfterMs?: number }).retryAfterMs).toBe(30_000);
    });

    it("keeps the wait a 503 states (the relay's off switch or the provider's limit)", async () => {
        relay.mockRejectedValue(relayError(503, undefined, { retryAfterMs: 120_000 }));
        const res = await run("relay", "k");
        expect((res as { retryAfterMs?: number }).retryAfterMs).toBe(120_000);
    });

    it("leaves retryAfterMs undefined for a failure that states no wait", async () => {
        relay.mockRejectedValue(relayError(401));
        const res = await run("relay", "k");
        expect(res.ok).toBe(false);
        expect((res as { retryAfterMs?: number }).retryAfterMs).toBeUndefined();
    });

    it("carries the hidden ceiling's word and its wait to midnight across the IPC boundary", async () => {
        // 429 ai_paused (spec decision 5): the renderer holds ✦ until the
        // wait is over and shows one notice. Both facts must survive IPC.
        relay.mockRejectedValue(relayError(429, "ai_paused", { retryAfterMs: 9 * 3_600_000 }));
        const res = await run("relay", "k");
        expect(res).toMatchObject({ ok: false, errorCode: "ai_paused", retryAfterMs: 9 * 3_600_000 });
    });

    it("carries the relay's refusal word and clock across the IPC boundary", async () => {
        relay.mockRejectedValue(relayError(402, "ai_required", { serverNow: 1_700_000_000_000 }));
        const res = await run("relay", "k");
        expect(res).toMatchObject({ ok: false, errorCode: "ai_required", serverNow: 1_700_000_000_000 });
    });

    it("carries the relay's stated ceiling on a 429, and invents none", async () => {
        relay.mockRejectedValue(relayError(429, undefined, { retryAfterMs: 552, quotaLimitPerMinute: 20 }));
        expect(await run("relay", "k")).toEqual({ ok: false, error: "relay: HTTP 429", retryAfterMs: 552, quotaLimitPerMinute: 20 });

        relay.mockRejectedValue(relayError(429));
        expect((await run("relay", "k") as { quotaLimitPerMinute?: number }).quotaLimitPerMinute).toBeUndefined();

        const odd = relayError(429);
        (odd as { quotaLimitPerMinute?: unknown }).quotaLimitPerMinute = "twenty";
        relay.mockRejectedValue(odd);
        expect((await run("relay", "k") as { quotaLimitPerMinute?: number }).quotaLimitPerMinute).toBeUndefined();
    });

    it("does not treat a bare 429 without the HTTP prefix as a rate limit", async () => {
        // isRetryable and the retryAfterMs signal must agree on what a message
        // means; both use the strict /\bHTTP (\d{3})\b/ extractor.
        relay.mockRejectedValue(new Error("relay: 429 tokens over budget"));
        const res = await run("relay", "k");
        expect((res as { retryAfterMs?: number }).retryAfterMs).toBeUndefined();
    });

    it("reads the status from the RAW message, so scrubbing cannot desync it from isRetryable", async () => {
        // A degenerate code that happens to contain the status text. Both
        // decisions must classify the RAW message: read off the SCRUBBED string
        // they would see "[redacted]", find no status, and then skip the pause
        // hint and fall into the "no status → retry" default.
        const key = "HTTP 429";
        relay.mockRejectedValue(new Error("relay: HTTP 429"));

        const res = await run("relay", key);

        expect(relay).toHaveBeenCalledTimes(1);            // isRetryable saw the 429
        expect((res as { retryAfterMs?: number }).retryAfterMs).toBe(30_000);   // and so did this
        // ...while the value that crosses IPC is still scrubbed.
        expect((res as { error: string }).error).toBe("relay: [redacted]");
    });
});

describe("translateBatch — credential safety", () => {
    it("never returns the code in the error string", async () => {
        // translateBatch echoes err.message verbatim, so an error that put the
        // credential in it would leak it into the renderer.
        const key = "slp_secret-value-do-not-leak";
        relay.mockRejectedValue(new Error(`relay: HTTP 401 for code ${key}`));

        const res = await run("relay", key);

        expect(res.ok).toBe(false);
        expect((res as { error: string }).error).not.toContain(key);
    });

    it("does not redact anything when the credential is blank", async () => {
        // Guard against a scrubber that treats an empty key as a match and
        // shreds every error message into single characters.
        relay.mockRejectedValue(new Error("relay: HTTP 500"));
        const res = await run("relay", "");
        expect((res as { error: string }).error).toBe("relay: HTTP 500");
    });

    it("does not mangle an unrelated message when the credential is whitespace-only", async () => {
        // A whitespace-only credential is not a secret, but it IS a live
        // separator: a length-only blank check would replace every three-space
        // run in this message with [redacted].
        relay.mockRejectedValue(new Error("relay: HTTP 500   three   spaces"));
        const res = await run("relay", "   ");
        const { error } = res as { error: string };
        expect(error).toBe("relay: HTTP 500   three   spaces");
        expect(error).not.toContain("[redacted]");
    });
});

describe("relayStatus — today's taste count, read without spending one", () => {
    it("returns the plan and the count the relay stated", async () => {
        relayStatusFetch.mockResolvedValue({ plan: "taste", used: 2, cap: 3 });

        expect(await relayStatus(EV, "free_abc")).toEqual({
            ok: true, plan: "taste", used: 2, cap: 3
        });
    });

    it("never throws — an unreachable relay means the count is unknown, not zero", async () => {
        // A free install's three tastes must survive a transient network
        // fault. The renderer reads ok:false as "count unknown" and still
        // offers the button (see taste.ts).
        relayStatusFetch.mockRejectedValue(new Error("relay: HTTP 502"));

        const res = await relayStatus(EV, "free_abc");

        expect(res.ok).toBe(false);
        expect((res as { error: string }).error).toContain("HTTP 502");
    });

    it("never returns the install id in the error string", async () => {
        // Same discipline as scrubbing an API key out of translateBatch's
        // error: the id is the one identifier this tier sends, and it has no
        // business in a log or a toast.
        const id = `free_${"a".repeat(32)}`;
        relayStatusFetch.mockRejectedValue(new Error(`relay: HTTP 401 for ${id}`));

        const res = await relayStatus(EV, id);

        expect(res.ok).toBe(false);
        expect((res as { error: string }).error).not.toContain(id);
    });
});

describe("relayCheckout: a checkout URL for this install", () => {
    const checkoutFetch = vi.mocked(fetchRelayCheckout);

    it("returns the URL the relay gave", async () => {
        checkoutFetch.mockResolvedValue("https://checkout.dodopayments.com/session/cks_1");
        expect(await relayCheckout(EV, "free_abc", "monthly")).toEqual({ ok: true, url: "https://checkout.dodopayments.com/session/cks_1" });
        expect(checkoutFetch).toHaveBeenCalledWith("free_abc", "monthly", fetch, undefined, undefined);
    });

    it("sends the install along, accepts the automatic plan, and passes the relay's refusal word on", async () => {
        checkoutFetch.mockResolvedValue("https://checkout.dodopayments.com/session/cks_2");
        await relayCheckout(EV, "slp_code", "automatic", "free_abc");
        expect(checkoutFetch).toHaveBeenCalledWith("slp_code", "automatic", fetch, undefined, "free_abc");
        const refused = Object.assign(new Error("relay checkout: HTTP 403 automatic_required"), { errorCode: "automatic_required" });
        checkoutFetch.mockRejectedValue(refused);
        expect(await relayCheckout(EV, "slp_code", "annual", "free_abc")).toEqual({
            ok: false, error: "relay checkout: HTTP 403 automatic_required", errorCode: "automatic_required"
        });
        expect(await relayCheckout(EV, "slp_code", "forever", "free_abc")).toEqual({ ok: false, error: "unknown plan" });
        // 0.2.15: lifetime ($19.99 once) is a plan the relay sells.
        checkoutFetch.mockResolvedValue("https://checkout.dodopayments.com/session/cks_3");
        expect(await relayCheckout(EV, "slp_code", "lifetime", "free_abc")).toEqual({ ok: true, url: "https://checkout.dodopayments.com/session/cks_3" });
    });

    it("never throws, and never returns the install id", async () => {
        const id = `free_${"a".repeat(32)}`;
        checkoutFetch.mockRejectedValue(new Error(`relay checkout: HTTP 503 for ${id}`));
        const res = await relayCheckout(EV, id, "annual");
        expect(res.ok).toBe(false);
        expect((res as { error: string }).error).not.toContain(id);
    });

    it("says whether the relay answered at all: its HTTP status on a refusal, none when unreachable", async () => {
        const { HttpError } = await import("../httpError");
        checkoutFetch.mockRejectedValue(Object.assign(new HttpError("relay checkout: HTTP 503", 503), { errorCode: "checkout_unavailable" }));
        expect(await relayCheckout(EV, "slp_code", "automatic", "free_abc")).toEqual({
            ok: false, error: "relay checkout: HTTP 503", errorCode: "checkout_unavailable", status: 503
        });
        checkoutFetch.mockRejectedValue(new TypeError("fetch failed"));
        const unreachable = await relayCheckout(EV, "slp_code", "automatic", "free_abc");
        expect(unreachable).toEqual({ ok: false, error: "fetch failed" });
    });

    it("refuses an unknown plan without a request", async () => {
        checkoutFetch.mockReset();
        expect((await relayCheckout(EV, "free_abc", "forever")).ok).toBe(false);
        expect(checkoutFetch).not.toHaveBeenCalled();
    });

    it("passes a linked purchase through relayStatus", async () => {
        relayStatusFetch.mockResolvedValue({ plan: "trial", used: 0, cap: 300, purchase: { code: "LK-1", plan: "monthly" } });
        expect(await relayStatus(EV, "free_abc")).toEqual({
            ok: true, plan: "trial", used: 0, cap: 300, purchase: { code: "LK-1", plan: "monthly" }
        });
    });
});

describe("the paid-only model (v2) through the main process", () => {
    const INSTALL = "free_" + "c".repeat(32);
    const redeemFetch = vi.mocked(fetchRelayRedeem);

    it("status: passes the install along, and the entitlement fields through", async () => {
        relayStatusFetch.mockResolvedValue({
            plan: "", used: 0, cap: 0, automatic: true, ai: false, code: "slp_x", previews: { used: 1, cap: 3 },
            token: "p.s", tokenExpiresAt: 99
        });
        expect(await relayStatus(EV, "slp_code", INSTALL)).toEqual({
            ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: false, code: "slp_x",
            previews: { used: 1, cap: 3 }, token: "p.s", tokenExpiresAt: 99
        });
        expect(relayStatusFetch).toHaveBeenLastCalledWith("slp_code", fetch, INSTALL, { prior: false, check: false });
    });

    it("status: hands the refusal word on, and scrubs both the code and the install id", async () => {
        relayStatusFetch.mockRejectedValue(Object.assign(new Error(`relay: HTTP 403 device_limit ${INSTALL} slp_code`), { errorCode: "device_limit" }));
        const res = await relayStatus(EV, "slp_code", INSTALL) as any;
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("device_limit");
        expect(res.error).not.toContain(INSTALL);
        expect(res.error).not.toContain("slp_code");
    });

    it("redeem: returns the minted code, or the refusal word, never the install id, and never throws", async () => {
        redeemFetch.mockResolvedValue("slp_minted");
        expect(await relayRedeem(EV, INSTALL, "SERVER5")).toEqual({ ok: true, code: "slp_minted" });
        expect(redeemFetch).toHaveBeenLastCalledWith(INSTALL, "SERVER5", fetch);
        redeemFetch.mockRejectedValue(Object.assign(new Error(`relay redeem: HTTP 410 claimed ${INSTALL}`), { errorCode: "claimed" }));
        const res = await relayRedeem(EV, INSTALL, "SERVER5") as any;
        expect(res).toMatchObject({ ok: false, errorCode: "claimed" });
        expect(res.error).not.toContain(INSTALL);
    });
});

describe("account linking through the main process", () => {
    const INSTALL = "free_" + "e".repeat(32);
    /** The signed-in account's id (0.2.8: every link names it, `expect`). */
    const ME = "111111111111111111";
    const linkFetch = vi.mocked(fetchRelayLink);

    it("status: passes linked through, true or false", async () => {
        relayStatusFetch.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: false });
        expect(await relayStatus(EV, INSTALL, INSTALL)).toEqual({ ok: true, plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: false });
        relayStatusFetch.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: true, tokenExpiresAt: 9 });
        expect(await relayStatus(EV, INSTALL, INSTALL)).toMatchObject({ ok: true, automatic: true, linked: true });
    });

    it("link: sends the Discord code with the credential and install, and answers like a status", async () => {
        linkFetch.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: true, ai: true, linked: true, code: "slp_x", tokenExpiresAt: 9, serverNow: 4 });
        expect(await relayLink(EV, "slp_saved", INSTALL, "dc-code", ME)).toEqual({
            ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: true, linked: true, code: "slp_x", tokenExpiresAt: 9, serverNow: 4
        });
        expect(linkFetch).toHaveBeenLastCalledWith("slp_saved", INSTALL, "dc-code", ME, fetch);
    });

    it("link: passes on which saved code the link left out", async () => {
        linkFetch.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: true, codeRefused: "code_in_use" });
        expect(await relayLink(EV, "slp_saved", INSTALL, "dc-code", ME)).toMatchObject({ ok: true, linked: true, codeRefused: "code_in_use" });
    });

    it("link: a refusal is its word and status, with the code, credential and install scrubbed, and never throws", async () => {
        linkFetch.mockRejectedValue(Object.assign(new HttpError(`relay link: HTTP 401 discord_refused ${INSTALL} slp_saved dc-code`, 401), { errorCode: "discord_refused" }));
        const res = await relayLink(EV, "slp_saved", INSTALL, "dc-code", ME) as any;
        expect(res).toMatchObject({ ok: false, errorCode: "discord_refused", status: 401 });
        expect(res.error).not.toContain(INSTALL);
        expect(res.error).not.toContain("slp_saved");
        expect(res.error).not.toContain("dc-code");
        linkFetch.mockRejectedValue(new Error("fetch failed"));
        expect(await relayLink(EV, INSTALL, INSTALL, "dc-code", ME)).toEqual({ ok: false, error: "fetch failed" });
    });

    it("link: refuses arguments that are not strings or a code that is too long, without a request", async () => {
        linkFetch.mockClear();
        expect(await relayLink(EV, INSTALL, INSTALL, "x".repeat(600), ME)).toMatchObject({ ok: false });
        expect(await relayLink(EV, INSTALL, INSTALL, 5 as any, ME)).toMatchObject({ ok: false });
        expect(await relayLink(EV, INSTALL, INSTALL, "", ME)).toMatchObject({ ok: false });
        expect(linkFetch).not.toHaveBeenCalled();
    });
});
