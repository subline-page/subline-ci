/**
 * The install id the installer seeds into Vencord's settings on a fresh
 * install, and the prior-use check that decides a run is an update.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isInstallId, newInstallId } from "../src/app/installId.js";
import { ensureInstallId, readInstallId, readPriorUse } from "../src/app/language.js";

const ID = "0123456789abcdef0123456789abcdef";

describe("install ids", () => {
    it("makes install ids of 32 lowercase hex, never the same twice", () => {
        const a = newInstallId(), b = newInstallId();
        expect(a).toMatch(/^[0-9a-f]{32}$/);
        expect(a).not.toBe(b);
        expect(isInstallId(a)).toBe(true);
    });

    it("tells an install id from anything else", () => {
        expect(isInstallId(ID)).toBe(true);
        for (const bad of [ID.toUpperCase(), `free_${ID}`, ID.slice(1), "", null, 42]) expect(isInstallId(bad)).toBe(false);
    });
});

describe("the install id in Vencord's settings", () => {
    let dir: string;
    let path: string;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "subline-install-id-"));
        path = join(dir, "settings.json");
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("creates one when there is none, merged into the existing settings", () => {
        writeFileSync(path, JSON.stringify({ theme: "dark", plugins: { VcTranslate: { targetLang: "tr" }, Other: { on: true } } }));
        const made = ensureInstallId(path, () => ID);
        expect(made).toEqual({ ok: true, value: ID });
        const saved = JSON.parse(readFileSync(path, "utf8"));
        expect(saved.theme).toBe("dark");
        expect(saved.plugins.Other).toEqual({ on: true });
        expect(saved.plugins.VcTranslate).toEqual({ targetLang: "tr", installId: ID });
        expect(readInstallId(path)).toBe(ID);
    });

    it("keeps the one already there", () => {
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID } } }));
        let generated = 0;
        expect(ensureInstallId(path, () => { generated += 1; return "f".repeat(32); })).toEqual({ ok: true, value: ID });
        expect(generated).toBe(0);
    });

    it("sees earlier Subline use in the settings, but not an install id alone", () => {
        expect(readPriorUse(path)).toBe(false);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID } } }));
        expect(readPriorUse(path)).toBe(false);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID, freeTrialStartedAt: 1_700_000_000_000 } } }));
        expect(readPriorUse(path)).toBe(true);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { targetLang: "tr" } } }));
        expect(readPriorUse(path)).toBe(true);
        // What an uninstall with "Also remove my settings and code" leaves (the
        // install id and a cleared code) is not use: a fresh install again.
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { clearedPurchaseCode: "X" } } }));
        expect(readPriorUse(path)).toBe(false);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID, clearedPurchaseCode: "X" } } }));
        expect(readPriorUse(path)).toBe(false);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID, clearedPurchaseCode: "X", targetLang: "tr" } } }));
        expect(readPriorUse(path)).toBe(true);
        // The relay engine is what the installer itself seeds (0.2.9): alone it
        // is not use. An older engine choice ("google") is.
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID, engine: "relay" } } }));
        expect(readPriorUse(path)).toBe(false);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID, engine: "google" } } }));
        expect(readPriorUse(path)).toBe(true);
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: ID, engine: "relay", targetLang: "tr" } } }));
        expect(readPriorUse(path)).toBe(true);
        writeFileSync(path, JSON.stringify({ plugins: { Other: { targetLang: "tr" } } }));
        expect(readPriorUse(path)).toBe(false);
        writeFileSync(path, "not json");
        expect(readPriorUse(path)).toBe(false);
    });

    it("replaces a malformed one", () => {
        writeFileSync(path, JSON.stringify({ plugins: { VcTranslate: { installId: "free_nothex" } } }));
        expect(readInstallId(path)).toBeNull();
        expect(ensureInstallId(path, () => ID)).toEqual({ ok: true, value: ID });
    });

    it("creates the settings file when there is none", () => {
        expect(ensureInstallId(path, () => ID)).toEqual({ ok: true, value: ID });
        expect(JSON.parse(readFileSync(path, "utf8")).plugins.VcTranslate.installId).toBe(ID);
    });

    it("never overwrites settings it cannot parse", () => {
        writeFileSync(path, "{ not json");
        const result = ensureInstallId(path, () => ID);
        expect(result.ok).toBe(false);
        expect(readFileSync(path, "utf8")).toBe("{ not json");
    });
});
