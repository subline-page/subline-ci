import { describe, expect, it, vi } from "vitest";

import {
    fetchRelayLink, fetchRelayLinkPoll, fetchRelayMoveFinish, fetchRelayMoveStart, fetchRelayStatus,
    RELAY_LINK_POLL_URL, RELAY_MOVE_FINISH_URL, RELAY_MOVE_START_URL
} from "../engines/relay";

/**
 * 0.2.8 ON THE WIRE (engines/relay.ts): every link names the signed-in
 * account (`expect`), the browser fallback's poll, Move my plan, and the
 * status fields 0.2.8 adds (mustLink, moved). Malformed answers are dropped,
 * never trusted.
 */

const INSTALL = "free_" + "d".repeat(32);
const ME = "111111111111111111";
const STATE = "s".repeat(43);
const TICKET = "t".repeat(43);
const answer = (status: number, body: any) => vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body });

describe("POST /v1/link names the account", () => {
    it("sends expect (the signed-in id) with the code", async () => {
        const f = answer(200, { ok: true, linked: true, automatic: false, ai: false });
        await fetchRelayLink("slp_saved", INSTALL, "dc", ME, f as any);
        expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ code: "dc", expect: ME });
    });

    it("409 wrong_account is thrown under its word", async () => {
        const err: any = await fetchRelayLink(INSTALL, INSTALL, "dc", ME, answer(409, { ok: false, error: "wrong_account" }) as any).catch(e => e);
        expect(err).toMatchObject({ errorCode: "wrong_account", status: 409 });
    });

    it("409 plan_held is thrown under its word", async () => {
        const err: any = await fetchRelayLink(INSTALL, INSTALL, "dc", ME, answer(409, { ok: false, error: "plan_held" }) as any).catch(e => e);
        expect(err).toMatchObject({ errorCode: "plan_held", status: 409 });
    });

    it("reads codeMoved (a key this account moved away itself) only as a real true", async () => {
        const yes = await fetchRelayLink(INSTALL, INSTALL, "dc", ME, answer(200, { ok: true, linked: true, automatic: false, ai: false, codeRefused: "code_on_other_account", codeMoved: true }) as any);
        expect(yes.codeMoved).toBe(true);
        for (const odd of [undefined, "true", 1, false]) {
            const out = await fetchRelayLink(INSTALL, INSTALL, "dc", ME, answer(200, { ok: true, linked: true, automatic: false, ai: false, codeMoved: odd }) as any);
            expect(out.codeMoved).toBeUndefined();
        }
    });
});

describe("status: a prior payer still to link (mustLink)", () => {
    it("reads pendingPurchase (a purchase started on this install, 0.2.7) only as a real true", async () => {
        const yes = await fetchRelayStatus(INSTALL, answer(200, { ok: true, linked: false, pendingPurchase: true, automatic: false, ai: false, tokenExpiresAt: 9 }) as any, INSTALL);
        expect(yes).toMatchObject({ linked: false, pendingPurchase: true, automatic: false });
        for (const odd of [undefined, "yes", 1, false, null]) {
            const out = await fetchRelayStatus(INSTALL, answer(200, { ok: true, linked: false, pendingPurchase: odd, automatic: false, ai: false }) as any, INSTALL);
            expect(out.pendingPurchase).toBeUndefined();
        }
    });

    it("reads mustLink only as a real true", async () => {
        const yes = await fetchRelayStatus(INSTALL, answer(200, { ok: true, linked: false, mustLink: true, automatic: true, ai: false, tokenExpiresAt: 9 }) as any, INSTALL);
        expect(yes).toMatchObject({ linked: false, mustLink: true, automatic: true });
        for (const odd of [undefined, "yes", 1, false, null]) {
            const out = await fetchRelayStatus(INSTALL, answer(200, { ok: true, linked: false, mustLink: odd, automatic: true, ai: false }) as any, INSTALL);
            expect(out.mustLink).toBeUndefined();
        }
    });

    it("a status refusal for a key this account moved away carries moved, and only a real true", async () => {
        const err: any = await fetchRelayStatus("KEY", answer(409, { ok: false, error: "code_on_other_account", moved: true }) as any, INSTALL).catch(e => e);
        expect(err).toMatchObject({ errorCode: "code_on_other_account", moved: true });
        const stranger: any = await fetchRelayStatus("KEY", answer(409, { ok: false, error: "code_on_other_account", moved: "yes" }) as any, INSTALL).catch(e => e);
        expect(stranger.moved).toBeUndefined();
    });
});

