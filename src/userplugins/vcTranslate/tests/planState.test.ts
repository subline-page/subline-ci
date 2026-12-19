import { describe, expect, it } from "vitest";

import type { Entitlement, Level } from "../entitlement";
import { accessFrom, type PlanAccess } from "../planAccess";
import {
    daysLeftUntil, emptyNotes, endedDue, lastDayDue, lastDayText, notesFrom, planView, updateTextFor, withNote
} from "../planState";
import { PLAN_COPY } from "../upgradeCopy";

/**
 * WHAT THE ✦ BUTTON SAYS, worked out alone (planState.ts): every state of the
 * 0.2.9 spec's decision 11 and its edge-case table, with a fake clock and the
 * relay's `access` as it arrives. The renderer's own wiring is in planUx.test.ts.
 */

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 9, 25, 12, 0, 0);

const access = (fields: Partial<PlanAccess> & Pick<PlanAccess, "state">): PlanAccess => ({
    boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false, ...fields
});
const ent = (fields: Partial<Entitlement> = {}): Entitlement => ({
    automatic: false, ai: false, tokenExpiresAt: NOW + 7 * DAY, checkedAt: NOW, ...fields
});
const view = (e: Entitlement | null, level: Level, extra: { now?: number; linkNeeded?: boolean; paymentPending?: boolean; } = {}) =>
    planView({ entitlement: e, level, now: extra.now ?? NOW, linkNeeded: extra.linkNeeded ?? false, paymentPending: extra.paymentPending ?? false });

describe("the hover text, state by state (decision 11)", () => {
    it("on, a running period: the days left, in colour", () => {
        const v = view(ent({ ai: true, access: access({ state: "on", kind: "new", periodDays: 3, startedAt: NOW - DAY, endsAt: NOW + 2 * DAY }) }), "ai");
        expect(v).toMatchObject({ on: true, state: "period", daysLeft: 2, hover: "AI translation on · 2 days left", periodId: `new:${NOW - DAY}` });
    });

    it("the last day says 1 day, never 0 days, up to the last minute", () => {
        const a = access({ state: "on", kind: "new", periodDays: 3, startedAt: NOW - 3 * DAY + 60_000, endsAt: NOW + 60_000 });
        expect(view(ent({ ai: true, access: a }), "ai").hover).toBe("AI translation on · 1 day left");
        expect(daysLeftUntil(NOW + 1, NOW)).toBe(1);
        expect(daysLeftUntil(NOW + DAY, NOW)).toBe(1);
        expect(daysLeftUntil(NOW + DAY + 1, NOW)).toBe(2);
    });

    it("subscribed and buyer: on, with no days left", () => {
        for (const state of ["subscribed", "buyer"] as const) {
            const v = view(ent({ ai: true, aiUntil: NOW + 20 * DAY, access: access({ state }) }), "ai");
            expect(v, state).toMatchObject({ on: true, state: "subscribed", hover: "AI translation on" });
            expect(v.hover).not.toMatch(/\d/);
        }
    });

    it("not started: on, in colour, 3 days from the first translation (30 for a promo)", () => {
        expect(view(ent({ ai: true, access: access({ state: "not_started", kind: "new", periodDays: 3 }) }), "ai"))
            .toMatchObject({ on: true, state: "not_started", hover: "AI translation on · 3 days from your first translation" });
        expect(view(ent({ ai: true, access: access({ state: "not_started", kind: "promo", periodDays: 30 }) }), "ai").hover)
            .toBe("AI translation on · 30 days from your first translation");
    });

    it("off: grey, with the one thing to do", () => {
        expect(view(ent({ access: access({ state: "off", boosts: { used: 0, cap: 5, left: 5 } }) }), "automatic"))
            .toMatchObject({ on: false, state: "off", hover: "Translation is off · Subscribe to turn it on" });
    });

    it("ended: grey, the same words, and the period it was", () => {
        const v = view(ent({ access: access({ state: "ended", kind: "new", periodDays: 3, startedAt: NOW - 4 * DAY, endsAt: NOW - DAY }) }), "automatic");
        expect(v).toMatchObject({ on: false, state: "ended", hover: PLAN_COPY.off, periodDays: 3, periodId: `new:${NOW - 4 * DAY}` });
    });

    it("payment processing: \"Payment on its way\", from the relay or from a checkout opened here", () => {
        expect(view(ent({ access: access({ state: "pending", kind: "new", periodDays: 3 }) }), "automatic").hover).toBe("Payment on its way");
        expect(view(ent({ access: access({ state: "off", paymentPending: true }) }), "automatic").state).toBe("pending");
        expect(view(ent({ access: access({ state: "ended", kind: "new" }) }), "automatic", { paymentPending: true }).hover).toBe("Payment on its way");
        // During a period (✦ still on) a payment on its way is said too, and the ✦ stays in colour.
        expect(view(ent({ ai: true, access: access({ state: "on", kind: "new", startedAt: NOW, endsAt: NOW + DAY, paymentPending: true }) }), "ai"))
            .toMatchObject({ on: true, state: "pending" });
        // Once subscribed, a stale pending flag says nothing.
        expect(view(ent({ ai: true, access: access({ state: "subscribed", paymentPending: true }) }), "ai").state).toBe("subscribed");
    });

    it("not linked: grey, and the Link is the one thing to do", () => {
        expect(view(ent({ linked: false, access: access({ state: "off", linkNeeded: true }) }), "none", { linkNeeded: true }))
            .toMatchObject({ on: false, state: "link", hover: "Link your Discord account to use Subline" });
    });

    it("an older relay (no access): AI on is on, anything else is off", () => {
        expect(view(ent({ ai: true }), "ai")).toMatchObject({ on: true, state: "subscribed", hover: PLAN_COPY.on });
        expect(view(ent({ automatic: true }), "automatic")).toMatchObject({ on: false, state: "off" });
        expect(view(null, "none")).toMatchObject({ on: false, state: "off" });
    });

    it("no hover text ever carries a count (the hidden ceiling is never a number)", () => {
        const a = access({ state: "on", kind: "new", startedAt: NOW, endsAt: NOW + 2 * DAY, paused: true, boosts: { used: 0, cap: 0, left: 0 } });
        expect(view(ent({ ai: true, access: a }), "ai").hover).toBe("AI translation on · 2 days left");
    });
});

