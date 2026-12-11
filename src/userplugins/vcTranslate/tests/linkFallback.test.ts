import { describe, expect, it, vi } from "vitest";

import { DISCORD_CLIENT_ID, LINK_REDIRECT_URI } from "../link";
import {
    authorizeUrl, DISCORD_AUTHORIZE_URL, FALLBACK_POLL_EVERY_MS, FALLBACK_POLL_FOR_MS, type FallbackDeps, newLinkState, runBrowserLink
} from "../linkFallback";
import type { RelayLinkPollResponse } from "../native";

/**
 * THE AUTHORIZE FALLBACK (linkFallback.ts), driven with a fake clock: the
 * state, the order (register, then open), the 2 s poll for 5 minutes, the
 * pairing code, and every way it ends.
 */

const STATE = "S".repeat(43);
const linked: RelayLinkPollResponse = { ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: true };
const pending: RelayLinkPollResponse = { ok: true, waiting: "pending" };
const pairNeeded: RelayLinkPollResponse = { ok: true, waiting: "pair_needed" };

/** A run with a clock that moves only when the run sleeps. */
function harness(answers: (RelayLinkPollResponse | Error)[], over: Partial<FallbackDeps> = {}) {
    let clock = 0;
    const order: string[] = [];
    const polls: (string | undefined)[] = [];
    const poll = vi.fn(async (state: string, pair?: string) => {
        expect(state).toBe(STATE);
        order.push("poll");
        polls.push(pair);
        const next = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (next instanceof Error) throw next;
        return next;
    });
    const open = vi.fn((url: string) => { order.push(`open:${url}`); return true; });
    const deps: FallbackDeps = {
        poll, open,
        askPair: vi.fn(async () => "123456"),
        alive: () => true,
        state: STATE,
        now: () => clock,
        sleep: async ms => { clock += ms; },
        ...over
    };
    return { deps, poll, open, order, polls, clock: () => clock };
}

