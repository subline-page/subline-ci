/**
 * The browser add-on's store pages, for the site's "Add to Chrome" and
 * "Add to Firefox" buttons (linking spec 2026-10-13, Site; 0.2.8 spec,
 * Browser add-on 6). SET THEM HERE AND NOWHERE ELSE on the site; the
 * installer's last screen has the same two links in
 * installer/src/app/doneScreen.ts (BROWSER_STORE_URLS), and a test keeps the
 * two equal: change both.
 *
 * An empty string means that store has no page yet: its button is left out
 * of the built page. Both stay empty until the add-on is published (linking
 * spec decision 9 and 0.2.8 spec decision 1: it ships only if it is as good
 * as desktop).
 */

export const STORE_URLS = Object.freeze({ chrome: "https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa", firefox: "" });

/** The only host each store's link may point at. */
const STORE_HOSTS = { chrome: "chromewebstore.google.com", firefox: "addons.mozilla.org" };

/**
 * The design's link for one store, exactly. design/site/hero ships both,
 * hidden, in the "Also for Windows · Intel Mac · Chrome" line under the
 * download button; the build fills or removes them.
 */
const buttonRe = store => new RegExp(`<span data-store="${store}" hidden> · <a href="#">[^<]*</a></span>`);

/** Why a store link cannot be used, or null when it can (or is empty). */
function problem(store, raw) {
    const value = String(raw ?? "").trim();
    if (value === "") return null;
    let url;
    try { url = new URL(value); } catch { return `the ${store} store link is not a web address: ${value}`; }
    if (url.protocol !== "https:" || url.hostname !== STORE_HOSTS[store]) {
        return `the ${store} store link must be https on ${STORE_HOSTS[store]}: ${value}`;
    }
    return null;
}

/**
 * The page with each store's button shown (a link is set) or removed (it is
 * empty). Throws, naming the store, on a link that is not https on that
 * store's own host, or on a design whose button is not the expected shape:
 * a build must stop rather than ship a wrong or dead button.
 */
export function withStoreLinks(html, urls = STORE_URLS) {
    let out = html;
    for (const store of ["chrome", "firefox"]) {
        const bad = problem(store, urls[store]);
        if (bad !== null) throw new Error(`Bad store link: ${bad}`);
        const re = buttonRe(store);
        if (!re.test(out)) throw new Error(`design/site/hero has no hidden ${store} store button of the expected shape`);
        const url = String(urls[store] ?? "").trim();
        out = out.replace(re, whole => url === ""
            ? ""
            : whole.replace(" hidden>", ">").replace('<a href="#">', `<a href="${url}">`));
    }
    return out;
}
