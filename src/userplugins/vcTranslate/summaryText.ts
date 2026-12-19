/**
 * The chat summary's text rules: ONE copy, used by the plugin
 * (chatSummary.ts, when it builds the request) and by the relay
 * (relay/src/summary.ts imports this file), so both clean, measure and
 * shorten every message the same way. A message the plugin sends is never one
 * the relay drops, and the relay never shortens what the plugin already fit.
 *
 * Length is measured in UTF-16 units (what the relay's limits count), and a
 * cut never splits a visible character (a flag, an emoji with its modifiers,
 * a letter with its marks). One visible character can be thousands of units
 * long (a letter with 3,000 combining marks), so a floor counted in visible
 * characters could not promise a size; a floor counted in units can: 400
 * messages at SUMMARY_FIT_FLOOR always fit SUMMARY_MAX_CHARS, so no message
 * is ever dropped for size.
 *
 * No Discord, Vencord or Worker API here: plain strings and Intl only.
 */

/** UTF-16 units of one message: a longer one is shortened FROM THE MIDDLE (start and end stay). */
export const SUMMARY_MAX_TEXT = 4000;
/** All texts of one request together, in UTF-16 units. */
export const SUMMARY_MAX_CHARS = 80_000;
/** Texts are never shortened below this many UTF-16 units (400 of them: 16,000, far inside SUMMARY_MAX_CHARS). */
export const SUMMARY_FIT_FLOOR = 40;
/** An author name, in UTF-16 units. */
export const SUMMARY_MAX_NAME = 64;
/** The marker where a long message was shortened in its middle (5 units). */
export const MIDDLE_MARK = " [\u2026] ";

/**
 * Text in which every UTF-16 unit is one visible character: nothing that
 * joins with its neighbour under Unicode's grapheme rules (UAX #29). Left
 * out: astral characters and lone surrogates (emoji, flags), combining and
 * spacing marks, ZWNJ and ZWJ, Hangul jamo, the prepended signs
 * (U+0600-0605, U+06DD, U+070F, U+0890-0891, U+08E2, U+0D4E), the Thai and
 * Lao AM (U+0E33, U+0EB3), the halfwidth sound marks (U+FF9E-FF9F) and CR.
 * Checked against Intl.Segmenter for every BMP character
 * (tests/summaryText.test.ts).
 */
const SIMPLE = /^[^\u{10000}-\u{10FFFF}\uD800-\uDFFF\p{M}\u200C\u200D\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u0D4E\u0E33\u0EB3\uFF9E\uFF9F\r]*$/u;

