import { describe, expect, it, vi } from "vitest";

import { createClickGuard, LINK_HINT_MAX, LINK_HINT_SCAN, pickLinkHintIds } from "../linkHint";

const ME = "me";
const m = (id: string, content: string, author = "other") => ({ id, content, author: { id: author } });
const foreign = (t: string) => t.startsWith("hola");

describe("pickLinkHintIds", () => {
    it("picks only the newest foreign message, by default one", () => {
        expect(LINK_HINT_MAX).toBe(1);
        const list = [m("1", "hola a"), m("2", "hello"), m("3", "hola b"), m("4", "hello again")];
        expect(pickLinkHintIds(list, ME, foreign)).toEqual(["3"]);
    });

    it("never the reader's own message, and nobody's when the reader is unknown", () => {
        const list = [m("1", "hola a"), m("2", "hola mine", ME)];
        expect(pickLinkHintIds(list, ME, foreign)).toEqual(["1"]);
        expect(pickLinkHintIds(list, undefined, foreign)).toEqual([]);
        expect(pickLinkHintIds(list, "", foreign)).toEqual([]);
    });

    it("nothing when every message is in the reader's language", () => {
        expect(pickLinkHintIds([m("1", "hello"), m("2", "hi")], ME, foreign)).toEqual([]);
    });

    it("at most N, newest first", () => {
        const list = [m("1", "hola 1"), m("2", "hola 2"), m("3", "hola 3")];
        expect(pickLinkHintIds(list, ME, foreign, 2)).toEqual(["3", "2"]);
        expect(pickLinkHintIds(list, ME, foreign, 0)).toEqual([]);
    });

    it("looks at only the newest LINK_HINT_SCAN messages", () => {
        const list = [m("old", "hola"), ...Array.from({ length: LINK_HINT_SCAN }, (_, i) => m(`e${i}`, "hello"))];
        const check = vi.fn(foreign);
        expect(pickLinkHintIds(list, ME, check)).toEqual([]);
        expect(check).toHaveBeenCalledTimes(LINK_HINT_SCAN);
    });

    it("skips empty, malformed and throwing entries without throwing", () => {
        const list = [m("1", "hola ok"), null, { id: 5 }, m("2", "   "), m("3", "boom"), undefined] as unknown[];
        const check = (t: string) => {
            if (t === "boom") throw new Error("x");
            return foreign(t);
        };
        expect(pickLinkHintIds(list, ME, check)).toEqual(["1"]);
        expect(pickLinkHintIds("nope" as any, ME, check)).toEqual([]);
    });
});

describe("createClickGuard", () => {
    it("runs once for a double click, again after the gap, never while busy", () => {
        let t = 1_000;
        const guard = createClickGuard(2_000, () => t);
        const run = vi.fn();
        expect(guard(() => false, run)).toBe(true);
        expect(guard(() => false, run)).toBe(false);
        t += 1_999;
        expect(guard(() => false, run)).toBe(false);
        t += 1;
        expect(guard(() => true, run)).toBe(false);
        expect(guard(() => false, run)).toBe(true);
        expect(run).toHaveBeenCalledTimes(2);
    });
});
