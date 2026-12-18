/**
 * The boot check's --translate helpers (scripts/bootCheck.mjs): the offline
 * stand-in for the add-on's web transport, how it gets into the page ahead of
 * the add-on's own, and the verdict rules. The in-page drive itself runs only
 * against real Discord (the boot-check workflow).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { bootVerdict, judgeRelayAnswer, makeStubTransport, realRelayTranslate, RELAY_TIMEOUT_MS, RELAY_TRANSLATE_URL, stubInstallSource, translateOptions, translateVerdict } from "../../scripts/bootCheck.mjs";

const ROOT = join(__dirname, "..", "..");
const OPTS = { canned: "CANNED 123", sourceLang: "es" };

/** The method names of transport.ts's SublineTransport interface, read with the TypeScript parser. */
function contractMethods(): string[] {
    const file = join(ROOT, "src/userplugins/vcTranslate/transport.ts");
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const names: string[] = [];
    sf.forEachChild(node => {
        if (ts.isInterfaceDeclaration(node) && node.name.text === "SublineTransport") {
            for (const m of node.members) if (m.name && ts.isIdentifier(m.name)) names.push(m.name.text);
        }
    });
    return names;
}

describe("makeStubTransport", () => {
    it("has every function of the web transport contract (transport.ts SublineTransport)", () => {
        const methods = contractMethods();
        expect(methods.length).toBeGreaterThan(10);
        const { transport } = makeStubTransport(OPTS);
        for (const m of methods) expect(typeof transport[m], m).toBe("function");
    });

    it("never rejects, called with nothing at all", async () => {
        const { transport } = makeStubTransport(OPTS);
        for (const m of contractMethods()) await expect(transport[m]!(), m).resolves.toBeDefined();
    });

    it("answers relayStatus with an active AI plan and nothing that links, saves a code or syncs", async () => {
        const { transport, log } = makeStubTransport(OPTS);
        const before = Date.now();
        const res = await transport.relayStatus("free_x", "free_x");
        expect(res.ok).toBe(true);
        expect(res.ai).toBe(true);
        expect(res.automatic).toBe(true);
        expect(res.tokenExpiresAt).toBeGreaterThan(before + 86_400_000);
        expect(res.aiUntil).toBeGreaterThan(before + 86_400_000);
        expect(res).not.toHaveProperty("linked");
        expect(res).not.toHaveProperty("code");
        expect(res).not.toHaveProperty("off");
        expect(log.map(c => c.method)).toEqual(["relayStatus"]);
    });

    it("translates every message of a batch to the canned text, and logs their ids", async () => {
        const { transport, log } = makeStubTransport(OPTS);
        const req = { messages: [{ id: "1", author: "a", text: "hola" }, { id: "2", author: "b", text: "adiós" }], context: [], targetLang: "en" };
        const res = await transport.translateBatch("relay", "free_x", JSON.stringify(req), "", false, "free_x");
        expect(res).toMatchObject({ ok: true, results: [
            { id: "1", lang: "es", text: "CANNED 123", skip: false },
            { id: "2", lang: "es", text: "CANNED 123", skip: false }
        ] });
        expect(log).toEqual([expect.objectContaining({ method: "translateBatch", ids: ["1", "2"], targetLang: "en", engine: "relay" })]);
    });

    it("negative: answers 'nothing to translate' for every message, so no line can appear", async () => {
        const { transport } = makeStubTransport({ ...OPTS, negative: true });
        const req = { messages: [{ id: "9", author: "a", text: "hola" }], context: [], targetLang: "en" };
        const res = await transport.translateBatch("relay", "k", JSON.stringify(req));
        expect(res).toEqual(expect.objectContaining({ ok: true, results: [{ id: "9", skip: true }] }));
        expect(JSON.stringify(res)).not.toContain("CANNED");
    });

    it("a request that is not JSON is a failure, not a throw", async () => {
        const { transport, log } = makeStubTransport(OPTS);
        const res = await transport.translateBatch("relay", "k", "{nope");
        expect(res.ok).toBe(false);
        expect(log[0]).toMatchObject({ method: "translateBatch", ids: [] });
    });
});

