import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the network calls are replaced; everything else is the real module.
vi.mock("../engines/relay", async importOriginal => ({
    ...(await importOriginal() as typeof import("../engines/relay")),
    fetchRelayStatus: vi.fn(),
    fetchRelayLink: vi.fn(),
    fetchRelayLinkPoll: vi.fn(),
    fetchRelayMoveStart: vi.fn(),
    fetchRelayMoveFinish: vi.fn()
}));

import { fetchRelayLink, fetchRelayLinkPoll, fetchRelayMoveFinish, fetchRelayMoveStart, fetchRelayStatus } from "../engines/relay";
import { HttpError } from "../httpError";
import { relayLink, relayLinkPoll, relayMoveFinish, relayMoveStart, relayStatus } from "../native";

/**
 * 0.2.8 THROUGH THE MAIN PROCESS (native.ts). Every function never throws,
 * checks its arguments before any request, and scrubs the credential, the
 * install id, the Discord code, the signed-in account's id, the state and
 * the ticket out of any error.
 */

const EV = {} as never;
const INSTALL = "free_" + "e".repeat(32);
const ME = "111111111111111111";
const STATE = "S".repeat(43);
const TICKET = "T".repeat(43);
const link = vi.mocked(fetchRelayLink);
const poll = vi.mocked(fetchRelayLinkPoll);
const start = vi.mocked(fetchRelayMoveStart);
const finish = vi.mocked(fetchRelayMoveFinish);
const status = vi.mocked(fetchRelayStatus);

const refusal = (message: string, httpStatus: number, extra: Record<string, unknown>) => Object.assign(new HttpError(message, httpStatus), extra);

beforeEach(() => {
    for (const f of [link, poll, start, finish, status]) f.mockReset();
});

describe("relayLink names the account", () => {
    it("passes expect to the relay", async () => {
        link.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: true });
        expect(await relayLink(EV, INSTALL, INSTALL, "dc", ME)).toMatchObject({ ok: true, linked: true });
        expect(link).toHaveBeenLastCalledWith(INSTALL, INSTALL, "dc", ME, fetch);
    });

    it("refuses a missing or malformed expect without a request (the relay would answer 400)", async () => {
        for (const odd of [undefined, "", "abc", "0123456789012345678", "1".repeat(21), 5]) {
            expect(await relayLink(EV, INSTALL, INSTALL, "dc", odd as any)).toMatchObject({ ok: false });
        }
        expect(link).not.toHaveBeenCalled();
    });

    it("wrong_account is its word and status, and the account's id never shows in the error", async () => {
        link.mockRejectedValue(refusal(`relay link: HTTP 409 wrong_account ${ME} dc ${INSTALL}`, 409, { errorCode: "wrong_account" }));
        const res = await relayLink(EV, INSTALL, INSTALL, "dc", ME) as any;
        expect(res).toMatchObject({ ok: false, errorCode: "wrong_account", status: 409 });
        expect(res.error).not.toContain(ME);
        expect(res.error).not.toContain(INSTALL);
    });

    it("passes mustLink, codeMoved and moved through, only when the relay said them", async () => {
        link.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: true, codeRefused: "code_on_other_account", codeMoved: true });
        expect(await relayLink(EV, INSTALL, INSTALL, "dc", ME)).toMatchObject({ codeRefused: "code_on_other_account", codeMoved: true });
        status.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: false, mustLink: true });
        expect(await relayStatus(EV, INSTALL, INSTALL)).toEqual({ ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: false, mustLink: true });
        status.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: true });
        const plain = await relayStatus(EV, INSTALL, INSTALL) as any;
        expect(plain.mustLink).toBeUndefined();
        expect(plain.moved).toBeUndefined();
        expect(plain.codeMoved).toBeUndefined();
    });

    it("passes pendingPurchase through, only when the relay said it", async () => {
        status.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: false, pendingPurchase: true });
        expect(await relayStatus(EV, INSTALL, INSTALL)).toEqual({ ok: true, plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: false, pendingPurchase: true });
        status.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: false, ai: false, linked: false });
        expect((await relayStatus(EV, INSTALL, INSTALL) as any).pendingPurchase).toBeUndefined();
    });

    it("a status refusal for a key this account moved away carries moved", async () => {
        status.mockRejectedValue(refusal("relay: HTTP 409 code_on_other_account", 409, { errorCode: "code_on_other_account", moved: true }));
        expect(await relayStatus(EV, "KEY", INSTALL)).toMatchObject({ ok: false, errorCode: "code_on_other_account", moved: true });
    });
});