describe("the clock, not the relay, ends a running period (edge cases)", () => {
    const a = access({ state: "on", kind: "new", periodDays: 3, startedAt: NOW - 3 * DAY + 1_000, endsAt: NOW + 1_000 });

    it("period ends while Discord is open: grey at once, ended, with no answer needed", () => {
        // The level is the entitlement's (aiUntil = endsAt): the renderer passes what entitlementLevel says then.
        expect(view(ent({ ai: true, aiUntil: NOW + 1_000, access: a }), "ai", { now: NOW }).on).toBe(true);
        const after = view(ent({ ai: true, aiUntil: NOW + 1_000, access: a }), "automatic", { now: NOW + 1_001 });
        expect(after).toMatchObject({ on: false, state: "ended", periodId: a.kind + ":" + a.startedAt });
    });

    it("relay unreachable: the last state stays, and a stale answer never says ended before the end", () => {
        // The token is good for a week; with the relay down, still on in the middle of the period.
        const mid = access({ state: "on", kind: "new", startedAt: NOW - DAY, endsAt: NOW + 2 * DAY });
        expect(view(ent({ ai: true, access: mid, checkedAt: NOW - 3 * 60 * 60_000 }), "ai").state).toBe("period");
        // The token itself ran out (offline a week): grey, but never "ended" for a period that has not.
        expect(view(ent({ ai: true, access: mid }), "none").state).toBe("off");
    });
});

