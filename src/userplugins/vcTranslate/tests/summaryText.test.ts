import { afterEach, describe, expect, it, vi } from "vitest";

import { charEnds, fitTexts, flatText, graphemes, MIDDLE_MARK, shortenMiddle, SUMMARY_FIT_FLOOR, SUMMARY_MAX_CHARS, SUMMARY_MAX_NAME, SUMMARY_MAX_TEXT, summaryName, summaryText, withinMaxChars } from "../summaryText";

/**
 * The summary's text rules, one copy for the plugin and the relay
 * (summaryText.ts; relay/src/summary.ts imports it). Worst cases first.
 */

const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const real = (s: string) => Array.from(seg.segment(s), x => x.segment);

/** A text from every class that joins under Unicode's grapheme rules, and plain ones. */
function randomText(rnd: () => number, len: number): string {
    const pieces = [
        "a", "Z", " ", "  ", "\n", "\t", "\u0001", "\u007f", " ", "語", "é", "é", "́", "́́́", "‍", "‌", "️",
        "\u{1F468}‍\u{1F469}‍\u{1F467}", "\u{1F1EE}\u{1F1F3}", "\u{1F1EE}", "\u{1F44D}\u{1F3FD}", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
        "ᄀ", "ᅡ", "ᆨ", "가", "؀", "ำ", "क्ष", "ﾞ", "\r\n", "\uD800", "\uDC00", " ", "　", "\"", "\\", "."
    ];
    let s = "";
    while (s.length < len) s += pieces[Math.floor(rnd() * pieces.length)];
    return s;
}
const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

describe("summaryText.ts: one cleaning, one measure, for the plugin and the relay", () => {
    it("T1 the fast path is exact: every BMP character it treats as one visible character is one, alone, doubled and between letters", () => {
        for (let c = 0; c <= 0xFFFF; c++) {
            if (c >= 0xD800 && c <= 0xDFFF) continue;
            const ch = String.fromCharCode(c);
            const s = "x" + ch + ch + "x";
            const fast = graphemes(s);
            if (fast.length === s.length) expect(real(s)).toEqual(fast);
        }
    });

    it("T2 graphemes() agrees with Intl.Segmenter on 5,000 random texts of every joining class", () => {
        const rnd = rng(7);
        for (let i = 0; i < 5000; i++) {
            const s = randomText(rnd, 1 + Math.floor(rnd() * 60));
            expect(graphemes(s)).toEqual(real(s));
            const ends = charEnds(s);
            if (ends !== null) expect(ends.at(-1)).toBe(s.length);
        }
    });

    it("T3 shortenMiddle: never longer than max, never splits a visible character, keeps start and end, and shortening again changes nothing", () => {
        const rnd = rng(11);
        for (let i = 0; i < 3000; i++) {
            const s = flatText(randomText(rnd, 1 + Math.floor(rnd() * 600)));
            const max = 7 + Math.floor(rnd() * 300);
            const out = shortenMiddle(s, max);
            expect(out.length).toBeLessThanOrEqual(Math.max(max, s.length <= max ? s.length : 0));
            expect(shortenMiddle(out, max)).toBe(out);
            expect(flatText(out)).toBe(out);
            if (out === s) continue;
            const [head, tail] = out.includes(MIDDLE_MARK.trim()) ? out.split(MIDDLE_MARK.trim()).map(x => x.trim()) : [out, ""];
            // Whole visible characters: the kept head is a prefix of s on a boundary, the tail a suffix on one.
            const b = new Set([0, ...real(s).reduce<number[]>((a, g) => [...a, (a.at(-1) ?? 0) + g.length], [])]);
            if (head) { expect(s.startsWith(head)).toBe(true); expect(b.has(head.length) || s[head.length] === " ").toBe(true); }
            if (tail) { expect(s.endsWith(tail)).toBe(true); expect(b.has(s.length - tail.length) || s[s.length - tail.length - 1] === " ").toBe(true); }
        }
    });

    it("T4 one visible character of 3,000 marks, a ZWJ chain of 1,000 people, 5,000 tag characters: cut to the limit, never past it", () => {
        const fam = "\u{1F468}‍".repeat(1000) + "\u{1F466}";
        for (const s of ["a" + "́".repeat(3000), fam, "\u{1F3F4}" + "\u{E0067}".repeat(5000) + "\u{E007F}", "x " + "a" + "́".repeat(3000) + " y"]) {
            for (const max of [SUMMARY_FIT_FLOOR, 200, SUMMARY_MAX_TEXT]) {
                const out = shortenMiddle(s, max);
                expect(out.length).toBeLessThanOrEqual(max);
                expect(shortenMiddle(out, max)).toBe(out);
            }
        }
        expect(shortenMiddle("x " + "a" + "́".repeat(3000) + " y", 40)).toBe("x" + MIDDLE_MARK + "y");
    });

    it("T5 fitTexts: 400 texts of any shape always fit SUMMARY_MAX_CHARS at the floor (no message is ever dropped for size)", () => {
        const rnd = rng(3);
        for (let round = 0; round < 6; round++) {
            const texts = Array.from({ length: 400 }, () => summaryText(randomText(rnd, 3000 + Math.floor(rnd() * 3000))));
            const out = fitTexts(texts, withinMaxChars)!;
            expect(out).not.toBeNull();
            expect(out.length).toBe(400);
            expect(withinMaxChars(out)).toBe(true);
            out.forEach((t, i) => expect(t === texts[i] || t.length >= Math.min(texts[i]!.length, SUMMARY_FIT_FLOOR) - 32).toBe(true));
        }
        expect(400 * SUMMARY_FIT_FLOOR).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    });

    it("T6 flatText: control-only, line-break-only, space-only texts are empty; lone surrogates become U+FFFD; idempotent", () => {
        for (const s of ["\u0001\u0002\u0003", "\n\n\r\n", "  ", " \t ", " 　", "\u007f"]) expect(flatText(s)).toBe("");
        expect(flatText("a\uD800b")).toBe("a�b");
        expect(flatText("a\uDC00")).toBe("a�");
        expect(flatText("\u{1F44D}")).toBe("\u{1F44D}");
        const rnd = rng(5);
        for (let i = 0; i < 2000; i++) { const f = flatText(randomText(rnd, 80)); expect(flatText(f)).toBe(f); }
    });

    it("T7 summaryName: one line, at most SUMMARY_MAX_NAME units of whole characters, idempotent; empty stays empty", () => {
        const fam = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";
        const n = summaryName(fam.repeat(20));
        expect(n.length).toBeLessThanOrEqual(SUMMARY_MAX_NAME);
        expect(n.split(fam).join("")).toBe("");
        expect(summaryName(n)).toBe(n);
        expect(summaryName("\u0001\n")).toBe("");
        expect(summaryName("  Ana\nBo  ")).toBe("Ana Bo");
    });
});