describe("stubInstallSource", () => {
    /** A bare page world: the stub's script, then the add-on's real pageBridge.js. */
    function page() {
        const win: Record<string, unknown> = {};
        win.window = win;
        win.console = console;
        return win;
    }

    it("puts the stub on __sublineWebTransport, frozen and not replaceable", () => {
        const win = page();
        runInNewContext(stubInstallSource(translateOptions(false, "n1")), win);
        const t = win.__sublineWebTransport as Record<string, unknown>;
        expect(t.__sublineBootStub).toBe(true);
        expect(Object.isFrozen(t)).toBe(true);
        expect(Array.isArray(win.__sublineBootStubLog)).toBe(true);
        expect(Object.getOwnPropertyDescriptor(win, "__sublineWebTransport")?.configurable).toBe(false);
    });

    it("the add-on's own pageBridge.js, loaded after it, leaves the stub in place", () => {
        const win = page();
        runInNewContext(stubInstallSource(translateOptions(false, "n2")), win);
        runInNewContext(readFileSync(join(ROOT, "installer/packaging/browser/pageBridge.js"), "utf8"), win);
        expect((win.__sublineWebTransport as Record<string, unknown>).__sublineBootStub).toBe(true);
    });

    it("the installed stub answers in the page with the run's canned text", async () => {
        const win = page();
        const opts = translateOptions(false, "n3");
        runInNewContext(stubInstallSource(opts), win);
        const t = win.__sublineWebTransport as { translateBatch: (...a: unknown[]) => Promise<any> };
        const res = await t.translateBatch("relay", "k", JSON.stringify({ messages: [{ id: "5", author: "a", text: "hola" }], context: [], targetLang: "en" }));
        expect(res.results[0].text).toBe("Subline boot check translation n3");
    });
});

describe("verdicts", () => {
    const up = { rendered: true, vencord: true, subline: true };

    it("bootVerdict is unchanged", () => {
        expect(bootVerdict({ rendered: false }, up).verdict).toBe("inconclusive");
        expect(bootVerdict({ rendered: true }, { rendered: true, vencord: false }).verdict).toBe("inconclusive");
        expect(bootVerdict({ rendered: true }, { rendered: false, vencord: false }).verdict).toBe("fail");
        expect(bootVerdict({ rendered: true }, { rendered: false, vencord: true }).verdict).toBe("fail");
        expect(bootVerdict({ rendered: true }, { rendered: true, vencord: true, subline: false }).verdict).toBe("fail");
        expect(bootVerdict({ rendered: true }, up)).toEqual({ verdict: "pass", why: "Discord rendered with Vencord and Subline running." });
    });

    it("pass only when the boot passed AND the translation appeared", () => {
        const boot = bootVerdict({ rendered: true }, up);
        expect(translateVerdict(boot, { status: "ok", why: "" }).verdict).toBe("pass");
        expect(translateVerdict(boot, { status: "broken", why: "no line" })).toEqual({ verdict: "fail", why: expect.stringContaining("no line") });
        expect(translateVerdict(boot, { status: "harness", why: "stub lost" })).toEqual({ verdict: "inconclusive", why: expect.stringContaining("stub lost") });
    });

    it("a missing, skipped or unknown translation result is never a pass", () => {
        const boot = bootVerdict({ rendered: true }, up);
        for (const t of [null, undefined, {}, { status: "skipped" }, { status: "OK" }, { status: "pass" }]) {
            expect(translateVerdict(boot, t as never).verdict).toBe("inconclusive");
        }
    });

    it("a boot that did not pass keeps its own verdict, whatever the translation says", () => {
        const fail = bootVerdict({ rendered: true }, { rendered: false, vencord: true });
        const inc = bootVerdict({ rendered: false }, up);
        expect(translateVerdict(fail, { status: "ok" })).toEqual(fail);
        expect(translateVerdict(inc, { status: "ok" })).toEqual(inc);
    });
});

/**
 * THE REAL RELAY in --translate (owner, 2026-12-18: "we should have real
 * proof"). Worst cases first: every relay problem is a pipeline defect
 * (inconclusive, never a pass, never the add-on's FAIL); a broken add-on is
 * still a FAIL; only a real translation of the test message on screen passes.
 */
