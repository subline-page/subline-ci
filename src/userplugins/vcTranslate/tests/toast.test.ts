/**
 * toast() is the one place Subline shows a Discord toast (toast.ts). Since
 * upstream Vencord c0fe7b1, showToast takes Discord's ToastData object; a
 * wrong shape is the class of mismatch that crashed Discord on 2026-10-13.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { __resetLogCalls, calls } from "./stubs/utils-logger";
import { __resetWebpackCommon, __stubShowToastThrows, badToastCalls, showToast, shownToasts } from "./stubs/webpack-common";
import { beforeEach, describe, expect, it } from "vitest";

import { TOAST_VARIANTS, toast, type ToastKind } from "../toast";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Every shipped source file of the plugin (the desktop mod and the browser add-on build the same tree). */
function sourceFiles(dir = PLUGIN_DIR): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "tests") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
        else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name)) out.push(path);
    }
    return out;
}

beforeEach(() => {
    __resetWebpackCommon();
    __resetLogCalls();
});

describe("toast() hands Discord a ToastData object", () => {
    const cases: [ToastKind, string][] = [["info", "default"], ["success", "success"], ["failure", "critical"]];
    for (const [kind, variant] of cases) {
        it(`maps "${kind}" to variant "${variant}"`, () => {
            toast("Hello.", kind);
            expect(shownToasts).toEqual([{ id: expect.any(String), text: "Hello.", variant }]);
        });
    }

    it("defaults to the plain variant", () => {
        toast("Hello.");
        expect(shownToasts.map(t => t.variant)).toEqual(["default"]);
    });

    it("keeps position and duration under Discord's field names", () => {
        toast("Hello.", "success", { position: "top", duration: 5000 });
        expect(shownToasts).toEqual([{ id: expect.any(String), text: "Hello.", variant: "success", position: "top", duration: 5000 }]);
    });

    it("only ever sends one of Discord's three variants", () => {
        expect([...TOAST_VARIANTS].sort()).toEqual(["critical", "default", "success"]);
        // An unknown kind (a cast, or a future typo) still reaches Discord as "default".
        toast("Hello.", "message" as ToastKind);
        expect(shownToasts.map(t => t.variant)).toEqual(["default"]);
    });
});

describe("toast() never throws", () => {
    it("logs the cause and shows nothing when Discord's toast throws", () => {
        const cause = new Error("Discord toast broke");
        __stubShowToastThrows(cause);
        expect(() => toast("Hello.", "failure")).not.toThrow();
        expect(shownToasts).toHaveLength(0);
        const errors = calls.filter(c => c.level === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0].args).toContain(cause);
    });

    it("survives a non-Error throw", () => {
        __stubShowToastThrows("boom" as unknown as Error);
        expect(() => toast("Hello.")).not.toThrow();
    });
});

describe("the stub is strict, so a wrong-shape call cannot pass unnoticed", () => {
    it("rejects the old string form and the old variant names", () => {
        const call = showToast as unknown as (...args: unknown[]) => void;
        expect(() => call("Hello.", "failure")).toThrow();
        expect(() => call({ text: "Hello.", variant: "failure" })).toThrow();
        expect(() => call({ text: "Hello.", variant: "message" })).toThrow();
        expect(() => call({ text: "Hello.", variant: "default", type: "failure" })).toThrow();
        expect(badToastCalls).toHaveLength(4);
        badToastCalls.length = 0; // deliberate bad calls; the suite guard checks for strays
    });
});

describe("no Subline code calls showToast except through toast()", () => {
    const files = sourceFiles();

    it("finds the plugin sources", () => {
        expect(files.some(f => f.endsWith("index.tsx"))).toBe(true);
        expect(files.some(f => f.endsWith("toast.ts"))).toBe(true);
    });

    it("has no showToast( with anything but an object literal", () => {
        const offenders: string[] = [];
        for (const file of files) {
            const src = readFileSync(file, "utf8");
            for (const m of src.matchAll(/\bshowToast\s*\(\s*(?!\{)/g)) {
                const line = src.slice(0, m.index).split("\n").length;
                offenders.push(`${relative(PLUGIN_DIR, file)}:${line}`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it("mentions showToast only in toast.ts", () => {
        const users = files
            .filter(f => /\bshowToast\b/.test(readFileSync(f, "utf8")))
            .map(f => relative(PLUGIN_DIR, f));
        expect(users).toEqual(["toast.ts"]);
    });

    it("does not use Vencord's removed toast APIs", () => {
        const offenders = files
            .filter(f => /\bToasts\s*\.|\bcreateToast\b|\bToastType\b/.test(readFileSync(f, "utf8")))
            .map(f => relative(PLUGIN_DIR, f));
        expect(offenders).toEqual([]);
    });

    it("passes toast() only Subline's own kinds", () => {
        const kinds = new Set<string>();
        for (const file of files) {
            const src = readFileSync(file, "utf8");
            for (const m of src.matchAll(/\b(?:toast|sayResult)\((?:[^;]*?),\s*"([^"]*)"\s*\)/g)) kinds.add(m[1]);
        }
        expect(kinds.size).toBeGreaterThan(0);
        expect([...kinds].filter(k => !["info", "success", "failure"].includes(k))).toEqual([]);
    });
});
