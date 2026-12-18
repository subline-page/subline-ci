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
import { describe, expect, it } from "vitest";

import { bootVerdict, makeStubTransport, stubInstallSource, translateOptions, translateVerdict } from "../../scripts/bootCheck.mjs";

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