describe("the real relay round trip (realRelayTranslate, judgeRelayAnswer, translateVerdict)", () => {
    const SRC = "Hola a todos, ¿cómo están hoy? Nos vemos mañana en la reunión del equipo.";
    const ID = "1180000000000000101";
    const REQ = JSON.stringify({ messages: [{ id: ID, author: "a", text: SRC }], context: [], targetLang: "en" });
    const call = (fetchImpl: any, timeoutMs = 2000) => realRelayTranslate({ reqJson: REQ, credential: "free_" + "a".repeat(32), install: "free_" + "a".repeat(32), clientVersion: "0.2.17", fetchImpl, timeoutMs });
    const answer = (status: number, body: unknown) => vi.fn(async () => ({ status, json: async () => body }));
    const boot = bootVerdict({ rendered: true }, { rendered: true, vencord: true, subline: true });
    const good = { ok: true, results: [{ id: ID, lang: "es", text: "Hello everyone, how are you today? See you tomorrow at the team meeting.", skip: false }] };

    it("R1 relay down (no answer): unreachable, a pipeline defect, inconclusive", async () => {
        const r = await call(vi.fn(async () => { throw new TypeError("fetch failed"); }));
        expect(r).toMatchObject({ ok: false, kind: "unreachable" });
        expect(translateVerdict(boot, { status: "ok" }, r)).toEqual({ verdict: "inconclusive", why: expect.stringContaining("Pipeline defect: the real relay could not be reached") });
    });

    it("R2 relay slow: a timeout, a pipeline defect, inconclusive", async () => {
        const slow = vi.fn((_u: string, init: any) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))));
        const r = await call(slow, 50);
        expect(r).toMatchObject({ ok: false, kind: "timeout" });
        expect(translateVerdict(boot, { status: "ok" }, r).verdict).toBe("inconclusive");
    });

    it("R3 429 busy (a short retry): rate; R4 429 the CI code's day used up: cap; both inconclusive", async () => {
        const rate = await call(answer(429, { ok: false, error: "translation service busy", retryAfterMs: 30_000 }));
        expect(rate).toMatchObject({ ok: false, kind: "rate", status: 429 });
        for (const error of ["ai_paused", "daily limit reached"]) {
            const cap = await call(answer(429, { ok: false, error, retryAfterMs: 8 * 3_600_000 }));
            expect(cap).toMatchObject({ ok: false, kind: "cap", status: 429 });
            expect(translateVerdict(boot, { status: "ok" }, cap)).toEqual({ verdict: "inconclusive", why: expect.stringContaining("daily cap is used up") });
        }
        expect(translateVerdict(boot, { status: "ok" }, rate).verdict).toBe("inconclusive");
    });

    it("R5 the credential refused (401/402/403/409); R6 a relay error (5xx, not JSON): inconclusive", async () => {
        for (const status of [401, 402, 403, 409]) expect(await call(answer(status, { ok: false, error: "not_linked" }))).toMatchObject({ ok: false, kind: "refused", status });
        expect(await call(answer(500, { ok: false, error: "upstream" }))).toMatchObject({ ok: false, kind: "relay", status: 500 });
        const notJson = vi.fn(async () => ({ status: 200, json: async () => { throw new SyntaxError("bad"); } }));
        expect(await call(notJson)).toMatchObject({ ok: false, kind: "relay", status: 200 });
        expect(await call(answer(200, { ok: true }))).toMatchObject({ ok: false, kind: "relay" });
    });

    it("R7 a wrong answer is never a pass: no row, failed, skip, empty, the source unchanged, words without the meaning", () => {
        const row = (r: object) => ({ results: [{ id: ID, ...r }] });
        for (const body of [{ results: [] }, { results: [{ id: "1", lang: "es", text: "Hello everyone", skip: false }] }, row({ failed: true }), row({ skip: true }),
            row({ skip: false, lang: "es", text: "  " }), row({ skip: false, lang: "es", text: SRC }), row({ skip: false, lang: "es", text: "Lorem ipsum dolor sit amet." }), null]) {
            const j = judgeRelayAnswer(body, ID, SRC);
            expect(j.ok, JSON.stringify(body)).toBe(false);
            expect(translateVerdict(boot, { status: "ok" }, j as never).verdict).toBe("inconclusive");
        }
    });

    it("R8 a real translation of the test message, drawn: pass, through the REAL relay", async () => {
        const r = await call(answer(200, good));
        expect(r.ok).toBe(true);
        const j = judgeRelayAnswer((r as any).body, ID, SRC);
        expect(j).toMatchObject({ ok: true, text: good.results[0]!.text });
        expect(translateVerdict(boot, { status: "ok" }, j as never)).toEqual({ verdict: "pass", why: expect.stringContaining("through the REAL relay") });
    });

    it("R9 no CI credential: with --require-relay a pipeline defect; without it a pass that says the relay was NOT tested", () => {
        expect(translateVerdict(boot, { status: "ok" }, { ok: false, kind: "no-credential", required: true } as never).verdict).toBe("inconclusive");
        expect(translateVerdict(boot, { status: "ok" }, { ok: false, kind: "no-credential", required: false } as never)).toEqual({ verdict: "pass", why: expect.stringContaining("real relay was NOT tested") });
        expect(translateVerdict(boot, { status: "ok" }, { ok: false, kind: "not-called" } as never)).toEqual({ verdict: "inconclusive", why: expect.stringContaining("never reached the real relay") });
    });

    it("R10 a broken add-on is still a FAIL, whatever the relay did", () => {
        for (const relay of [{ ok: true, text: "x" }, { ok: false, kind: "unreachable" }, null]) {
            expect(translateVerdict(boot, { status: "broken", why: "no line" }, relay as never).verdict).toBe("fail");
        }
    });

    it("R11 the request carries the headers engines/relay.ts relayHeaders sends, the plugin's body, a deadline", async () => {
        const f = answer(200, good);
        await call(f);
        const [url, init] = (f.mock.calls[0] as any[]);
        expect(url).toBe(RELAY_TRANSLATE_URL);
        expect(init.method).toBe("POST");
        expect(init.body).toBe(REQ);
        expect(init.signal).toBeDefined();
        expect(init.headers).toEqual({
            authorization: "Bearer free_" + "a".repeat(32), "x-subline-client": "vcTranslate/0.2.17", "x-subline-api": "3", "x-subline-ai-only": "1",
            "x-subline-install": "free_" + "a".repeat(32), "content-type": "application/json"
        });
        // The same header names the plugin uses (engines/relay.ts).
        const src = readFileSync(join(ROOT, "src/userplugins/vcTranslate/engines/relay.ts"), "utf8");
        for (const h of ["x-subline-client", "x-subline-api", "x-subline-install", "x-subline-ai-only"]) expect(src).toContain(`"${h}"`);
        expect(src).toMatch(/API_VERSION = "3"/);
    });

    it("R13 the reader's language: a Spanish reader (German test message) is judged in Spanish; a language the check cannot judge is never a pass", () => {
        const row = (text: string) => ({ results: [{ id: ID, lang: "de", text, skip: false }] });
        const DE = "Hallo zusammen, wie geht es euch heute? Wir sehen uns morgen beim Treffen.";
        expect(judgeRelayAnswer(row("Hola a todos, ¿cómo estáis hoy? Nos vemos mañana en la reunión."), ID, DE, "es")).toMatchObject({ ok: true });
        expect(judgeRelayAnswer(row("Lorem ipsum dolor."), ID, DE, "es")).toMatchObject({ ok: false, kind: "wrong" });
        expect(judgeRelayAnswer(good, ID, SRC, "en-US")).toMatchObject({ ok: true });
        expect(judgeRelayAnswer(good, ID, SRC, "ja")).toMatchObject({ ok: false, kind: "wrong", error: expect.stringContaining("cannot judge") });
    });

    it("R14 the relay's real leash fits inside the in-page wait for the drawn line", () => {
        expect(RELAY_TIMEOUT_MS).toBeLessThan(translateOptions(false, "x", true).renderMs);
        expect(translateOptions(false, "x", true).real).toBe(true);
        expect(translateOptions(false, "x").real).toBe(false);
    });

    it("R12 in the page: the real relay's answer is what the plugin gets; a relay problem falls back to the canned answer (the plugin side is still tested)", async () => {
        const g = globalThis as any;
        try {
            g.__sublineBootRelay = async () => ({ ok: true, body: good, answers: { [ID]: good.results[0]!.text } });
            const { transport, log } = makeStubTransport({ ...OPTS, real: true });
            const ok = await transport.translateBatch("relay", "", REQ);
            expect(ok.results).toEqual(good.results);
            expect(g.__sublineBootRelayAnswers[ID]).toBe(good.results[0]!.text);
            expect(log.some((c: any) => c.method === "realRelay" && c.ok === true)).toBe(true);
            g.__sublineBootRelay = async () => ({ ok: false, kind: "cap" });
            const fb = await transport.translateBatch("relay", "", REQ);
            expect(fb.results[0]).toMatchObject({ id: ID, text: "CANNED 123" });
            g.__sublineBootRelay = async () => { throw new Error("bridge gone"); };
            expect((await transport.translateBatch("relay", "", REQ)).results[0]).toMatchObject({ text: "CANNED 123" });
        } finally {
            delete g.__sublineBootRelay;
            delete g.__sublineBootRelayAnswers;
        }
    });
});
