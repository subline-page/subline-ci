/**
 * The browser add-on has no installer, so the web settings store seeds what
 * the installer writes on the desktop: the plugin enabled (language.ts).
 * Anchored against the pinned VencordNativeStub.ts, like every rewrite.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { seedWebSettings, WEB_SEED_BLOCK, WEB_SETTINGS_GET_ANCHOR, WEB_SETTINGS_SET_ANCHOR } from "../scripts/vencordRewrites.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const PINNED = readFileSync(join(here, "fixtures", "VencordNativeStub.pinned.ts.txt"), "utf8");

/** The seed function, executed as the bundle would run it. */
function seed(stored: unknown): any {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    return new Function("stored", `${WEB_SEED_BLOCK}\nreturn sublineSeedSettings(stored);`)(stored);
}

describe("seedWebSettings", () => {
    it("routes every settings read through the seed, parse failure included", () => {
        const out = seedWebSettings(PINNED);
        expect(out).toContain("return sublineSeedSettings(sublineStored);");
        expect(out).toContain("function sublineSeedSettings(stored)");
        // Upstream's own read is still the thing that is seeded.
        expect(out).toContain("sublineStored = JSON.parse(localStorage.getItem(\"VencordSettings\") || \"{}\");");
        // The bare `return {}` of a failed parse is gone: that path is seeded too.
        const getAt = out.indexOf("    settings: {");
        expect(out.slice(getAt, out.indexOf("set: async", getAt))).not.toContain("return {};");
    });

    it("fails when the anchor moved or doubled", () => {
        expect(() => seedWebSettings(PINNED.replace("\"VencordSettings\") || \"{}\"", "\"VencordSettings2\") || \"{}\"")))
            .toThrow(/expected exactly one settings.get block, found 0/);
        expect(() => seedWebSettings(PINNED.replace(WEB_SETTINGS_GET_ANCHOR, WEB_SETTINGS_GET_ANCHOR + WEB_SETTINGS_GET_ANCHOR)))
            .toThrow(/found 2/);
    });
});

describe("the seed, executed", () => {
    it("enables the plugin on a first run", () => {
        expect(seed({})).toEqual({ plugins: { VcTranslate: { enabled: true } } });
    });

    it("merges: every other setting is kept", () => {
        const stored = {
            notifyAboutUpdates: false,
            plugins: { ClientTheme: { enabled: true, color: "313338" }, VcTranslate: { enabled: false, targetLang: "tr", installId: "a".repeat(32) } }
        };
        expect(seed(stored)).toEqual({
            notifyAboutUpdates: false,
            plugins: { ClientTheme: { enabled: true, color: "313338" }, VcTranslate: { enabled: true, targetLang: "tr", installId: "a".repeat(32) } }
        });
    });

    it("never throws on a stored value that is not an object", () => {
        for (const bad of [null, 3, "x", [], { plugins: [] }, { plugins: { VcTranslate: "x" } }]) {
            expect(seed(bad).plugins.VcTranslate.enabled).toBe(true);
        }
    });
});

/**
 * One Discord tab, as the rewritten stub runs it: its own copy of the block
 * (its own `sublineSettingsBase`), over a localStorage shared with the others.
 */
function tab(storage: Map<string, string>) {
    const localStorage = {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); }
    };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const api = new Function("localStorage", `${WEB_SEED_BLOCK}
        return {
            // What the seeded settings.get does: remember what was read, hand out the seeded copy.
            read() {
                let stored = {};
                try { stored = JSON.parse(localStorage.getItem("VencordSettings") || "{}"); } catch {}
                sublineSettingsBase = JSON.parse(JSON.stringify(stored));
                return sublineSeedSettings(stored);
            },
            write: s => sublineWriteSettings(s)
        };`)(localStorage) as { read(): any; write(s: unknown): void };
    return api;
}
const stored = (storage: Map<string, string>) => JSON.parse(storage.get("VencordSettings")!);

describe("two Discord tabs writing settings", () => {
    it("the rewritten stub merges every write and remembers every read", () => {
        const out = seedWebSettings(PINNED);
        expect(out).toContain("        set: async (s: Settings) => sublineWriteSettings(s),\n");
        expect(out).not.toContain("localStorage.setItem(\"VencordSettings\", JSON.stringify(s))");
        expect(out).toContain("sublineSettingsBase = JSON.parse(JSON.stringify(sublineStored));");
        expect(() => seedWebSettings(PINNED.replace(WEB_SETTINGS_SET_ANCHOR, ""))).toThrow(/settings.set line, found 0/);
    });

    it("a code saved in one tab survives the other tab's next write", () => {
        const storage = new Map([["VencordSettings", JSON.stringify({ plugins: { VcTranslate: { enabled: true, sublineCode: "", codeAccount: "a1", engine: "google" } } })]]);
        const a = tab(storage), b = tab(storage);
        const inA = a.read(), inB = b.read();
        // Tab A links and saves the code.
        inA.plugins.VcTranslate.sublineCode = "slp_X";
        inA.plugins.VcTranslate.codeAccount = "a2";
        a.write(inA);
        // Tab B still holds the old values and writes something else.
        inB.plugins.VcTranslate.engine = "relay";
        b.write(inB);
        expect(stored(storage).plugins.VcTranslate).toEqual({ enabled: true, sublineCode: "slp_X", codeAccount: "a2", engine: "relay" });
        // B's next write still keeps them (its base is what it wrote).
        inB.plugins.VcTranslate.deadCodeSeen = { code: "", at: 1 };
        b.write(inB);
        expect(stored(storage).plugins.VcTranslate.sublineCode).toBe("slp_X");
    });

    it("the same setting changed in both tabs: the later write wins", () => {
        const storage = new Map([["VencordSettings", JSON.stringify({ plugins: { VcTranslate: { sublineCode: "" } } })]]);
        const a = tab(storage), b = tab(storage);
        const inA = a.read(), inB = b.read();
        inA.plugins.VcTranslate.sublineCode = "slp_A";
        a.write(inA);
        inB.plugins.VcTranslate.sublineCode = "slp_B";
        b.write(inB);
        expect(stored(storage).plugins.VcTranslate.sublineCode).toBe("slp_B");
    });

    it("a default one tab filled in never covers a value another tab stored", () => {
        const storage = new Map([["VencordSettings", "{}"]]);
        const a = tab(storage), b = tab(storage);
        const inA = a.read(), inB = b.read();
        inA.plugins.VcTranslate.installOwner = "a0123456789abcdef";
        a.write(inA);
        inB.plugins.VcTranslate.installOwner = "";
        inB.notifyAboutUpdates = true;
        b.write(inB);
        expect(stored(storage)).toMatchObject({ notifyAboutUpdates: true, plugins: { VcTranslate: { installOwner: "a0123456789abcdef", enabled: true } } });
    });

    it("unreadable stored settings: this tab's are written, as before", () => {
        const storage = new Map([["VencordSettings", "{"]]);
        const a = tab(storage);
        const inA = a.read();
        inA.plugins.VcTranslate.sublineCode = "slp_A";
        a.write(inA);
        expect(stored(storage).plugins.VcTranslate).toEqual({ enabled: true, sublineCode: "slp_A" });
    });
});
