/**
 * Two Vencords in one Discord tab (the add-on next to Vencord Web or its
 * userscript): only the last one to load hooks Discord, and nothing said why
 * Subline did nothing. The built bundle now stays off when another Vencord is
 * already in the page, and says so when one starts after it. Run here on a
 * small bundle of the same shape, in a sandbox, as the browser would run it.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { guardSecondVencord, SECOND_VENCORD_COPY, SUBLINE_UPDATED_COPY, WEB_BUNDLE_HEAD, WEB_BUNDLE_TAIL } from "../scripts/vencordRewrites.mjs";

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
/** Vencord's web bundle in miniature: a header, one `var Vencord` IIFE, the source URL, the licence line. */
const BUNDLE = "// Vencord 718c867\n// Standalone: true\n"
    + "\"use strict\";var Vencord=(()=>{globalThis.started=(globalThis.started||0)+1;return{ours:true};})();\n"
    + "//# sourceURL=file:///VencordWeb\n/*! For license information please see Vencord.js.LEGAL.txt */\n";

function page(other?: unknown) {
    const listeners: Record<string, (() => void)[]> = {};
    const appended: any[] = [];
    const error = vi.fn();
    const document = {
        body: null as any,
        createElement: () => ({ setAttribute() {}, style: {}, textContent: "", addEventListener() {}, remove() {} }),
        addEventListener: (type: string, cb: () => void) => { (listeners[type] ??= []).push(cb); }
    };
    const sandbox: any = { document, console: { error } };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    if (other !== undefined) sandbox.Vencord = other;
    vm.createContext(sandbox);
    return {
        sandbox, error, appended,
        run: (code: string) => vm.runInContext(code, sandbox),
        loaded: () => {
            document.body = { appendChild: (d: unknown) => appended.push(d) };
            for (const cb of listeners.DOMContentLoaded ?? []) cb();
        }
    };
}

describe("a second Vencord in the tab", () => {
    const guarded = guardSecondVencord(BUNDLE);

    it("alone: Subline's Vencord starts as before, and nothing is said", () => {
        const p = page();
        p.run(guarded);
        expect(p.sandbox.started).toBe(1);
        expect(p.sandbox.Vencord).toEqual({ ours: true });
        p.loaded();
        expect(p.error).not.toHaveBeenCalled();
        expect(p.appended).toEqual([]);
    });

    it("another Vencord already here: Subline's does not start, and the reader is told", () => {
        const other = { theirs: true };
        const p = page(other);
        p.run(guarded);
        expect(p.sandbox.started).toBeUndefined();
        expect(p.sandbox.Vencord).toBe(other);
        expect(p.error).toHaveBeenCalledWith(`[Subline] ${SECOND_VENCORD_COPY}`);
        p.loaded();
        expect(p.appended).toHaveLength(1);
        expect(p.appended[0].textContent).toBe(SECOND_VENCORD_COPY);
    });

    it("another Vencord starting after Subline's is seen once the page has loaded", () => {
        const p = page();
        p.run(guarded);
        p.sandbox.Vencord = { theirs: true };
        p.loaded();
        expect(p.error).toHaveBeenCalledWith(`[Subline] ${SECOND_VENCORD_COPY}`);
        expect(p.appended).toHaveLength(1);
    });

    it("Subline's own earlier copy (Firefox runs an updated add-on's scripts again in an open tab): asks for a reload, never blames another Vencord", () => {
        const p = page();
        p.run(guarded);
        p.loaded();
        expect(p.sandbox.__sublineVencord).toBe(p.sandbox.Vencord);
        const before = p.sandbox.Vencord;
        p.run(guarded);
        expect(p.sandbox.started).toBe(1);
        expect(p.sandbox.Vencord).toBe(before);
        expect(p.error).not.toHaveBeenCalledWith(`[Subline] ${SECOND_VENCORD_COPY}`);
        expect(p.error).toHaveBeenCalledWith(`[Subline] ${SUBLINE_UPDATED_COPY}`);
        expect(p.appended).toHaveLength(1);
        expect(p.appended[0].textContent).toBe(SUBLINE_UPDATED_COPY);
    });

    it("says the same as the app's own reload notice", () => {
        const copy = readFileSync(join(INSTALLER_DIR, "..", "src", "userplugins", "vcTranslate", "upgradeCopy.ts"), "utf8");
        expect(copy).toContain(`notice: ${JSON.stringify(SUBLINE_UPDATED_COPY)}`);
        expect(SUBLINE_UPDATED_COPY).not.toMatch(/—|VcTranslate|Plugins|\bfree\b|\btrial\b/);
    });

    it("keeps the strict-mode line first and the licence comment last", () => {
        expect(guarded.indexOf("\"use strict\";")).toBe(BUNDLE.indexOf("\"use strict\";"));
        expect(guarded.endsWith("/*! For license information please see Vencord.js.LEGAL.txt */\n")).toBe(true);
    });

    it("fails the build when the bundle's shape moved", () => {
        expect(() => guardSecondVencord(BUNDLE.replace(WEB_BUNDLE_HEAD, "var Vencord="))).toThrow(/bundle start, found 0/);
        expect(() => guardSecondVencord(BUNDLE.replace(WEB_BUNDLE_TAIL, "})();"))).toThrow(/bundle end, found 0/);
    });

    it("says it plainly", () => {
        expect(SECOND_VENCORD_COPY).not.toMatch(/—|VcTranslate|Plugins|\bfree\b|\btrial\b/);
    });

    it("buildWeb applies it and checks it is in the built bundle", () => {
        const build = readFileSync(join(INSTALLER_DIR, "scripts", "buildWeb.mjs"), "utf8");
        expect(build).toContain("guardSecondVencord(readFileSync(dist(\"extension.js\")");
        expect(build).toContain("\"sublineSecondVencord\"");
    });
});
