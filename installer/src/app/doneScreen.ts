/**
 * The last screen: "Also use Subline in your browser" (linking spec
 * 2026-10-13, Installer).
 *
 * The installer only installs. Linking the Discord account and the plan both
 * happen inside Discord, so the last screen has two things left to offer:
 * Discord itself (the flow's "open-discord" action) and the browser add-on.
 *
 * Pure and free of `document`, like uninstallScreen.ts, so the suite can test
 * what the renderer draws: the renderer is the one module vitest never runs.
 */

/**
 * The store pages of the browser add-on. SET THEM HERE AND NOWHERE ELSE.
 *
 * An empty string hides that store's button; with both empty the whole
 * "Also use Subline in your browser" part is not drawn. Both stay empty until
 * the add-on is published (linking spec decision 9 and 0.2.8 spec decision
 * 1: it ships only if it is as good as desktop). The site has its own copy
 * of these links (scripts/storeLinks.mjs, STORE_URLS), and
 * installer/tests/site.test.ts keeps the two equal.
 */
export const BROWSER_STORE_URLS: { readonly chrome: string; readonly firefox: string } = {
    chrome: "https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa",
    firefox: ""
};

/** Every string on the last screen's browser part. */
export const DONE_SCREEN_COPY = {
    browserTitle: "Also use Subline in your browser",
    chrome: "Chrome Web Store",
    chromeBrowsers: "Works in Chrome, Brave, Edge and Opera.",
    firefox: "Firefox Add-ons"
} as const;

export interface BrowserStoreButton {
    store: "chrome" | "firefox";
    label: string;
    url: string;
}

/** The only host each store's link may point at. */
const STORE_HOSTS: Record<BrowserStoreButton["store"], string> = {
    chrome: "chromewebstore.google.com",
    firefox: "addons.mozilla.org"
};

/** An https link on exactly that store's host, or null. A typo hides the button; it never opens somewhere else. */
function storeUrl(store: BrowserStoreButton["store"], raw: string): string | null {
    const value = raw.trim();
    if (value === "") return null;
    let url: URL;
    try { url = new URL(value); } catch { return null; }
    return url.protocol === "https:" && url.hostname === STORE_HOSTS[store] ? value : null;
}

/** The store buttons to draw, in on-screen order. Empty: draw nothing. */
export function browserStoreButtons(urls: { chrome: string; firefox: string } = BROWSER_STORE_URLS): BrowserStoreButton[] {
    const buttons: BrowserStoreButton[] = [];
    const chrome = storeUrl("chrome", urls.chrome);
    if (chrome !== null) buttons.push({ store: "chrome", label: DONE_SCREEN_COPY.chrome, url: chrome });
    const firefox = storeUrl("firefox", urls.firefox);
    if (firefox !== null) buttons.push({ store: "firefox", label: DONE_SCREEN_COPY.firefox, url: firefox });
    return buttons;
}

/**
 * The line under the buttons: which browsers the Chrome Web Store add-on
 * runs in. Only while the Chrome button shows, so it never names a store
 * the screen does not offer. Null: draw no line.
 */
export function browserStoreNote(buttons: readonly BrowserStoreButton[] = browserStoreButtons()): string | null {
    return buttons.some(b => b.store === "chrome") ? DONE_SCREEN_COPY.chromeBrowsers : null;
}