describe("relayLinkPoll (the browser fallback)", () => {
    it("waits come back as waits", async () => {
        poll.mockResolvedValue({ kind: "pending" });
        expect(await relayLinkPoll(EV, INSTALL, INSTALL, STATE, ME)).toEqual({ ok: true, waiting: "pending" });
        poll.mockResolvedValue({ kind: "pair_needed" });
        expect(await relayLinkPoll(EV, INSTALL, INSTALL, STATE, ME)).toEqual({ ok: true, waiting: "pair_needed" });
        expect(poll).toHaveBeenLastCalledWith(INSTALL, INSTALL, { state: STATE, expect: ME }, fetch);
    });

    it("sends the pairing code and the ticket only when given", async () => {
        poll.mockResolvedValue({ kind: "pending" });
        await relayLinkPoll(EV, INSTALL, INSTALL, STATE, ME, "123 456", TICKET);
        expect(poll).toHaveBeenLastCalledWith(INSTALL, INSTALL, { state: STATE, expect: ME, pair: "123456", ticket: TICKET }, fetch);
    });

    it("a link answer is a status answer", async () => {
        poll.mockResolvedValue({ kind: "linked", status: { plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: true, moved: true } });
        expect(await relayLinkPoll(EV, INSTALL, INSTALL, STATE, ME)).toEqual({ ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: false, linked: true, moved: true });
    });

    it("refuses malformed arguments without a request", async () => {
        const bad: unknown[][] = [
            [INSTALL, INSTALL, "short", ME],
            [INSTALL, INSTALL, STATE, "nope"],
            [INSTALL, INSTALL, STATE, ME, "12345"],
            [INSTALL, INSTALL, STATE, ME, undefined, "bad ticket"],
            [5, INSTALL, STATE, ME]
        ];
        for (const args of bad) expect(await (relayLinkPoll as any)(EV, ...args)).toMatchObject({ ok: false });
        expect(poll).not.toHaveBeenCalled();
    });

    it("a refusal is its word, status and triesLeft, scrubbed", async () => {
        poll.mockRejectedValue(refusal(`relay link poll: HTTP 403 pair_wrong ${STATE} ${ME}`, 403, { errorCode: "pair_wrong", triesLeft: 2 }));
        const res = await relayLinkPoll(EV, INSTALL, INSTALL, STATE, ME, "000000") as any;
        expect(res).toMatchObject({ ok: false, errorCode: "pair_wrong", status: 403, triesLeft: 2 });
        expect(res.error).not.toContain(STATE);
        expect(res.error).not.toContain(ME);
        poll.mockRejectedValue(new Error("fetch failed"));
        expect(await relayLinkPoll(EV, INSTALL, INSTALL, STATE, ME)).toEqual({ ok: false, error: "fetch failed" });
    });
});

describe("Move my plan through the main process", () => {
    it("start answers the ticket", async () => {
        start.mockResolvedValue({ ticket: TICKET, expiresAt: 5 });
        expect(await relayMoveStart(EV, "slp_c", INSTALL)).toEqual({ ok: true, ticket: TICKET, expiresAt: 5 });
        expect(start).toHaveBeenLastCalledWith("slp_c", INSTALL, fetch);
    });

    it("start: move_too_soon carries its date, scrubbed of the credential", async () => {
        start.mockRejectedValue(refusal("relay move start: HTTP 409 move_too_soon slp_c", 409, { errorCode: "move_too_soon", until: "2026-11-13" }));
        const res = await relayMoveStart(EV, "slp_c", INSTALL) as any;
        expect(res).toMatchObject({ ok: false, errorCode: "move_too_soon", status: 409, until: "2026-11-13" });
        expect(res.error).not.toContain("slp_c");
    });

    it("finish sends ticket, code and expect, and answers like a status", async () => {
        finish.mockResolvedValue({ plan: "", used: 0, cap: 0, automatic: true, ai: true, linked: true, moved: true });
        expect(await relayMoveFinish(EV, INSTALL, INSTALL, TICKET, "dc", ME)).toMatchObject({ ok: true, linked: true, moved: true, ai: true });
        expect(finish).toHaveBeenLastCalledWith(INSTALL, INSTALL, TICKET, "dc", ME, fetch);
    });

    it("finish refuses malformed arguments without a request, and never throws", async () => {
        for (const args of [[INSTALL, INSTALL, "bad", "dc", ME], [INSTALL, INSTALL, TICKET, "", ME], [INSTALL, INSTALL, TICKET, "dc", "x"]]) {
            expect(await (relayMoveFinish as any)(EV, ...args)).toMatchObject({ ok: false });
        }
        expect(finish).not.toHaveBeenCalled();
        finish.mockRejectedValue(refusal(`relay move finish: HTTP 410 ticket_expired ${TICKET} ${ME}`, 410, { errorCode: "ticket_expired" }));
        const res = await relayMoveFinish(EV, INSTALL, INSTALL, TICKET, "dc", ME) as any;
        expect(res).toMatchObject({ ok: false, errorCode: "ticket_expired", status: 410 });
        expect(res.error).not.toContain(TICKET);
        expect(res.error).not.toContain(ME);
    });
});
