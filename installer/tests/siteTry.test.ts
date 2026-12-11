/**
 * The home page's Try box (design/site/try, relay POST /v1/try).
 *
 * try.js is inlined into the page verbatim, so the file run here is the code
 * that ships. Worst cases first: every way the relay can refuse or fail must
 * end in a plain sentence with the download link, never an error or a hang,
 * and a page with scripts off must not show a box that cannot answer.
 * No browser is launched.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TRY_JS = readFileSync(join(ROOT, "design", "site", "try", "try.js"), "utf8");
const PAGE = readFileSync(join(ROOT, "site", "index.html"), "utf8");
const PRIVACY = readFileSync(join(ROOT, "site", "privacy", "index.html"), "utf8");

type Result = { ok: true; text: string } | { ok: false; reason: string };
const T = new Function(`${TRY_JS}\nreturn { tryTarget, tryCheck, tryRequest, tryAnswer, tryMessage, TRY_URL, TRY_LANGS, TRY_MAX_CHARS, TRY_TIMEOUT_MS };`)() as {
    tryTarget: (langs: unknown) => string;
    tryCheck: (text: unknown) => string | null;
    tryRequest: (url: string, text: string, target: string, fetchFn: unknown, timers: unknown) => Promise<Result>;
    tryAnswer: (status: number, body: unknown) => Result;
    tryMessage: (reason: string) => string;
    TRY_URL: string; TRY_LANGS: string[]; TRY_MAX_CHARS: number; TRY_TIMEOUT_MS: number;
};

/** Timers that never fire on their own; `fire()` runs the pending timeout. */
function timers() {
    let pending: (() => void) | null = null;
    let cleared = 0;
    return {
        deps: { setTimeout: (fn: () => void) => { pending = fn; return 1; }, clearTimeout: () => { cleared++; } },
        fire() { pending?.(); },
        get cleared() { return cleared; }
    };
}
const reply = (status: number, body: unknown) => Promise.resolve({
    status, json: () => (typeof body === "string" ? Promise.reject(new SyntaxError("not json")) : Promise.resolve(body))
});

