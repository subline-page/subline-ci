/**
 * The installer only installs (spec 0.2.8, case 34): no buy button, no
 * checkout, no VPN line pointing at a website purchase, and no link to the
 * deleted /buy page. Buying happens inside Discord, after linking.
 *
 * Read from the shipped sources (installer/src), comments included: a link
 * that comes back even in a comment is the first step of it coming back on
 * screen. The browser add-on's store buttons (doneScreen.ts) are the only
 * outside links the last screen draws.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ACTION_LABELS } from "../src/app/actions.js";
import { DONE_SCREEN_COPY } from "../src/app/doneScreen.js";

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(INSTALLER_DIR, "src");

function files(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|html|css|js|mjs)$/.test(name) ? [path] : [];
    });
}

const SOURCES = files(SRC).map(path => ({ path: relative(INSTALLER_DIR, path), text: readFileSync(path, "utf8") }));

describe("the installer sells nothing (0.2.8)", () => {
    it("reads every shipped source file", () => {
        expect(SOURCES.length).toBeGreaterThan(40);
        expect(SOURCES.map(s => s.path)).toContain(join("src", "renderer", "index.html"));
    });

    it("never links the deleted /buy page", () => {
        for (const { path, text } of SOURCES) {
            expect(text, path).not.toMatch(/subline\.page\/buy|["'`/]buy\/?["'`?#]/);
        }
    });

    it("has no VPN line (it pointed at the website purchase)", () => {
        for (const { path, text } of SOURCES) expect(text, path).not.toMatch(/\bVPN\b/i);
    });

    it("starts no checkout: no payment host, no checkout call", () => {
        for (const { path, text } of SOURCES) {
            // The one relay call the app makes is the guard's report (0.2.15,
            // owner-approved): POST /v1/guard, from helper/guard.ts only.
            const allowed = path === join("src", "helper", "guard.ts")
                ? text.split("https://relay.subline.page/v1/guard").join("")
                : text;
            expect(allowed, path).not.toMatch(/dodopayments|\/v1\/checkout|relay\.subline\.page/);
        }
    });

    it("has no button that buys, pays or enters a code", () => {
        for (const label of [...Object.values(ACTION_LABELS), ...Object.values(DONE_SCREEN_COPY)]) {
            expect(label).not.toMatch(/\b(buy|purchase|pay|checkout|code)\b/i);
        }
    });

});

describe("the installer is AI only (0.2.9)", () => {
    // Spec decision 1: no ≈ Google anywhere, and Automatic ($4.99) is no
    // longer sold. Read with comments, like the checks above: the two-plans
    // screen and the ≈ success line must not come back even as a comment.
    it("names no ≈ line, no Google, no Automatic price and no two-plans screen", () => {
        for (const { path, text } of SOURCES) {
            expect(text, path).not.toMatch(/≈|\bGoogle\b|\$4\.99|Two levels of translation|TIERS_DETAIL/);
        }
    });
});