describe("POST /v1/link/poll (the browser fallback)", () => {
    it("posts state and expect with the usual API 3 headers; pair and ticket only when given", async () => {
        const f = answer(202, { ok: false, error: "pending" });
        expect(await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, f as any)).toEqual({ kind: "pending" });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe(RELAY_LINK_POLL_URL);
        expect(url).toBe("https://relay.subline.page/v1/link/poll");
        expect(init.method).toBe("POST");
        expect(init.headers).toMatchObject({ authorization: `Bearer ${INSTALL}`, "x-subline-install": INSTALL, "x-subline-api": "3", "content-type": "application/json" });
        expect(JSON.parse(init.body)).toEqual({ state: STATE, expect: ME });
        await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME, pair: "123456", ticket: TICKET }, f as any);
        expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({ state: STATE, expect: ME, pair: "123456", ticket: TICKET });
    });

    it("202 pending and 202 pair_needed are waits, not failures", async () => {
        expect(await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, answer(202, { ok: false, error: "pending" }) as any)).toEqual({ kind: "pending" });
        expect(await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, answer(202, { ok: false, error: "pair_needed" }) as any)).toEqual({ kind: "pair_needed" });
    });

    it("a 202 with any other word is a failure, never a link", async () => {
        await expect(fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, answer(202, { ok: false, error: "linked" }) as any)).rejects.toThrow(/HTTP 202/);
        await expect(fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, answer(202, null) as any)).rejects.toThrow(/HTTP 202/);
    });

    it("200 is the link answer, read like a status", async () => {
        const out = await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, answer(200, { ok: true, linked: true, automatic: true, ai: false, tokenExpiresAt: 7, moved: true }) as any);
        expect(out).toMatchObject({ kind: "linked", status: { linked: true, automatic: true, tokenExpiresAt: 7, moved: true } });
    });

    it("a refusal carries its word, its status, and triesLeft for a wrong pairing code", async () => {
        const wrong: any = await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME, pair: "000000" }, answer(403, { ok: false, error: "pair_wrong", triesLeft: 2 }) as any).catch(e => e);
        expect(wrong).toMatchObject({ errorCode: "pair_wrong", status: 403, triesLeft: 2 });
        for (const [status, error] of [[409, "wrong_account"], [410, "state_expired"], [409, "state_taken"], [429, "rate_limited"], [401, "discord_refused"]] as const) {
            const err: any = await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, answer(status, { ok: false, error }) as any).catch(e => e);
            expect(err).toMatchObject({ errorCode: error, status });
        }
        // A malformed triesLeft is dropped.
        for (const odd of [-1, 1.5, "2", 1000]) {
            const err: any = await fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME, pair: "000000" }, answer(403, { ok: false, error: "pair_wrong", triesLeft: odd }) as any).catch(e => e);
            expect(err.triesLeft).toBeUndefined();
        }
    });

    it("gives up on a stalled poll", async () => {
        const f = vi.fn().mockImplementation((_u: string, init?: any) => new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
        await expect(fetchRelayLinkPoll(INSTALL, INSTALL, { state: STATE, expect: ME }, f as any, 50)).rejects.toThrow("aborted");
    });
});

describe("Move my plan on the wire", () => {
    it("start: POSTs with the usual headers and reads a well-formed ticket", async () => {
        const f = answer(200, { ok: true, ticket: TICKET, expiresAt: 1234 });
        expect(await fetchRelayMoveStart("slp_c", INSTALL, f as any)).toEqual({ ticket: TICKET, expiresAt: 1234 });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe(RELAY_MOVE_START_URL);
        expect(url).toBe("https://relay.subline.page/v1/move/start");
        expect(init.method).toBe("POST");
        expect(init.headers).toMatchObject({ authorization: "Bearer slp_c", "x-subline-install": INSTALL, "x-subline-api": "3" });
    });

    it("start: a ticket of the wrong shape is a failure", async () => {
        for (const ticket of ["short", "t".repeat(44), 5, undefined, "t".repeat(42) + "!"]) {
            await expect(fetchRelayMoveStart("slp_c", INSTALL, answer(200, { ok: true, ticket, expiresAt: 1 }) as any)).rejects.toThrow(/move start/);
        }
    });

    it("start: move_too_soon carries the date, and only a real YYYY-MM-DD", async () => {
        const err: any = await fetchRelayMoveStart("slp_c", INSTALL, answer(409, { ok: false, error: "move_too_soon", until: "2026-11-13", untilMs: 5 }) as any).catch(e => e);
        expect(err).toMatchObject({ errorCode: "move_too_soon", status: 409, until: "2026-11-13" });
        const odd: any = await fetchRelayMoveStart("slp_c", INSTALL, answer(409, { ok: false, error: "move_too_soon", until: "<b>soon</b>" }) as any).catch(e => e);
        expect(odd.until).toBeUndefined();
    });

    it("finish: POSTs ticket, code and expect, and reads the answer like a status", async () => {
        const f = answer(200, { ok: true, linked: true, moved: true, automatic: true, ai: true, tokenExpiresAt: 9 });
        const out = await fetchRelayMoveFinish(INSTALL, INSTALL, TICKET, "dc", ME, f as any);
        expect(out).toMatchObject({ linked: true, moved: true, automatic: true, ai: true });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe(RELAY_MOVE_FINISH_URL);
        expect(url).toBe("https://relay.subline.page/v1/move/finish");
        expect(JSON.parse(init.body)).toEqual({ ticket: TICKET, code: "dc", expect: ME });
    });

    it("finish: every refusal is its word and status", async () => {
        for (const [status, error] of [[410, "ticket_expired"], [409, "same_account"], [409, "wrong_account"], [409, "no_plan"], [409, "account_too_new"], [409, "plan_held"], [409, "move_busy"]] as const) {
            const err: any = await fetchRelayMoveFinish(INSTALL, INSTALL, TICKET, "dc", ME, answer(status, { ok: false, error }) as any).catch(e => e);
            expect(err).toMatchObject({ errorCode: error, status });
        }
        await expect(fetchRelayMoveFinish(INSTALL, INSTALL, TICKET, "dc", ME, answer(200, { ok: true }) as any)).rejects.toThrow(/move finish: HTTP 200/);
    });
});