describe("the two messages per period, each once (decision 12)", () => {
    const lastDay = access({ state: "on", kind: "new", periodDays: 3, startedAt: NOW - 2.5 * DAY, endsAt: NOW + 0.5 * DAY });
    const ended = access({ state: "ended", kind: "new", periodDays: 3, startedAt: NOW - 4 * DAY, endsAt: NOW - DAY });

    it("the last-day notice is due on the last day only, once per period", () => {
        const v = view(ent({ ai: true, access: lastDay }), "ai");
        expect(lastDayDue(v, emptyNotes())).toBe(true);
        expect(lastDayDue(v, withNote(emptyNotes(), "lastDay", v.periodId!))).toBe(false);
        // Two days left: not yet.
        expect(lastDayDue(view(ent({ ai: true, access: { ...lastDay, endsAt: NOW + 1.5 * DAY } }), "ai"), emptyNotes())).toBe(false);
        // Not for a subscription.
        expect(lastDayDue(view(ent({ ai: true, aiUntil: NOW + 3_600_000, access: access({ state: "subscribed" }) }), "ai"), emptyNotes())).toBe(false);
    });

    it("AUDIT 2026-12-18: a period that ends in 2 hours today is announced as ending today, never tomorrow", () => {
        // Local 10:00, so the end (local 12:00) is the same calendar day in every time zone.
        const now = new Date(2026, 11, 18, 10, 0).getTime();
        const endsAt = now + 2 * 3_600_000;
        const v = planView({
            entitlement: ent({ ai: true, access: access({ state: "on", kind: "new", periodDays: 7, startedAt: endsAt - 7 * DAY, endsAt }) }),
            level: "ai", now, linkNeeded: false, paymentPending: false
        });
        expect(v.state).toBe("period");
        expect(lastDayDue(v, emptyNotes())).toBe(true);
        expect(v.endsAt).toBe(endsAt);
        const shown = lastDayText(v.endsAt!, now);
        expect(shown).toMatch(/^Your AI translation ends today\. /);
        expect(shown).not.toMatch(/tomorrow|\{when\}/);
        // Local 22:00 with 20 hours left: the end is on the next calendar day, said as such.
        const late = new Date(2026, 11, 18, 22, 0).getTime();
        expect(lastDayText(late + 20 * 3_600_000, late)).toMatch(/^Your AI translation ends tomorrow\. /);
        // Already past (a stale tick): never "tomorrow".
        expect(lastDayText(late - 1, late)).toMatch(/ends today/);
    });

    it("the ended panel is due once per period; never for a young account, never while paying", () => {
        const v = view(ent({ access: ended }), "automatic");
        expect(endedDue(v, emptyNotes())).toBe(true);
        expect(endedDue(v, withNote(emptyNotes(), "ended", v.periodId!))).toBe(false);
        // A Discord account younger than 30 days: off, no period, nothing to say.
        expect(endedDue(view(ent({ access: access({ state: "off", boosts: { used: 0, cap: 5, left: 5 } }) }), "automatic"), emptyNotes())).toBe(false);
        expect(endedDue(view(ent({ access: ended }), "automatic", { paymentPending: true }), emptyNotes())).toBe(false);
        // A promo's 30 days are their own period: shown once for them too.
        const promo = view(ent({ access: { ...ended, kind: "promo", periodDays: 30, startedAt: NOW - 31 * DAY } }), "automatic");
        expect(promo.periodId).not.toBe(v.periodId);
        expect(endedDue(promo, withNote(emptyNotes(), "ended", v.periodId!))).toBe(true);
    });

    it("the same period on two computers has the same id, so each computer's own memory shows it once", () => {
        const here = view(ent({ access: ended }), "automatic");
        const there = view(ent({ access: { ...ended } }), "automatic", { now: NOW + DAY });
        expect(here.periodId).toBe(there.periodId);
    });

    it("the id never comes from the end time, which moves with each answer's clock skew", () => {
        const { startedAt: _, ...noStart } = ended;
        const a = view(ent({ access: { ...noStart, endsAt: NOW - DAY + 120 } }), "automatic");
        const b = view(ent({ access: { ...noStart, endsAt: NOW - DAY + 347 } }), "automatic");
        expect(a.periodId).toBe("new");
        expect(b.periodId).toBe(a.periodId);
    });

    it("stored notes are checked: anything malformed is empty, and the lists stay short", () => {
        expect(notesFrom(null)).toEqual(emptyNotes());
        expect(notesFrom({ lastDay: "x", ended: [1, "new:5", { a: 1 }] })).toEqual({ lastDay: [], ended: ["new:5"] });
        let n = emptyNotes();
        for (let i = 0; i < 50; i++) n = withNote(n, "ended", `new:${i}`);
        expect(n.ended).toHaveLength(20);
        expect(n.ended.at(-1)).toBe("new:49");
        expect(withNote(n, "ended", "new:49")).toBe(n);
    });
});