describe("the state and the authorize URL", () => {
    it("the state is 32 random bytes in base64url: 43 characters the relay accepts", () => {
        const s = newLinkState();
        expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(newLinkState()).not.toBe(s);
        // Every byte value maps into the alphabet (no +, /, =).
        expect(newLinkState(b => b.fill(0xFF))).toBe("_".repeat(42) + "8");
        expect(newLinkState(b => b.fill(0xFB))).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it("is Discord's own page for Subline's app: identify only, a code, the relay's callback, the state", () => {
        const url = new URL(authorizeUrl(STATE));
        expect(`${url.origin}${url.pathname}`).toBe(DISCORD_AUTHORIZE_URL);
        expect(url.origin).toBe("https://discord.com");
        expect(Object.fromEntries(url.searchParams)).toEqual({
            client_id: DISCORD_CLIENT_ID, response_type: "code", redirect_uri: LINK_REDIRECT_URI, scope: "identify", state: STATE
        });
    });
});

describe("runBrowserLink", () => {
    it("registers the state with a first poll BEFORE the browser opens, then links", async () => {
        const h = harness([pending, pending, linked]);
        const out = await runBrowserLink(h.deps);
        expect(out).toEqual({ kind: "linked", answer: linked });
        expect(h.order[0]).toBe("poll");
        expect(h.order[1]).toBe(`open:${authorizeUrl(STATE)}`);
        expect(h.poll).toHaveBeenCalledTimes(3);
    });

    it("polls every 2 seconds", async () => {
        const h = harness([pending, pending, pending, linked]);
        await runBrowserLink(h.deps);
        expect(h.clock()).toBe(3 * FALLBACK_POLL_EVERY_MS);
    });

    it("gives up after 5 minutes of waiting", async () => {
        const h = harness([pending]);
        expect(await runBrowserLink(h.deps)).toEqual({ kind: "timeout" });
        expect(h.clock()).toBe(FALLBACK_POLL_FOR_MS);
        expect(h.poll).toHaveBeenCalledTimes(1 + FALLBACK_POLL_FOR_MS / FALLBACK_POLL_EVERY_MS);
    });

    it("a network fault or a relay hiccup is waited out, never the end", async () => {
        const h = harness([pending, new Error("ipc"), { ok: false, error: "fetch failed" }, { ok: false, error: "x", errorCode: "unavailable", status: 503 },
            { ok: false, error: "x", errorCode: "discord_unreachable", status: 502 }, linked]);
        expect((await runBrowserLink(h.deps)).kind).toBe("linked");
    });

    it("a relay error page with no code (502, 503, a Worker's 500) is waited out too", async () => {
        const h = harness([pending, { ok: false, error: "relay link poll: HTTP 503", status: 503 }, { ok: false, error: "relay link poll: HTTP 502", status: 502 },
            { ok: false, error: "relay link poll: HTTP 500", status: 500 }, linked]);
        expect((await runBrowserLink(h.deps)).kind).toBe("linked");
        expect(h.poll).toHaveBeenCalledTimes(5);
    });

    it("a 4xx with no code ends it (the relay refused, it will not change)", async () => {
        const refusal = { ok: false as const, error: "relay link poll: HTTP 400", status: 400 };
        const h = harness([pending, refusal]);
        expect(await runBrowserLink(h.deps)).toEqual({ kind: "refused", answer: refusal });
    });

    it("an account switch during the first poll: the browser never opens", async () => {
        let alive = true;
        const h = harness([pending], { alive: () => alive });
        const run = runBrowserLink({ ...h.deps, poll: async (state, pair) => { alive = false; return h.deps.poll(state, pair); } });
        expect(await run).toEqual({ kind: "cancelled" });
        expect(h.open).not.toHaveBeenCalled();
    });

    it("an unreachable first poll still opens the browser (the page then shows a pairing code)", async () => {
        const h = harness([{ ok: false, error: "fetch failed" }, pairNeeded, linked]);
        expect((await runBrowserLink(h.deps)).kind).toBe("linked");
        expect(h.open).toHaveBeenCalledTimes(1);
        expect(h.polls[2]).toBe("123456");
    });

    for (const [errorCode, status] of [["wrong_account", 409], ["state_expired", 410], ["state_taken", 409], ["discord_refused", 401], ["rate_limited", 429], ["ticket_expired", 410], ["move_too_soon", 409], ["plan_held", 409]] as const) {
        it(`${errorCode} ends it at once, with the relay's answer`, async () => {
            const refusal = { ok: false as const, error: `relay link poll: HTTP ${status} ${errorCode}`, errorCode, status };
            const h = harness([pending, refusal]);
            expect(await runBrowserLink(h.deps)).toEqual({ kind: "refused", answer: refusal });
            expect(h.poll).toHaveBeenCalledTimes(2);
        });
    }

    it("a refusal on the first poll ends it before the browser opens", async () => {
        const refusal = { ok: false as const, error: "x", errorCode: "state_taken", status: 409 };
        const h = harness([refusal]);
        expect(await runBrowserLink(h.deps)).toEqual({ kind: "refused", answer: refusal });
        expect(h.open).not.toHaveBeenCalled();
    });

    it("a browser that cannot open is blocked, and nothing more is asked", async () => {
        const h = harness([pending], { open: vi.fn(() => false) });
        expect(await runBrowserLink(h.deps)).toEqual({ kind: "blocked" });
        expect(h.poll).toHaveBeenCalledTimes(1);
        const t = harness([pending], { open: vi.fn(() => { throw new Error("no"); }) });
        expect(await runBrowserLink(t.deps)).toEqual({ kind: "blocked" });
    });

    it("pair_needed asks for the code the browser shows, and sends it", async () => {
        const askPair = vi.fn(async () => "654321");
        const h = harness([pending, pairNeeded, linked], { askPair });
        expect((await runBrowserLink(h.deps)).kind).toBe("linked");
        expect(askPair).toHaveBeenCalledWith(null);
        expect(h.polls).toEqual([undefined, undefined, "654321"]);
    });

    it("a wrong code asks again with the tries left; the code typed is sent", async () => {
        const askPair = vi.fn().mockResolvedValueOnce("111111").mockResolvedValueOnce("222222");
        const h = harness([pairNeeded, { ok: false, error: "x", errorCode: "pair_wrong", status: 403, triesLeft: 2 }, linked], { askPair });
        expect((await runBrowserLink(h.deps)).kind).toBe("linked");
        expect(askPair.mock.calls).toEqual([[null], [2]]);
        expect(h.polls).toEqual([undefined, "111111", "222222"]);
    });

    it("closing the pairing box cancels: nothing more is sent", async () => {
        const h = harness([pending, pairNeeded], { askPair: vi.fn(async () => null) });
        expect(await runBrowserLink(h.deps)).toEqual({ kind: "cancelled" });
        expect(h.poll).toHaveBeenCalledTimes(2);
    });

    it("an account switch while a poll is in flight, and that poll answers linked: the link is handed back (the relay did link the sender), never dropped", async () => {
        let alive = true;
        const h = harness([pending, linked], { alive: () => alive });
        const run = runBrowserLink({ ...h.deps, poll: async (state, pair) => { const res = await h.deps.poll(state, pair); if (h.poll.mock.calls.length === 2) alive = false; return res; } });
        expect(await run).toEqual({ kind: "linked", answer: linked });
        expect(h.poll).toHaveBeenCalledTimes(2);
    });

    it("the same on the first poll: a linked answer is handed back, and the browser never opens", async () => {
        let alive = true;
        const h = harness([linked], { alive: () => alive });
        const run = runBrowserLink({ ...h.deps, poll: async (state, pair) => { alive = false; return h.deps.poll(state, pair); } });
        expect(await run).toEqual({ kind: "linked", answer: linked });
        expect(h.open).not.toHaveBeenCalled();
    });

    it("an account switch while a poll is in flight that answers anything else is cancelled", async () => {
        const refusal = { ok: false as const, error: "x", errorCode: "wrong_account", status: 409 };
        for (const answer of [pending, pairNeeded, refusal]) {
            let alive = true;
            const h = harness([pending, answer], { alive: () => alive });
            const run = runBrowserLink({ ...h.deps, poll: async (state, pair) => { const res = await h.deps.poll(state, pair); if (h.poll.mock.calls.length === 2) alive = false; return res; } });
            expect(await run).toEqual({ kind: "cancelled" });
            expect(h.poll).toHaveBeenCalledTimes(2);
        }
    });

    it("a sign-in that no longer belongs here (account switch, stop) is cancelled at the next step", async () => {
        let alive = true;
        const h = harness([pending], { alive: () => alive });
        const run = runBrowserLink({ ...h.deps, sleep: async ms => { alive = false; await h.deps.sleep!(ms); } });
        expect(await run).toEqual({ kind: "cancelled" });
        expect(h.poll).toHaveBeenCalledTimes(1);
    });

    it("never throws, whatever the dependencies do", async () => {
        const h = harness([pending], { askPair: vi.fn(async () => { throw new Error("modal"); }) });
        const run = runBrowserLink({ ...h.deps, poll: vi.fn(async () => pairNeeded) });
        await expect(run).resolves.toEqual({ kind: "cancelled" });
    });
});
