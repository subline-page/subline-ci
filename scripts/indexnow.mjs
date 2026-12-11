#!/usr/bin/env node
/**
 * Tell search engines (Bing, Yandex, Seznam, Naver; not Google) which pages
 * of subline.page changed, through IndexNow (https://www.indexnow.org).
 *
 *   node scripts/indexnow.mjs [--wait] <path> ...
 *
 * Each <path> is a file as published on gh-pages ("index.html",
 * "how-to-x/index.html", "sitemap.xml"); only pages count, and each becomes
 * its address ("https://subline.page/how-to-x/"). The site deploy passes the
 * paths its gh-pages commit changed.
 *
 * The key is public by design: IndexNow proves the site is ours by fetching
 * https://subline.page/<key>.txt, which scripts/buildSite.mjs writes. With
 * --wait, the script first waits (up to about 3 minutes) until GitHub Pages
 * serves the key file and every changed page, so the engines never fetch a
 * page that is not live yet.
 *
 * A failed ping is a warning, never a failed deploy: it always exits 0, and
 * it logs the HTTP status and what it means. Google reads the sitemap
 * instead; nothing here is needed for it.
 */

import { fileURLToPath } from "node:url";

export const INDEXNOW_KEY = "374007c025731ccf9ba3ce6f7d648c8a";
export const KEY_FILE = `${INDEXNOW_KEY}.txt`;
export const SITE_HOST = "subline.page";
export const SITE = `https://${SITE_HOST}/`;
export const ENDPOINT = "https://api.indexnow.org/indexnow";
/** IndexNow takes at most 10,000 addresses a request. */
const MAX_URLS = 10_000;

/** The addresses of the changed pages, in order, without repeats. Anything not a page (images, the sitemap) is left out. */
export function urlsFor(paths) {
    const out = [];
    for (const raw of paths) {
        const p = String(raw).trim().replace(/^\.?\/+/, "");
        if (p !== "index.html" && !/^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*\/index\.html$/.test(p)) continue;
        const url = SITE + p.replace(/index\.html$/, "");
        if (!out.includes(url)) out.push(url);
    }
    return out.slice(0, MAX_URLS);
}

/** The request body IndexNow expects. */
export function payload(urls) {
    return { host: SITE_HOST, key: INDEXNOW_KEY, keyLocation: SITE + KEY_FILE, urlList: urls };
}

/** What an IndexNow status means, for the log. */
export function statusMeaning(status) {
    if (status === 200 || status === 202) return "OK: the addresses were received";
    if (status === 400) return "bad request: the body was not valid";
    if (status === 403) return "key problem: the key file was not found or does not match";
    if (status === 422) return "key problem: an address is not on the key's site";
    if (status === 429) return "rate limited: too many requests; nothing resends this ping by itself";
    return `unexpected answer ${status}`;
}

/**
 * Wait until every address answers 200, checking every 10 s for up to
 * `limitMs`. Returns the addresses still not live (empty when all are).
 */
export async function waitLive(urls, deps) {
    let pending = [...urls];
    const start = deps.now();
    for (;;) {
        const still = [];
        for (const u of pending) {
            let ok = false;
            try { ok = (await deps.fetch(u, { method: "GET", redirect: "follow", cache: "no-store" })).status === 200; } catch { ok = false; }
            if (!ok) still.push(u);
        }
        pending = still;
        if (pending.length === 0 || deps.now() - start >= deps.limitMs) return pending;
        await deps.sleep(10_000);
    }
}

/** Send one ping. Never throws; returns {ok, status, message}. */
export async function ping(urls, deps) {
    if (urls.length === 0) return { ok: true, status: 0, message: "no changed pages: nothing to send" };
    let res;
    try {
        res = await deps.fetch(ENDPOINT, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify(payload(urls))
        });
    } catch (error) {
        return { ok: false, status: 0, message: `request failed: ${String(error?.message ?? error).slice(0, 200)}` };
    }
    return { ok: res.status === 200 || res.status === 202, status: res.status, message: statusMeaning(res.status) };
}

/** The command: its log lines go to deps.log. Never throws for a page or a ping that fails. */
export async function run(argv, deps) {
    const wait = argv.includes("--wait");
    let urls = urlsFor(argv.filter(a => a !== "--wait"));
    if (urls.length === 0) {
        deps.log("IndexNow: no changed pages, nothing sent.");
        return;
    }
    if (wait) {
        const notLive = await waitLive([SITE + KEY_FILE, ...urls], deps);
        // Nothing resends a ping by itself: a later run pings only the pages
        // it changes. So ping every page that is live, and name the rest.
        const resend = "Nothing resends them by itself: once they answer, run node scripts/indexnow.mjs with their paths.";
        if (notLive.includes(SITE + KEY_FILE)) {
            deps.log(`::warning title=IndexNow not sent::After 3 minutes the key file still did not answer 200, so no address was sent: ${urls.join(", ")}. ${resend}`);
            return;
        }
        if (notLive.length > 0) {
            deps.log(`::warning title=IndexNow::After 3 minutes these still did not answer 200 and were left out: ${notLive.join(", ")}. ${resend}`);
            urls = urls.filter(u => !notLive.includes(u));
            if (urls.length === 0) return;
        }
    }
    const r = await ping(urls, deps);
    const line = `IndexNow: ${urls.length} address(es), HTTP ${r.status}: ${r.message}.`;
    deps.log(r.ok ? line : `::warning title=IndexNow::${line}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    run(process.argv.slice(2), {
        fetch: (u, o) => fetch(u, { ...o, signal: AbortSignal.timeout(20_000) }),
        now: () => Date.now(),
        sleep: ms => new Promise(r => setTimeout(r, ms)),
        limitMs: 180_000,
        log: line => console.log(line)
    }).catch(error => {
        console.log(`::warning title=IndexNow::the ping script failed: ${String(error?.message ?? error).slice(0, 200)}`);
    });
}