describe("the Try box's request (try.js)", () => {
    it("sends only the trimmed text and the language, to the relay, with no cookie and no referrer", async () => {
        const calls: any[] = [];
        const r = await T.tryRequest(T.TRY_URL, "  hola amigo \n", "en", (url: string, init: unknown) => { calls.push([url, init]); return reply(200, { ok: true, text: "hi friend" }); }, timers().deps);
        expect(r).toEqual({ ok: true, text: "hi friend" });
        expect(T.TRY_URL).toBe("https://relay.subline.page/v1/try");
        expect(calls).toHaveLength(1);
        const [url, init] = calls[0];
        expect(url).toBe("https://relay.subline.page/v1/try");
        expect(JSON.parse(init.body)).toEqual({ text: "hola amigo", to: "en" });
        expect(init).toMatchObject({ method: "POST", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", headers: { "content-type": "text/plain" } });
    });

    it("never sends an empty or too long text, counting characters (an emoji is one)", async () => {
        let sent = 0;
        const f = () => { sent++; return reply(200, { ok: true, text: "x" }); };
        expect(await T.tryRequest(T.TRY_URL, "   \n ", "en", f, timers().deps)).toEqual({ ok: false, reason: "empty" });
        expect(await T.tryRequest(T.TRY_URL, "a".repeat(281), "en", f, timers().deps)).toEqual({ ok: false, reason: "long" });
        expect(sent).toBe(0);
        expect(T.tryCheck("😀".repeat(280))).toBeNull();
        expect(T.tryCheck("😀".repeat(281))).toBe("long");
        expect(T.tryCheck("a".repeat(280))).toBeNull();
        expect(T.tryCheck(null)).toBe("empty");
    });

    it("turns every refusal and failure into one of four reasons, never a throw", async () => {
        const cases: Array<[() => unknown, string]> = [
            [() => reply(429, { ok: false, reason: "limit" }), "limit"],
            [() => reply(429, { error: "rate_limited" }), "limit"],
            [() => reply(429, {}), "limit"],
            [() => reply(429, { error: "busy_today" }), "busy"],
            [() => reply(429, { ok: false, reason: "busy" }), "busy"],
            [() => reply(503, { ok: false, reason: "off" }), "off"],
            [() => reply(503, { error: "off" }), "off"],
            [() => reply(503, {}), "busy"],
            [() => reply(500, "<html>error</html>"), "error"],
            [() => reply(200, { ok: true, text: "   " }), "error"],
            [() => reply(200, { ok: true }), "error"],
            [() => reply(200, { ok: true, skip: true }), "same"],
            [() => reply(200, { ok: false, skip: true }), "error"],
            [() => reply(200, "not json"), "error"],
            [() => reply(200, null), "error"],
            [() => Promise.reject(new TypeError("Failed to fetch")), "error"],
            [() => { throw new Error("blocked"); }, "error"],
            [() => Promise.resolve(undefined), "error"],
            [() => Promise.resolve({ status: 200 }), "error"]
        ];
        for (const [f, reason] of cases) {
            expect(await T.tryRequest(T.TRY_URL, "hola", "en", f, timers().deps), String(f)).toEqual({ ok: false, reason });
        }
        expect(await T.tryRequest(T.TRY_URL, "hola", "en", undefined, timers().deps)).toEqual({ ok: false, reason: "error" });
    });

    it("turns a pasted tab or other control character into a space, since the relay refuses them", async () => {
        const bodies: any[] = [];
        const f = (_u: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return reply(200, { ok: true, text: "x" }); };
        expect(await T.tryRequest(T.TRY_URL, "\thola\tamigo\u0000\u007f\u0085 ok\r\nline two\rthree\u000b ", "en", f, timers().deps)).toEqual({ ok: true, text: "x" });
        expect(bodies[0].text).toBe("hola amigo    ok\nline two\nthree");
        // The relay's own check (tryDemo.ts CONTROL) finds nothing to refuse.
        expect(bodies[0].text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
        // Only control characters is nothing to send.
        expect(await T.tryRequest(T.TRY_URL, "\t\u0000\u0001", "en", f, timers().deps)).toEqual({ ok: false, reason: "empty" });
        expect(bodies).toHaveLength(1);
        expect(T.tryCheck("\t".repeat(10) + "a".repeat(280))).toBeNull();
    });

    it("gives up after its timeout on a request that never answers, and aborts it", async () => {
        const t = timers();
        let signal: AbortSignal | undefined;
        const p = T.tryRequest(T.TRY_URL, "hola", "en", (_u: string, init: { signal: AbortSignal }) => { signal = init.signal; return new Promise(() => {}); }, t.deps);
        t.fire();
        expect(await p).toEqual({ ok: false, reason: "error" });
        expect(signal?.aborted).toBe(true);
        expect(T.TRY_TIMEOUT_MS).toBe(20000);
    });

    it("clears its timer when the answer comes first", async () => {
        const t = timers();
        await T.tryRequest(T.TRY_URL, "hola", "en", () => reply(200, { ok: true, text: "hi" }), t.deps);
        expect(t.cleared).toBe(1);
    });

    it("sends a language the relay accepts, whatever the page's select holds", async () => {
        const bodies: any[] = [];
        await T.tryRequest(T.TRY_URL, "hola", "xx-evil", (_u: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return reply(200, { ok: true, text: "x" }); }, timers().deps);
        expect(bodies[0].to).toBe("en");
    });

    it("guesses the visitor's language from the browser's list, else English", () => {
        expect(T.tryTarget(["pt-BR", "en"])).toBe("pt");
        expect(T.tryTarget(["gsw", "de-CH"])).toBe("de");
        expect(T.tryTarget(["tl-PH"])).toBe("fil");
        expect(T.tryTarget(["iw"])).toBe("he");
        expect(T.tryTarget(["xx"])).toBe("en");
        expect(T.tryTarget([])).toBe("en");
        expect(T.tryTarget(undefined)).toBe("en");
        expect(T.tryTarget([null, ""])).toBe("en");
    });

    it("offers 30 languages, the same as the page's select, each one Subline can read in", () => {
        expect(T.TRY_LANGS).toHaveLength(30);
        expect(new Set(T.TRY_LANGS).size).toBe(30);
        const options = [...PAGE.matchAll(/<option value="([a-z]+)"/g)].map(m => m[1]).sort();
        expect(options).toEqual([...T.TRY_LANGS].sort());
        const supported = readFileSync(join(ROOT, "src", "userplugins", "vcTranslate", "languages.ts"), "utf8");
        for (const code of T.TRY_LANGS) expect(supported, code).toContain(`"${code}"`);
    });

    it("matches the relay's language list, once the relay has one (relay/src/tryDemo.ts)", () => {
        const relay = join(ROOT, "relay", "src", "tryDemo.ts");
        if (!existsSync(relay)) return;
        const text = readFileSync(relay, "utf8");
        for (const code of T.TRY_LANGS) expect(text, code).toContain(`"${code}"`);
    });

    it("sends exactly the body keys the relay reads, once the relay has its parser (relay/src/tryDemo.ts)", async () => {
        const relay = process.env.TRY_RELAY_SRC || join(ROOT, "relay", "src", "tryDemo.ts");
        if (!existsSync(relay)) return;
        const text = readFileSync(relay, "utf8");
        const start = text.indexOf("export function parseTry(");
        expect(start, "parseTry in tryDemo.ts").toBeGreaterThan(-1);
        const parser = text.slice(start, text.indexOf("\n}\n", start));
        const bodies: any[] = [];
        await T.tryRequest(T.TRY_URL, "hola", "de", (_u: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return reply(200, { ok: true, text: "x" }); }, timers().deps);
        const keys = Object.keys(bodies[0]).sort();
        expect(keys).toEqual(["text", "to"]);
        for (const k of keys) expect(parser, k).toMatch(new RegExp(`\\bb\\.${k}\\b`));
        // The language the relay reads first is the one the site sends.
        expect(parser).toMatch(/const to = b\.to\b/);
    });
});

describe("the Try box's words", () => {
    it("has a plain sentence for every reason, with no banned word", () => {
        for (const reason of ["empty", "long", "same", "limit", "busy", "off", "error", "anything"]) {
            const m = T.tryMessage(reason);
            expect(m.length, reason).toBeGreaterThan(5);
            expect(m, reason).not.toMatch(/\bfree\b|\btrial\b|VcTranslate|\bplugins?\b|—|error|fail/i);
        }
        expect(T.tryMessage("long")).toContain("280");
        expect(T.tryMessage("same")).toBe("That's already in your language. Try a message in another one.");
    });

    it("never claims Subline translates DMs, or every message", () => {
        for (const reason of ["limit", "busy", "off", "error"]) expect(T.tryMessage(reason)).not.toMatch(/\bDMs?\b|every message/i);
    });

    it("ships the box hidden, after the hero, as a form with a secondary button only, and says where the text goes", () => {
        const start = PAGE.indexOf('<section id="try" hidden>');
        expect(start).toBeGreaterThan(PAGE.indexOf('<section id="hero"'));
        expect(start).toBeLessThan(PAGE.indexOf('<section id="compare"'));
        const box = PAGE.slice(start, PAGE.indexOf("</section>", start));
        expect(box).toContain('<button class="btn btn-secondary" type="submit" data-try-go>Translate</button>');
        expect(box).not.toContain("btn-primary");
        expect(box).toContain('maxlength="280"');
        expect(box).toContain('<a href="#downloads" data-try-dl>Get Subline</a>');
        expect(box).toContain('<a href="privacy/#try">Privacy</a>');
        const text = box.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(text).toContain("What you type goes to Subline's server and its AI service to be translated. It is not stored.");
        expect(text).not.toMatch(/\bfree\b|\btrial\b|VcTranslate|\bplugins?\b|—/i);
    });

    it("ships try.js verbatim in the page", () => {
        const script = PAGE.slice(PAGE.lastIndexOf("<script>"));
        for (const line of TRY_JS.trim().split("\n")) expect(script).toContain(line.trim());
    });
});

describe("the Try box on the page (the shipped wiring, on a fake page)", () => {
    const script = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"));
    const start = script.indexOf('(function () {\n    var box = document.getElementById("try");');
    const iife = script.slice(start, script.indexOf("})();", start) + 5);

    function run(o: { thanksShown?: boolean; fetch?: (u: string, i: any) => unknown; noFetch?: boolean; text?: string; langs?: string[] } = {}) {
        const el = (extra: Record<string, unknown> = {}): any => ({ hidden: true, textContent: "", value: "", disabled: false, handlers: {} as Record<string, (e: unknown) => void>, addEventListener(t: string, f: (e: unknown) => void) { this.handlers[t] = f; }, ...extra });
        const parts: Record<string, any> = {
            "[data-try-form]": el(), "[data-try-text]": el({ value: o.text ?? "hola" }), "[data-try-lang]": el({ value: "en" }),
            "[data-try-go]": el({ textContent: "Translate" }), "[data-try-out]": el(), "[data-try-fail]": el(),
            "[data-try-msg]": el(), "[data-try-dl]": el({ hidden: false })
        };
        const box = { hidden: true, querySelector: (s: string) => parts[s] ?? null };
        const thanks = { hidden: !o.thanksShown };
        const document = { getElementById: (id: string) => (id === "try" ? box : id === "thanks" ? thanks : null) };
        const navigator = { languages: o.langs ?? ["es-MX"], language: "es-MX" };
        const fetch = o.noFetch ? undefined : (o.fetch ?? (() => reply(200, { ok: true, text: "hello" })));
        new Function("document", "navigator", "fetch", "setTimeout", "clearTimeout", `${TRY_JS}\n${iife}`)(document, navigator, fetch, () => 0, () => {});
        const submit = async () => {
            const ev = { prevented: false, preventDefault() { this.prevented = true; } };
            parts["[data-try-form]"].handlers.submit(ev);
            for (let i = 0; i < 20; i++) await Promise.resolve();
            return ev;
        };
        return { box, parts, submit };
    }

    it("stays hidden under the thanks view, and without fetch", () => {
        expect(start).toBeGreaterThan(0);
        expect(run({ thanksShown: true }).box.hidden).toBe(true);
        expect(run({ noFetch: true }).box.hidden).toBe(true);
    });

    it("shows itself with the visitor's language picked, and writes the answer as text only", async () => {
        const { box, parts, submit } = run({ fetch: () => reply(200, { ok: true, text: "<img src=x onerror=alert(1)>" }) });
        expect(box.hidden).toBe(false);
        expect(parts["[data-try-lang]"].value).toBe("es");
        const ev = await submit();
        expect(ev.prevented).toBe(true);
        expect(parts["[data-try-out]"].hidden).toBe(false);
        expect(parts["[data-try-out]"].textContent).toBe("✦ <img src=x onerror=alert(1)>");
        expect(parts["[data-try-out]"].innerHTML).toBeUndefined();
        expect(parts["[data-try-go]"].disabled).toBe(false);
        expect(parts["[data-try-go]"].textContent).toBe("Translate");
    });

    it("shows the sentence and the download link when the relay refuses, and only the sentence for an empty box", async () => {
        const refused = run({ fetch: () => reply(429, { ok: false, reason: "limit" }) });
        await refused.submit();
        expect(refused.parts["[data-try-fail]"].hidden).toBe(false);
        expect(refused.parts["[data-try-msg]"].textContent).toBe(T.tryMessage("limit"));
        expect(refused.parts["[data-try-dl]"].hidden).toBe(false);
        expect(refused.parts["[data-try-out]"].hidden).toBe(true);
        let sent = 0;
        const empty = run({ text: "  ", fetch: () => { sent++; return reply(200, { ok: true, text: "x" }); } });
        await empty.submit();
        expect(sent).toBe(0);
        expect(empty.parts["[data-try-msg]"].textContent).toBe("Type a message first.");
        expect(empty.parts["[data-try-dl]"].hidden).toBe(true);
    });

    it("sends one request at a time, however often the button is pressed", async () => {
        let sent = 0;
        const { parts } = run({ fetch: () => { sent++; return new Promise(() => {}); } });
        for (let i = 0; i < 5; i++) parts["[data-try-form]"].handlers.submit({ preventDefault() {} });
        expect(sent).toBe(1);
        expect(parts["[data-try-go]"].disabled).toBe(true);
    });
});

describe("the privacy page on the Try box", () => {
    const flat = PRIVACY.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    it("says what is sent, where, what is kept, the limits, and that nothing is stored", () => {
        expect(PRIVACY).toContain('<h3 id="try">The Try box</h3>');
        for (const line of [
            "It sends the text you typed (at most 280 characters) and the language you picked to the relay, once per press. Nothing else: no cookie, no id, no other text from the page.",
            "The relay does not store the text and does not write it to its logs. The page keeps it nowhere either.",
            "it allows 5 tries a minute and 30 a day per network",
            "A network is the first 24 bits of an IPv4 address or the first 48 bits of an IPv6 address, so everyone on it (for example a school, an office or a mobile carrier) shares these tries.",
            "Website Try box A keyed hash of the first 24 bits of IPv4 or the first 48 bits of IPv6 (your network, not only your address), in the name of a daily counter and a per-minute counter. Counts only. At most 5 tries a minute and 30 a day per network, shared by everyone on it.",
            "The website's Try box then does not translate."
        ]) expect(flat).toContain(line);
        // The relay keys the box on ipBucketWide (an IPv4 /24, an IPv6 /48), not one address.
        expect(flat).not.toContain("30 a day per IP address");
        expect(flat).not.toMatch(/Website Try box[^.]*64 bits/);
        // Still true with the box: the page keeps nothing in the browser for it.
        // Local storage holds only the heard-from mark (design/site/hero/heard.js).
        expect(flat).toContain("No cookies. No third-party analytics, scripts, fonts or images. Local storage holds one mark only: that this browser answered where you heard about Subline.");
    });
});