describe("fitTexts COST: linear, each text segmented at most once and only when cut (the relay runs it under a CPU limit)", () => {
    afterEach(() => vi.restoreAllMocks());
    /** Units passed to Intl.Segmenter while `fn` runs. */
    const segmentedBy = (fn: () => void) => {
        let n = 0;
        const real = Intl.Segmenter.prototype.segment;
        vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementation(function (this: Intl.Segmenter, s: string) { n += s.length; return real.call(this, s); });
        fn();
        vi.restoreAllMocks();
        return n;
    };

    it("T8 400 texts of SUMMARY_MAX_TEXT units (every one joining, so none takes the fast path): segmented once in all, log2 passes", () => {
        const texts = Array.from({ length: 400 }, (_, i) => ("\u{1F44D} word" + i + " é ").repeat(SUMMARY_MAX_TEXT).slice(0, SUMMARY_MAX_TEXT));
        const total = texts.reduce((n, t) => n + t.length, 0);
        let passes = 0;
        let out: string[] | null = null;
        const n = segmentedBy(() => { out = fitTexts(texts, l => { passes++; return withinMaxChars(l); }); });
        expect(out).not.toBeNull();
        expect(withinMaxChars(out!)).toBe(true);
        expect(n).toBeLessThanOrEqual(total);
        // The first look, the floor, then a binary search over at most SUMMARY_MAX_TEXT lengths.
        expect(passes).toBeLessThanOrEqual(2 + Math.ceil(Math.log2(SUMMARY_MAX_TEXT)));
    });

    it("T9 a text that fits is never segmented by summaryText; fitTexts segments each text at most once (the floor probe reaches them all)", () => {
        const texts = Array.from({ length: 400 }, (_, i) => "\u{1F44D} " + "short text ".repeat(10) + i);
        expect(segmentedBy(() => { for (const t of texts) summaryText(t); })).toBe(0);
        expect(segmentedBy(() => fitTexts(texts, () => true))).toBe(0);
        const mixed = [...texts, ...Array.from({ length: 30 }, () => "\u{1F44D} " + "x".repeat(SUMMARY_MAX_TEXT - 10))];
        const total = mixed.reduce((n, t) => n + t.length, 0);
        expect(segmentedBy(() => fitTexts(mixed, l => l.reduce((s, t) => s + t.length, 0) <= 60_000))).toBeLessThanOrEqual(total);
    });
});