describe("the update panel's text by plan (decision 13)", () => {
    it("buyer, a kept code, a 0.2.9 code and no plan get the owner's words; a subscriber gets none", () => {
        const update = (text: string) => ({ title: "Subline", text, whatsNew: true });
        expect(updateTextFor(access({ state: "buyer" }))).toEqual(update("Your plan now includes AI ✦ on everything, at no extra cost."));
        expect(updateTextFor(access({ state: "buyer", via: "promo" }))).toEqual(update("Every translation is AI ✦ now."));
        expect(updateTextFor(access({ state: "subscribed" }))).toBeNull();
        expect(updateTextFor(access({ state: "not_started", kind: "promo" }))).toEqual(update(PLAN_COPY.update.promo));
        // A new install, no plan, or an early user's Automatic: a welcome with the days, and no What's new.
        expect(updateTextFor(access({ state: "not_started", kind: "new", periodDays: 7 }))).toEqual({
            title: "Welcome to Subline", text: "Your 7 days of AI translation start with the next message it translates.", whatsNew: false
        });
    });

    it("reads the days the relay states (7), and any number it sends later", () => {
        expect(accessFrom({ state: "not_started", kind: "new", periodDays: 7, boosts: { used: 0, cap: 0, left: 0 } })?.periodDays).toBe(7);
        expect(accessFrom({ state: "not_started", kind: "new", periodDays: 14, boosts: { used: 0, cap: 0, left: 0 } })?.periodDays).toBe(14);
        expect(accessFrom({ state: "not_started", kind: "new", boosts: { used: 0, cap: 0, left: 0 } })?.periodDays).toBe(7);
        expect(accessFrom({ state: "buyer", via: "promo", boosts: { used: 0, cap: 0, left: 0 } })?.via).toBe("promo");
    });

    it("waits when no text is true: not linked, too young, paying, or no answer yet", () => {
        expect(updateTextFor(undefined)).toBeNull();
        expect(updateTextFor(access({ state: "off", linkNeeded: true }))).toBeNull();
        expect(updateTextFor(access({ state: "off", boosts: { used: 0, cap: 5, left: 5 } }))).toBeNull();
        expect(updateTextFor(access({ state: "pending" }))).toBeNull();
    });

    it("a period already running (started on another computer): no text, both texts say it starts later", () => {
        expect(updateTextFor(access({ state: "on", kind: "new", periodDays: 3, startedAt: 1, endsAt: 2 }))).toBeNull();
        expect(updateTextFor(access({ state: "on", kind: "promo", periodDays: 30, startedAt: 1, endsAt: 2 }))).toBeNull();
    });
});

describe("the relay's access, as it arrives (planAccess.ts)", () => {
    it("takes a well-formed answer field by field", () => {
        expect(accessFrom({
            state: "on", kind: "new", periodDays: 3, startedAt: 10, endsAt: 20, daysLeft: 2,
            boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false, resetsAt: 30
        })).toEqual({
            state: "on", kind: "new", periodDays: 3, startedAt: 10, endsAt: 20, daysLeft: 2,
            boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false, resetsAt: 30
        });
    });

    it("drops anything malformed rather than trusting it", () => {
        expect(accessFrom(null)).toBeNull();
        expect(accessFrom({ state: "ended_forever" })).toBeNull();
        expect(accessFrom({ state: 3 })).toBeNull();
        const a = accessFrom({
            state: "ended", kind: "weird", periodDays: 9, startedAt: -5, endsAt: "x", daysLeft: 1e9,
            boosts: { used: 9, cap: 5, left: 99 }, paused: "yes", linkNeeded: 1
        })!;
        expect(a).toEqual({ state: "ended", boosts: { used: 5, cap: 5, left: 0 }, paused: false, paymentPending: false });
        // No boosts stated: none.
        expect(accessFrom({ state: "off" })!.boosts).toEqual({ used: 0, cap: 0, left: 0 });
        // A kind without its days gets the spec's days.
        expect(accessFrom({ state: "not_started", kind: "promo" })!.periodDays).toBe(30);
    });
});