let segmenter: Intl.Segmenter | null | undefined;
function segmenterOf(): Intl.Segmenter | null {
    if (segmenter === undefined) {
        try { segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" }); } catch { segmenter = null; }
    }
    return segmenter;
}

/** The visible characters of `s` (a flag, an emoji with its modifiers, a letter with its marks: one each). */
export function graphemes(s: string): string[] {
    if (SIMPLE.test(s)) return s.split("");
    const seg = segmenterOf();
    return seg ? Array.from(seg.segment(s), x => x.segment) : Array.from(s);
}

/**
 * Where each visible character of `s` ends (UTF-16 offsets, ascending, the
 * last one s.length), or null when every unit is one (SIMPLE): `s` is
 * segmented here once, and every cut after reuses it.
 */
export function charEnds(s: string): number[] | null {
    if (SIMPLE.test(s)) return null;
    const out: number[] = [];
    const seg = segmenterOf();
    // The segments' own offsets: no array of strings is built (segmenting is the cost; see fitTexts).
    if (seg) for (const x of seg.segment(s)) out.push(x.index + x.segment.length);
    else { let at = 0; for (const c of s) out.push(at += c.length); }
    return out;
}

/** The last character boundary at or before `x` (0 when none). */
function boundaryAtOrBefore(ends: readonly number[] | null, x: number): number {
    if (ends === null) return Math.max(0, x);
    let lo = 0, hi = ends.length - 1, best = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (ends[mid]! <= x) { best = ends[mid]!; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
}

/** The first character boundary at or after `x` (the text's length when none). */
function boundaryAtOrAfter(ends: readonly number[] | null, x: number, len: number): number {
    if (x <= 0) return 0;
    if (ends === null) return Math.min(len, x);
    let lo = 0, hi = ends.length - 1, best = len;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (ends[mid]! >= x) { best = ends[mid]!; hi = mid - 1; } else lo = mid + 1;
    }
    return best;
}

/** Lone surrogates (never in Discord's UTF-8 text; a broken cut elsewhere) become U+FFFD, so the JSON never grows them into \uD800 escapes. */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * One line of text: line breaks and control characters out, spaces squeezed,
 * trimmed. A message with nothing else in it is empty, on both sides.
 */
export function flatText(s: string): string {
    return s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").replace(LONE, "\uFFFD").trim();
}

/**
 * `s` at most `max` UTF-16 units, shortened FROM THE MIDDLE: its start and its
 * end stay (whole words where there are spaces, whole visible characters
 * always), MIDDLE_MARK between. Never longer than `max` (for `max` of 7 or
 * more), so shortening it again changes nothing. `ends`: charEnds(s), when
 * the caller has it. A text that already fits is returned unsegmented.
 */
export function shortenMiddle(s: string, max: number, ends?: readonly number[] | null): string {
    if (s.length <= max) return s;
    if (ends === undefined) ends = charEnds(s);
    const room = Math.max(2, max - MIDDLE_MARK.length);
    const h = boundaryAtOrBefore(ends, Math.ceil(room / 2));
    const t = boundaryAtOrAfter(ends, s.length - (room - h), s.length);
    let head = s.slice(0, h), tail = s.slice(t);
    // Whole words: back off to a space in the last third of the head, the first third of the tail.
    const hs = head.lastIndexOf(" ");
    if (hs > head.length * 2 / 3) head = head.slice(0, hs);
    const ts = tail.indexOf(" ");
    if (ts >= 0 && ts < tail.length / 3) tail = tail.slice(ts + 1);
    return (head.trimEnd() + MIDDLE_MARK + tail.trimStart()).trim();
}

/**
 * The texts, the longest shortened from the middle to one common length
 * (`fits` decides), or null when even `floor` units each do not fit.
 *
 * COST. The relay runs this on a Worker, on bodies up to SUMMARY_MAX_BODY
 * (262,144 bytes). Segmenting (Intl.Segmenter) is nearly all of the work, so
 * a text is segmented at most once, and only when a cut reaches it. The
 * binary search over the common length adds log2(longest) passes of plain
 * slices. Linear in the total length: relay/test/summary-cpu.test.ts bounds
 * the worst body.
 */
export function fitTexts(texts: readonly string[], fits: (texts: string[]) => boolean, floor = SUMMARY_FIT_FLOOR): string[] | null {
    if (fits([...texts])) return [...texts];
    const ends: (readonly number[] | null | undefined)[] = texts.map(() => undefined);
    const cut = (t: string, i: number, l: number) => {
        if (t.length <= l) return t;
        if (ends[i] === undefined) ends[i] = charEnds(t);
        return shortenMiddle(t, l, ends[i]);
    };
    const at = (l: number) => texts.map((t, i) => cut(t, i, l));
    if (!fits(at(floor))) return null;
    let lo = floor, hi = floor;
    for (const t of texts) if (t.length > hi) hi = t.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(at(mid))) lo = mid; else hi = mid - 1;
    }
    return at(lo);
}

/** All texts together within SUMMARY_MAX_CHARS units (the relay's limit). */
export const withinMaxChars = (texts: readonly string[]): boolean => {
    let n = 0;
    for (const t of texts) n += t.length;
    return n <= SUMMARY_MAX_CHARS;
};

/** One message's text as the summary sends it: one line, at most SUMMARY_MAX_TEXT units. "" when nothing is left. */
export function summaryText(s: string): string {
    return shortenMiddle(flatText(s), SUMMARY_MAX_TEXT);
}

/** An author name as the summary sends it: one line, at most SUMMARY_MAX_NAME units of whole visible characters. "" when nothing is left. */
export function summaryName(s: string): string {
    const f = flatText(s);
    if (f.length <= SUMMARY_MAX_NAME) return f;
    return f.slice(0, boundaryAtOrBefore(charEnds(f), SUMMARY_MAX_NAME)).trimEnd();
}
