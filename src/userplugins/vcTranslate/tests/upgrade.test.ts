import { describe, expect, it } from "vitest";
import { ENGINE_RANK, isRealTranslation, mayReplace, rankOf } from "../upgrade";

const relay = { lang: "de", text: "no", via: "relay" as const };
const gemini = { lang: "de", text: "nope", via: "gemini" as const };

describe("mayReplace", () => {
    it("writes anything when nothing is stored", () => {
        expect(mayReplace(undefined, relay)).toBe(true);
    });

    it("0.2.9: every engine left has one rank, and Google and the judge have none", () => {
        // A stored Google or judge line is dropped on load (store.ts); no
        // rank may be found for them, so nothing can rank one above ✦.
        expect(Object.keys(ENGINE_RANK).sort()).toEqual(["claude", "gemini", "groq", "relay"]);
        expect(new Set(Object.values(ENGINE_RANK))).toEqual(new Set([1]));
    });

    it("never writes a failure marker over a real translation", () => {
        // A ✦ retry that fails must leave the readable line alone. Marking it
        // failed would replace something useful with an error the reader can
        // do nothing about.
        expect(mayReplace(relay, { failed: true })).toBe(false);
        expect(mayReplace(relay, { deferred: true })).toBe(false);
        expect(mayReplace(gemini, { failed: true })).toBe(false);
    });

    it("never lets a skip erase a line of the same rank", () => {
        // A forced (⚡) skip, or an older relay's skip, after a ✦ line.
        expect(mayReplace(relay, { skipped: true, via: "relay" })).toBe(false);
        expect(mayReplace(gemini, { skipped: true, via: "relay" })).toBe(false);
        expect(mayReplace(relay, { skipped: true })).toBe(false);
    });

    it("lets a real translation replace any marker", () => {
        expect(mayReplace({ failed: true }, relay)).toBe(true);
        expect(mayReplace({ deferred: true }, relay)).toBe(true);
        expect(mayReplace({ skipped: true, via: "relay" }, relay)).toBe(true);
    });

    it("lets a marker replace a marker (⏳ after ⚠, ⚠ after ⏳)", () => {
        expect(mayReplace({ deferred: true }, { failed: true })).toBe(true);
        expect(mayReplace({ failed: true }, { deferred: true })).toBe(true);
    });

    it("lets the same engine refresh its own line", () => {
        // An edited message is re-requested, and a ⚡ press asks again: the
        // new answer must land.
        expect(mayReplace(relay, { lang: "de", text: "yep", via: "relay" })).toBe(true);
        expect(mayReplace(gemini, { lang: "de", text: "yep", via: "relay" })).toBe(true);
    });
});

describe("a line from an engine this build does not know (an older build's Google line)", () => {
    const google = { lang: "de", text: "rough", via: "google" } as any;

    it("is replaced by anything: a ✦ line, a skip, a ⏳ or ⚠ marker", () => {
        expect(mayReplace(google, relay)).toBe(true);
        expect(mayReplace(google, { skipped: true, via: "relay" })).toBe(true);
        expect(mayReplace(google, { deferred: true })).toBe(true);
        expect(mayReplace(google, { failed: true })).toBe(true);
    });

    it("never replaces a known line", () => {
        expect(mayReplace(relay, google)).toBe(false);
    });

    it("ranks below every engine this build runs", () => {
        expect(rankOf("google")).toBe(-1);
        expect(rankOf("judge")).toBe(-1);
        expect(rankOf(undefined)).toBe(-1);
        expect(rankOf("relay")).toBe(1);
    });
});

describe("isRealTranslation", () => {
    it("distinguishes a translation from every marker", () => {
        expect(isRealTranslation(relay)).toBe(true);
        expect(isRealTranslation({ failed: true })).toBe(false);
        expect(isRealTranslation({ skipped: true })).toBe(false);
        expect(isRealTranslation({ deferred: true })).toBe(false);
        expect(isRealTranslation(undefined)).toBe(false);
    });
});
