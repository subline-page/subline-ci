/**
 * The last screen's "Also use Subline in your browser" buttons (spec 0.2.8,
 * Installer). Hidden until the store links exist; never a link to anywhere
 * but the two stores.
 */

import { describe, expect, it } from "vitest";

import { ACTION_LABELS, IS_PRIMARY } from "../src/app/actions.js";
import { BROWSER_STORE_URLS, browserStoreButtons, browserStoreNote, DONE_SCREEN_COPY } from "../src/app/doneScreen.js";

const CHROME = "https://chromewebstore.google.com/detail/subline/abcdefghijklmnopabcdefghijklmnop";
const FIREFOX = "https://addons.mozilla.org/firefox/addon/subline/";

describe("the browser add-on buttons", () => {
    it("ship the published Chrome link (2026-10-19); Firefox stays hidden until it is published", () => {
        expect(BROWSER_STORE_URLS).toEqual({ chrome: "https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa", firefox: "" });
        expect(browserStoreButtons()).toEqual([{ store: "chrome", label: "Chrome Web Store", url: "https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa" }]);
    });

    it("show one button per store link that is set, Chrome first", () => {
        expect(browserStoreButtons({ chrome: CHROME, firefox: FIREFOX })).toEqual([
            { store: "chrome", label: "Chrome Web Store", url: CHROME },
            { store: "firefox", label: "Firefox Add-ons", url: FIREFOX }
        ]);
        expect(browserStoreButtons({ chrome: "", firefox: FIREFOX }).map(b => b.store)).toEqual(["firefox"]);
        expect(browserStoreButtons({ chrome: CHROME, firefox: "  " }).map(b => b.store)).toEqual(["chrome"]);
    });

    it("every store link that is set is one the screen will draw: a typo fails here, not silently on the screen", () => {
        const set = Object.values(BROWSER_STORE_URLS).filter(url => url.trim() !== "").length;
        expect(browserStoreButtons(BROWSER_STORE_URLS)).toHaveLength(set);
    });

    it("never draws a link that is not https on that store's own host", () => {
        for (const bad of [
            "http://chromewebstore.google.com/detail/x",
            "https://chromewebstore.google.com.evil.example/detail/x",
            "https://example.com/subline",
            "javascript:alert(1)",
            "not a url"
        ]) {
            expect(browserStoreButtons({ chrome: bad, firefox: "" }), bad).toEqual([]);
        }
        // Each store's link only on its own button.
        expect(browserStoreButtons({ chrome: FIREFOX, firefox: CHROME })).toEqual([]);
    });

    it("names the browsers the Chrome Web Store serves, only while its button shows", () => {
        expect(DONE_SCREEN_COPY.chromeBrowsers).toBe("Works in Chrome, Brave, Edge and Opera.");
        // The shipped links: the Chrome button shows, so the line does.
        expect(browserStoreNote()).toBe("Works in Chrome, Brave, Edge and Opera.");
        expect(browserStoreNote(browserStoreButtons({ chrome: CHROME, firefox: FIREFOX }))).toBe("Works in Chrome, Brave, Edge and Opera.");
        // No Chrome button (empty, or a link the screen will not draw): no line.
        expect(browserStoreNote(browserStoreButtons({ chrome: "", firefox: FIREFOX }))).toBeNull();
        expect(browserStoreNote(browserStoreButtons({ chrome: "https://example.com/subline", firefox: "" }))).toBeNull();
        expect(browserStoreNote([])).toBeNull();
    });

    it("has a heading in plain words, and Open Discord is a labelled action that is not the filled button", () => {
        expect(DONE_SCREEN_COPY.browserTitle).toBe("Also use Subline in your browser");
        expect(ACTION_LABELS["open-discord"]).toBe("Open Discord");
        // Done stays the one filled button on the last screen.
        expect(IS_PRIMARY["open-discord"]).toBe(false);
        expect(IS_PRIMARY.finish).toBe(true);
        for (const text of [...Object.values(DONE_SCREEN_COPY), ACTION_LABELS["open-discord"]]) {
            expect(text).not.toMatch(/—|free|trial|VcTranslate|Plugins/i);
        }
    });
});
