/**
 * The website (site/index.html, built by scripts/buildSite.mjs from design/).
 *
 * Two things matter after checkout, and both are tested on the SHIPPED text:
 *  - the return from Dodo shows the thanks view, with the license key when Dodo
 *    appended one (the parser in design/site/thanks/thanks.js is inlined into
 *    the page verbatim, so the file run here is the code that ships);
 *  - the site sells nothing (0.2.8): all buying happens inside Discord, and no
 *    page links to the old /buy page.
 * No browser is launched: the page is read as text.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BROWSER_STORE_URLS } from "../src/app/doneScreen";
import { STORE_URLS, withStoreLinks } from "../../scripts/storeLinks.mjs";
import { shCode } from "./scriptCode";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/**
 * Whether a publish script copies the whole of site/ through the shared
 * mirror (scripts/siteMirror.sh), which deletes what site/ no longer has and
 * keeps CNAME and .nojekyll. Read without comments.
 */
function publishesWholeSite(script: string): boolean {
    const publish = shCode(readFileSync(join(ROOT, "scripts", script), "utf8"));
    const mirror = shCode(readFileSync(join(ROOT, "scripts", "siteMirror.sh"), "utf8"));
    return publish.includes('. "$DEV/scripts/siteMirror.sh"') && publish.includes('mirror_site "$DEV" "$PUB"')
        && mirror.includes('rsync -a --delete --exclude .git --exclude CNAME --exclude .nojekyll --exclude vercel.json --exclude .DS_Store "$dev/site/" "$pub/"')
        && mirror.includes("printf 'subline.page\\n' > \"$pub/CNAME\"; : > \"$pub/.nojekyll\"");
}
const THANKS_JS = readFileSync(join(ROOT, "design", "site", "thanks", "thanks.js"), "utf8");
const PING_JS = readFileSync(join(ROOT, "design", "site", "hero", "ping.js"), "utf8");
const PAGE = readFileSync(join(ROOT, "site", "index.html"), "utf8");
const PRIVACY = readFileSync(join(ROOT, "site", "privacy", "index.html"), "utf8");
const BUILD_SITE = join(ROOT, "scripts", "buildSite.mjs");
const PLACEHOLDER = "pdt_AUTOMATIC_PENDING";
/** The design source still has the placeholder Automatic product id. */
const PLACEHOLDER_IN_DESIGN = readFileSync(join(ROOT, "design", "site", "pricing", "index.html"), "utf8").includes(PLACEHOLDER);

type Return = { state: "ok" | "pending" | "failed"; keys: string[]; fromDiscord: boolean; fromInstaller: boolean; fallbackKeys?: string[] } | null;
const parse = new Function(`${THANKS_JS}\nreturn parseCheckoutReturn;`)() as (search: string, hash: string) => Return;
/** The address the page keeps after reading a return (thanks.js), looked up on use. */
const cleaned = (ret: NonNullable<Return>): string =>
    (new Function(`${THANKS_JS}\nreturn cleanedReturnSearch;`)() as (r: NonNullable<Return>) => string)(ret);

type Purchase = { param: "payment_id" | "subscription_id"; id: string } | null;
const { purchaseOf, watchPurchase } = new Function(`${THANKS_JS}\nreturn { purchaseOf: purchaseOf, watchPurchase: watchPurchase };`)() as {
    purchaseOf: (search: string) => Purchase;
    watchPurchase: (base: string, purchase: NonNullable<Purchase>, deps: any, done: (how: string) => void) => void;
};

/** The page's thanks script, cut from the SHIPPED page. */
function thanksIife(): string {
    const script = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"));
    const start = script.indexOf("(function () {\n    var ret = parseCheckoutReturn");
    expect(start).toBeGreaterThanOrEqual(0);
    return script.slice(start, script.indexOf("})();", start) + 5);
}

const VIEWS = ["ok", "pending", "failed", "discord", "discord-pending", "installer", "installer-pending", "keys", "key", "fallback"];

/**
 * Run the shipped thanks script against a fake page. The status check is
 * replaced by a stub: `finish(how)` plays the relay's answer.
 */
function runThanks(search: string, opts: { noFetch?: boolean } = {}) {
    const mk = (hidden = true): any => ({
        hidden, textContent: "", attrs: {} as Record<string, string>,
        setAttribute(k: string, v: string) { this.attrs[k] = v; },
        parentNode: { insertBefore() {} }, addEventListener() {}
    });
    const nodes: Record<string, any> = {};
    for (const n of VIEWS) nodes[n] = [mk()];
    nodes["site-only"] = [mk(false), mk(false), mk(false)];
    nodes.email = [mk(), mk()];
    nodes.timeout = [mk()];
    const codeNode = { textContent: "" };
    nodes.key[0].querySelector = (sel: string) => sel === "[data-thanks-code]" ? codeNode : { addEventListener() {} };
    const fbNodes: Record<string, any> = {
        "[data-thanks-fallback-discord]": { hidden: false }, "[data-thanks-fallback-installer]": { hidden: true },
        "[data-thanks-fallback-code]": { textContent: "" }, "[data-thanks-fallback-copy]": { addEventListener() {} }
    };
    nodes.fallback[0].querySelector = (sel: string) => fbNodes[sel] ?? null;
    const name = (sel: string) => sel.slice("[data-thanks-".length, -1);
    const section = {
        hidden: true,
        querySelector: (sel: string) => nodes[name(sel)]?.[0] ?? null,
        querySelectorAll: (sel: string) => nodes[name(sel)] ?? []
    };
    const others = [{ hidden: false }, { hidden: false }, { hidden: false }];
    const doc = {
        getElementById: (id: string) => id === "thanks" ? section : null,
        querySelectorAll: (sel: string) => sel === "body > section" ? [section, ...others] : []
    };
    const loc = { search, hash: "", pathname: "/" };
    let replaced = "";
    const hist = { replaceState: (_a: unknown, _b: string, url: string) => { replaced = url; loc.search = url.slice(1, url.indexOf("#")); } };
    let watched: { base: string; purchase: NonNullable<Purchase>; done: (how: string) => void } | null = null;
    const watch = (base: string, purchase: NonNullable<Purchase>, _deps: unknown, done: (how: string) => void) => { watched = { base, purchase, done }; };
    new Function("location", "document", "history", "parseCheckoutReturn", "cleanedReturnSearch", "copyText", "purchaseOf", "watchPurchase", "STATUS_URL", "fetch", "setTimeout", thanksIife())(
        loc, doc, hist, parse, cleaned, () => {}, purchaseOf, watch, "https://relay.test/v1/purchase-status",
        opts.noFetch ? undefined : () => Promise.reject(new Error("unused")), () => 0
    );
    const visible = (n: string): number => nodes[n].filter((x: any) => !x.hidden).length;
    return {
        get result() {
            const shown = VIEWS.filter(n => !nodes[n][0].hidden && n !== "key");
            return {
                shown, code: codeNode.textContent, replaced,
                fallbackCode: nodes.fallback[0].hidden ? "" : fbNodes["[data-thanks-fallback-code]"].textContent,
                fallbackLine: nodes.fallback[0].hidden ? null : fbNodes["[data-thanks-fallback-discord]"].hidden ? "installer" : "discord"
            };
        },
        get watched() { return watched; },
        visible, nodes, others, section,
        finish(how: string) { expect(watched).not.toBeNull(); watched!.done(how); }
    };
}

/** A fake clock for watchPurchase: timers run in time order, promises settle between them. */
function fakeClock() {
    let now = 0;
    const timers: { at: number; fn: () => void }[] = [];
    return {
        deps(fetch: (url: string) => Promise<any>) {
            return { fetch, now: () => now, setTimeout: (fn: () => void, ms: number) => { timers.push({ at: now + ms, fn }); } };
        },
        get now() { return now; },
        async runUntil(stop: () => boolean, limitMs = 10 * 60_000) {
            for (let i = 0; i < 50; i++) await Promise.resolve();
            while (!stop() && timers.length > 0) {
                timers.sort((a, b) => a.at - b.at);
                const t = timers.shift()!;
                if (t.at > limitMs) break;
                now = t.at;
                t.fn();
                for (let i = 0; i < 50; i++) await Promise.resolve();
            }
        }
    };
}
const reply = (status: number, body: unknown) => Promise.resolve({
    status, ok: status >= 200 && status < 300,
    json: () => typeof body === "string" ? Promise.reject(new SyntaxError("not json")) : Promise.resolve(body)
});

function section(id: string): string {
    const start = PAGE.indexOf(`<section id="${id}"`);
    expect(start, id).toBeGreaterThanOrEqual(0);
    return PAGE.slice(start, PAGE.indexOf("</section>", start));
}

describe("the checkout return", () => {
    it("is not a return on a plain visit", () => {
        expect(parse("", "")).toBeNull();
        expect(parse("?status=succeeded", "")).toBeNull();
        expect(parse("?payment_id=pay_1", "")).toBeNull();
        expect(parse("?utm_source=x", "#pricing")).toBeNull();
    });

    it("shows the key Dodo appended to a subscription return", () => {
        expect(parse("?subscription_id=sub_1&status=active&license_key=LK-001&email=a%40b.c", ""))
            .toEqual({ state: "ok", keys: ["LK-001"], fromDiscord: false, fromInstaller: false });
    });

    it("shows every key when there are several, in order, without repeats", () => {
        expect(parse("?payment_id=pay_1&status=succeeded&license_key=LK-001,LK-002,LK-001", ""))
            .toEqual({ state: "ok", keys: ["LK-001", "LK-002"], fromDiscord: false, fromInstaller: false });
    });

    it("thanks without a key when the product issued none", () => {
        expect(parse("?payment_id=pay_1&status=succeeded", "")).toEqual({ state: "ok", keys: [], fromDiscord: false, fromInstaller: false });
    });

    it("says plainly when the payment failed, and shows no key", () => {
        expect(parse("?payment_id=pay_1&status=failed&license_key=LK-001", "")).toEqual({ state: "failed", keys: [], fromDiscord: false, fromInstaller: false });
        expect(parse("?subscription_id=sub_1&status=cancelled", "")?.state).toBe("failed");
    });

    it("treats an unknown status as still processing, never as failed or paid", () => {
        expect(parse("?payment_id=pay_1&status=processing", "")?.state).toBe("pending");
        expect(parse("?payment_id=pay_1&status=something_new", "")?.state).toBe("pending");
    });

    it("puts only key-shaped text on the page", () => {
        expect(parse("?payment_id=p&status=succeeded&license_key=%3Cimg%20src%3Dx%3E,ok-key-1", "")?.keys)
            .toEqual(["ok-key-1"]);
    });

    it("opens on a bare #thanks with no key, and never claims the payment went through", () => {
        expect(parse("", "#thanks")).toEqual({ state: "pending", keys: [], fromDiscord: false, fromInstaller: false });
    });

    it("a checkout from Discord says go back to Discord; its key is only a collapsed fallback", () => {
        expect(parse("?from=discord&subscription_id=sub_1&status=active&license_key=LK-001", ""))
            .toEqual({ state: "ok", keys: [], fromDiscord: true, fromInstaller: false, fallbackKeys: ["LK-001"] });
        // A failed payment offers no key at all.
        expect(parse("?from=discord&payment_id=pay_1&status=failed&license_key=LK-001", ""))
            .toEqual({ state: "failed", keys: [], fromDiscord: true, fromInstaller: false });
        expect(parse("?from=discord&payment_id=pay_1&status=succeeded", "")).toEqual({ state: "ok", keys: [], fromDiscord: true, fromInstaller: false });
    });

    it("a pending checkout from Discord says it is being confirmed", () => {
        expect(parse("?from=discord&subscription_id=sub_1&status=pending", "")).toEqual({ state: "pending", keys: [], fromDiscord: true, fromInstaller: false });
        expect(parse("?from=discord&payment_id=pay_1&status=processing", "")?.state).toBe("pending");
    });

    it("a failed checkout from Discord still says it failed", () => {
        expect(parse("?from=discord&payment_id=pay_1&status=failed", "")).toEqual({ state: "failed", keys: [], fromDiscord: true, fromInstaller: false });
    });

    it("a bare from=discord or from=installer with no outcome keeps its own view, but only says it is being confirmed", () => {
        expect(parse("?from=discord", "")).toEqual({ state: "pending", keys: [], fromDiscord: true, fromInstaller: false });
        expect(parse("?from=discord", "#thanks")).toEqual({ state: "pending", keys: [], fromDiscord: true, fromInstaller: false });
        expect(parse("?from=discord&payment_id=pay_1", "")).toEqual({ state: "pending", keys: [], fromDiscord: true, fromInstaller: false });
        expect(parse("?from=installer", "#thanks")).toEqual({ state: "pending", keys: [], fromDiscord: false, fromInstaller: true });
    });

    it("reads the outcome the page kept in a cleaned address, with or without #thanks", () => {
        expect(parse("?result=failed", "#thanks")?.state).toBe("failed");
        expect(parse("?result=failed", "")).toEqual({ state: "failed", keys: [], fromDiscord: false, fromInstaller: false });
        expect(parse("?from=discord&result=pending", "")).toEqual({ state: "pending", keys: [], fromDiscord: true, fromInstaller: false });
        expect(parse("?from=installer&result=ok", "#thanks")).toEqual({ state: "ok", keys: [], fromDiscord: false, fromInstaller: true });
        // Only the three outcomes; anything else is not a claim of success.
        expect(parse("?result=paid", "#thanks")?.state).toBe("pending");
        expect(parse("?result=paid", "")).toBeNull();
        // A cleaned address never carries a key, even a crafted one.
        expect(parse("?result=ok&license_key=LK-001", "#thanks")?.keys).toEqual([]);
    });

    it("a refresh after the clean-up shows the same outcome, for every return", () => {
        for (const from of ["", "from=discord&", "from=installer&"]) {
            for (const status of ["failed", "cancelled", "processing", "pending", "succeeded", "active"]) {
                const first = parse(`?${from}payment_id=pay_1&status=${status}&license_key=LK-001`, "");
                expect(first, `${from}${status}`).not.toBeNull();
                const again = parse(cleaned(first!), "#thanks");
                expect(again?.state, `${from}${status}`).toBe(first!.state);
                expect(again?.fromDiscord).toBe(first!.fromDiscord);
                expect(again?.fromInstaller).toBe(first!.fromInstaller);
                // No key or Dodo id survives in the address.
                expect(cleaned(first!)).not.toMatch(/LK-001|pay_1|license_key|payment_id/);
            }
        }
    });

    it("an unrelated from= value is not a Discord return", () => {
        expect(parse("?from=twitter", "")).toBeNull();
        expect(parse("?from=installer&subscription_id=sub_1&status=active&license_key=LK-001", ""))
            .toEqual({ state: "ok", keys: [], fromDiscord: false, fromInstaller: true, fallbackKeys: ["LK-001"] });
        expect(parse("?from=installer", "")).toEqual({ state: "pending", keys: [], fromDiscord: false, fromInstaller: true });
        expect(parse("?from=twitter&payment_id=pay_1&status=succeeded&license_key=LK-001", ""))
            .toEqual({ state: "ok", keys: ["LK-001"], fromDiscord: false, fromInstaller: false });
    });
});

describe("the built page", () => {
    it("inlines the tested parser verbatim", () => {
        const body = THANKS_JS.slice(THANKS_JS.indexOf("function parseCheckoutReturn"));
        const shipped = PAGE.replace(/\n {2}/g, "\n");
        expect(shipped).toContain(body.trim());
    });

    it("ships the thanks view hidden, first on the page, with a Copy button and downloads", () => {
        expect(PAGE).toContain('<section id="thanks" hidden>');
        expect(PAGE.indexOf('<section id="thanks"')).toBeLessThan(PAGE.indexOf('<section id="hero"'));
        const thanks = section("thanks");
        expect(thanks).toContain("data-thanks-copy");
        expect(thanks).toContain("Bought from Discord? It's already on.");
        expect(thanks).toContain('data-dl="mac"');
        expect(thanks).toContain('data-dl="win"');
    });

    it("has a Discord view with only its title and one line, and a Discord pending view", () => {
        const thanks = section("thanks");
        const block = (attr: string) => {
            const start = thanks.indexOf(`<div ${attr} hidden>`);
            expect(start, attr).toBeGreaterThanOrEqual(0);
            return thanks.slice(start, thanks.indexOf("</div>", start));
        };
        const discord = block("data-thanks-discord");
        expect(discord).toContain("<h2 class=\"sec\">You're all set.</h2>");
        expect(discord).toContain("<p class=\"lead\">Go back to Discord. Subline is already on.</p>");
        // The email line ships hidden: the page shows it only after a one-time purchase (S3).
        expect(discord).toContain("<p class=\"fine\" data-thanks-email hidden>Your code is also in your email from Dodo Payments.</p>");
        expect(discord.match(/<p /g)).toHaveLength(3); // the kicker, the one line, the email line
        expect(discord).not.toMatch(/data-dl|data-thanks-code|data-thanks-copy/);
        const pending = block("data-thanks-discord-pending");
        expect(pending.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "))
            .toContain("Payment is being confirmed. Subline switches on in Discord by itself, usually within a few minutes.");
        expect(pending).toContain("<p class=\"fine\" data-thanks-email hidden>Your code is also in your email from Dodo Payments.</p>");
        expect(pending).toContain("<p class=\"lead\" data-thanks-timeout hidden>Check Subline → Settings in Discord. It shows your plan.</p>");
    });

    it("shows only the Discord view on a Discord return, and only the code view on a site return", () => {
        const run = (search: string) => runThanks(search).result;
        const d = run("?from=discord&subscription_id=sub_1&status=active&license_key=LK-001");
        expect(d.shown).toEqual(["discord", "fallback"]);
        expect(d.code).toBe("");
        // The key only in the collapsed fallback, with the Discord sentence.
        expect(d.fallbackCode).toBe("LK-001");
        expect(d.fallbackLine).toBe("discord");
        // No key in the address: no fallback.
        expect(run("?from=discord&subscription_id=sub_1&status=active").shown).toEqual(["discord"]);
        expect(d.replaced).toBe("/?from=discord&result=ok#thanks");
        expect(run("?from=discord&subscription_id=sub_1&status=pending").shown).toEqual(["discord-pending"]);
        const s = run("?subscription_id=sub_1&status=active&license_key=LK-001");
        expect(s.shown).toEqual(["ok", "keys"]);
        expect(s.code).toBe("LK-001");
        expect(s.replaced).toBe("/?result=ok#thanks");
        // A refresh after the clean-up: the Discord view again, in its ok state.
        expect(run(d.replaced.slice(1, d.replaced.indexOf("#"))).shown).toEqual(["discord"]);
        // A checkout started in the installer says to go back to it, never the code.
        const i = run("?from=installer&payment_id=pay_1&status=succeeded&license_key=LK-001");
        expect(i.shown).toEqual(["installer", "fallback"]);
        expect(i.code).toBe("");
        expect(i.fallbackCode).toBe("LK-001");
        expect(i.fallbackLine).toBe("installer");
        expect(i.replaced).toBe("/?from=installer&result=ok#thanks");
        expect(run("?from=installer&payment_id=pay_1&status=processing").shown).toEqual(["installer-pending"]);
        expect(run("?from=installer").shown).toEqual(["installer-pending"]);
        // A failed or pending return, then a refresh: never "You're all set".
        for (const [search, view] of [
            ["?payment_id=pay_1&status=failed", "failed"], ["?payment_id=pay_1&status=processing", "pending"],
            ["?from=discord&payment_id=pay_1&status=failed", "failed"], ["?from=discord&payment_id=pay_1&status=processing", "discord-pending"],
            ["?from=installer&payment_id=pay_1&status=cancelled", "failed"], ["?from=installer&payment_id=pay_1&status=processing", "installer-pending"]
        ] as const) {
            const first = run(search);
            expect(first.shown, search).toEqual([view]);
            expect(first.replaced, search).toMatch(/result=(failed|pending)#thanks$/);
            const refreshed = run(first.replaced.slice(1, first.replaced.indexOf("#")));
            expect(refreshed.shown, search).toEqual([view]);
        }
    });

    it("has an installer view that says to go back to the installer, and its pending view", () => {
        const thanks = section("thanks");
        const block = (attr: string) => {
            const start = thanks.indexOf(`<div ${attr} hidden>`);
            expect(start, attr).toBeGreaterThanOrEqual(0);
            return thanks.slice(start, thanks.indexOf("</div>", start));
        };
        const installer = block("data-thanks-installer");
        expect(installer).toContain("<h2 class=\"sec\">You're all set.</h2>");
        expect(installer).toContain("<p class=\"lead\">Go back to the Subline installer. It carries on by itself.</p>");
        expect(installer).toContain("<p class=\"fine\">Your code is also in your email from Dodo Payments.</p>");
        expect(installer).not.toMatch(/data-dl|data-thanks-code|data-thanks-copy/);
        const pending = block("data-thanks-installer-pending");
        expect(pending.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "))
            .toContain("Payment is being confirmed. The Subline installer carries on by itself, usually within a few minutes.");
    });

    it("drops the key from the address bar once it is read, and never sends it", () => {
        expect(PAGE).toContain('history.replaceState(null, "", location.pathname + keep + "#thanks")');
        expect(PAGE).toContain("var keep = cleanedReturnSearch(ret);");
        const script = PAGE.slice(PAGE.lastIndexOf("<script>"));
        // Four network calls only: the GitHub release lookup, the relay's
        // purchase check, which is sent the payment or subscription id and
        // nothing else, the funnel pings (see "the site's pings" below; the
        // heard answer is one of them) and the Try box (see siteTry.test.ts),
        // which sends only what was typed.
        expect(script.match(/\bfetch\(/g)).toHaveLength(6); // GitHub, watchPurchase's deps.fetch, the page's wrapper, the ping's fallback, the heard answer's wrapper (sendPing), the Try box's wrapper
        expect(script).toContain('fetch("https://api.github.com/repos/"');
        expect(script).toContain('var STATUS_URL = "https://relay.subline.page/v1/purchase-status";');
        expect(script).toContain('var url = base + "?" + purchase.param + "=" + encodeURIComponent(purchase.id);');
        expect(script).toContain("return fetch(url, opts);");
    });

    it("has a page script that parses", () => {
        const script = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"));
        expect(() => new Function(script)).not.toThrow();
    });

    // 0.2.9 is AI only (spec decisions 1 and 4): one AI card. 7 days of AI
    // from the first translation, then $1.99 a month or $9.99 a year.
    // Automatic ($4.99, once) and the ≈ Google line are gone.
    it("shows one AI plan, with no buttons: the download at the top is the one button", () => {
        const pricing = section("pricing");
        expect(pricing).not.toMatch(/class="btn/);
        expect(pricing.match(/class="panel plan"/g)).toHaveLength(1);
        const text = pricing.replace(/<span class="gl-inline">(.*?)<\/span>/g, "$1").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        // 2026-10-26 (owner: minimal copy): one line that forks after 7 days.
        expect(text).toContain("Start with 7 days of AI.");
        expect(text).toContain("Starts with your first translation.");
        expect(text).toContain("Once per Discord account, 30+ days old.");
        expect(text).toContain("Then $1.99 a month or $9.99 a year");
        expect(text).toContain("No plan? 5 ⚡ a day.");
        expect(text).not.toMatch(/\bfree\b|\btrial\b|Automatic|\$4\.99|Pay once|≈|Google/i);
    });

    // What the old card said in sentences, the home page now shows in
    // pictures (#compare and #tiles).
    it("shows every surface Subline translates, and what it leaves alone, in the pictures' captions", () => {
        const plain = (id: string) => section(id).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        const compare = plain("compare");
        expect(compare).toContain("Without Subline");
        expect(compare).toContain("With Subline");
        expect(compare).toContain("Your language: no line");
        expect(compare).toContain("Hinglish");
        // 2026-10-26 (owner: minimal copy): titles only; the pictures show the rest.
        const tiles = plain("tiles");
        for (const t of ["Profiles", "Threads and rules", "Gets the slang", "Press ⚡ on any message"]) expect(tiles).toContain(t);
        // Every picture is one image to a screen reader, with words for it.
        for (const id of ["compare", "tiles"]) {
            const imgs = section(id).match(/role="img" aria-label="[^"]+"/g) ?? [];
            expect(imgs.length, id).toBeGreaterThanOrEqual(2);
        }
        for (const id of ["compare", "tiles"]) expect(section(id)).not.toMatch(/class="btn|≈|\bGoogle\b|Automatic/);
    });

    it("says the price beside the download: 7 days of AI, then $1.99 a month", () => {
        const hero = section("hero");
        expect(hero).toContain('<span class="fine">7 days of AI included, then $1.99 a month</span>');
        expect(hero).not.toMatch(/\$4\.99|≈|Google/);
    });

    it("names no ≈ line, Google translation, Automatic or $4.99 anywhere on the home page (0.2.9)", () => {
        const visible = PAGE
            .replace(/<script[\s\S]*?<\/script>/g, " ")
            .replace(/<style[\s\S]*?<\/style>/g, " ")
            .replace(/<!--[\s\S]*?-->/g, " ");
        const home = visible.slice(visible.indexOf('<section id="hero"'));
        expect(home).not.toMatch(/≈|\$4\.99|\bGoogle\b|\bAutomatic\b/);
        // The demo's own script too: its captions are visible text.
        expect(PAGE.slice(PAGE.indexOf("function sublineDemo"))).not.toMatch(/≈|Google|Automatic|Add AI/);
    });

    it("has exactly one filled button on the home page: the download", () => {
        const home = PAGE.slice(PAGE.indexOf('<section id="hero"'));
        const filled = home.match(/<a [^>]*class="btn btn-primary"[^>]*>/g) ?? [];
        expect(filled).toEqual(['<a class="btn btn-primary" data-hero="primary" href="https://github.com/subline-page/subline/releases/latest">']);
    });

    it("keeps #downloads and #pricing, which released apps link to", () => {
        // src/userplugins/vcTranslate/appNotice.ts and freePlan.ts open these.
        expect(PAGE).toContain('<div class="cta" id="downloads">');
        expect(PAGE).toContain('<section id="pricing">');
    });

    it("tells Windows visitors about the first-run warning, with the real button names, only on Windows", () => {
        expect(PAGE).toContain('<p class="fine" data-hero="win-note" hidden>Windows warns the first time, because Subline isn\'t signed for Windows yet. '
            + "Choose <b>Keep</b>, then <b>More info</b>, then <b>Run anyway</b>.</p>");
        expect(PAGE).toContain('heroLine("win-note");');
    });

    it("links privacy and support from the footer, and no repo", () => {
        const foot = section("footer");
        for (const link of ['<a href="privacy/">Privacy</a>', '<a href="mailto:support@subline.page">support@subline.page</a>',
            ]) expect(foot).toContain(link);
        expect(foot).not.toContain("github.com");
    });

    it("never links the AI plans to Dodo: AI is added from inside Discord", () => {
        expect(PAGE).not.toContain("pdt_0No1xmbcAqHdYAvt1RNPR");
        expect(PAGE).not.toContain("pdt_0No1yAve1ozdxryVGZvf6");
    });

    it("never ships the placeholder Automatic product id", () => {
        expect(PAGE).not.toContain(PLACEHOLDER);
    });

    it("refuses to build the site with the placeholder unless SUBLINE_ALLOW_PLACEHOLDER=1", () => {
        if (!PLACEHOLDER_IN_DESIGN) return;
        const env = { ...process.env };
        delete env.SUBLINE_ALLOW_PLACEHOLDER;
        // --check writes nothing, so running it here is safe.
        const refused = spawnSync(process.execPath, [BUILD_SITE, "--check"], { env, encoding: "utf8" });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("placeholder Automatic product id");
        expect(refused.stderr).toContain("SUBLINE_ALLOW_PLACEHOLDER=1");
        const allowed = spawnSync(process.execPath, [BUILD_SITE, "--check"], { env: { ...env, SUBLINE_ALLOW_PLACEHOLDER: "1" }, encoding: "utf8" });
        expect(allowed.status).toBe(0);
    });

    it("never says free or trial anywhere a visitor can read", () => {
        // Visible text only: scripts, styles, comments and tags are stripped
        // (a CSS class or a code comment is not something a visitor reads).
        const visible = PAGE
            .replace(/<script[\s\S]*?<\/script>/g, " ")
            .replace(/<style[\s\S]*?<\/style>/g, " ")
            .replace(/<!--[\s\S]*?-->/g, " ")
            .replace(/<[^>]+>/g, " ");
        expect(visible).not.toMatch(/\b(free|trial)\b/i);
        // 0.2.9 (owner, 2026-10-25): a new account gets 7 days of AI, not 3.
        expect(visible).not.toMatch(/\b3 days of AI\b|\bthe 3 days\b/i);
        // Settings live in Discord's own Subline section, never "Plugins".
        expect(visible).not.toMatch(/Plugins|VcTranslate/);
    });

    it("has no em dashes", () => {
        expect(PAGE).not.toContain("—");
    });

});

describe("worst cases on the site", () => {

    it("gives Intel Mac buyers their link on the thanks view, only on a Mac", () => {
        const thanks = section("thanks");
        expect(thanks).toContain('<p class="fine" data-thanks-intel hidden>Intel Mac? <a data-dl="mac-intel" '
            + 'href="https://github.com/subline-page/subline/releases/latest">Get the Intel version.</a></p>');
    });

    it("puts the Windows download first and filled on the thanks view for a Windows buyer", () => {
        const script = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"));
        const start = script.indexOf("(function thanksDownloads() {");
        expect(start).toBeGreaterThanOrEqual(0);
        const iife = script.slice(start, script.indexOf("})();", start) + 5);
        const run = (os: string) => {
            const order: any[] = [];
            const btn = (name: string, cls: string) => {
                const classes = new Set(["btn", cls]);
                return { name, classes, classList: { replace(a: string, b: string) { if (classes.delete(a)) classes.add(b); } } };
            };
            const mac = btn("mac", "btn-primary"), win = btn("win", "btn-secondary");
            order.push(mac, win);
            const parent = { insertBefore(a: any, b: any) { order.splice(order.indexOf(a), 1); order.splice(order.indexOf(b), 0, a); } };
            Object.assign(mac, { parentNode: parent });
            Object.assign(win, { parentNode: parent });
            const intel = { hidden: true };
            const doc = {
                querySelector: (sel: string) => sel === '#thanks [data-dl="win"]' ? win
                    : sel === '#thanks [data-dl="mac"]' ? mac
                    : sel === "#thanks [data-thanks-intel]" ? intel : null
            };
            new Function("document", "os", iife)(doc, os);
            return { first: order[0].name, winPrimary: win.classes.has("btn-primary"), macPrimary: mac.classes.has("btn-primary"), intel: !intel.hidden };
        };
        expect(run("windows")).toEqual({ first: "win", winPrimary: true, macPrimary: false, intel: false });
        expect(run("mac")).toEqual({ first: "mac", winPrimary: false, macPrimary: true, intel: true });
        expect(run("unknown")).toEqual({ first: "mac", winPrimary: false, macPrimary: true, intel: false });
    });
});

describe("the purchase check after a pending return (S1)", () => {
    const BASE = "https://relay.test/v1/purchase-status";

    it("reads only an id-shaped payment or subscription id, the subscription first", () => {
        expect(purchaseOf("?payment_id=pay_1&status=processing")).toEqual({ param: "payment_id", id: "pay_1" });
        expect(purchaseOf("?subscription_id=sub_1&payment_id=pay_1")).toEqual({ param: "subscription_id", id: "sub_1" });
        expect(purchaseOf("?payment_id=%3Cscript%3E")).toBeNull();
        expect(purchaseOf("?result=pending")).toBeNull();
        expect(purchaseOf("")).toBeNull();
    });

    async function watch(answer: (n: number, url: string) => Promise<any>) {
        const clock = fakeClock();
        const urls: string[] = [];
        const outcomes: string[] = [];
        let doneAt = -1;
        let calls = 0;
        watchPurchase(BASE, { param: "payment_id", id: "pay_1" }, clock.deps((url: string) => { urls.push(url); return answer(++calls, url); }), how => { outcomes.push(how); doneAt = clock.now; });
        await clock.runUntil(() => false);
        return { outcomes, urls, at: doneAt };
    }

    it("switches to all set as soon as the relay says active, sending only the id", async () => {
        const r = await watch(n => reply(200, { state: n < 3 ? "pending" : "active" }));
        expect(r.outcomes).toEqual(["ok"]);
        expect(r.urls).toHaveLength(3);
        expect(new Set(r.urls)).toEqual(new Set([`${BASE}?payment_id=pay_1`]));
    });

    it("says failed when the relay says failed", async () => {
        expect((await watch(() => reply(200, { state: "failed" }))).outcomes).toEqual(["failed"]);
    });

    it("asks every 3 to 5 seconds and gives up after about 3 minutes, exactly once", async () => {
        const r = await watch(() => reply(200, { state: "unknown" }));
        expect(r.outcomes).toEqual(["timeout"]);
        const every = 180_000 / (r.urls.length - 1);
        expect(every).toBeGreaterThanOrEqual(3000);
        expect(every).toBeLessThanOrEqual(5000);
        expect(r.urls.length).toBeGreaterThan(30);
    });

    it("stops at once, with no error, on a relay without the endpoint", async () => {
        const r = await watch(() => reply(404, "Not Found"));
        expect(r.outcomes).toEqual(["timeout"]);
        expect(r.urls).toHaveLength(1);
    });

    it("gives up quietly after 3 blocked or offline requests in a row (CORS, DNS)", async () => {
        const r = await watch(() => Promise.reject(new TypeError("Failed to fetch")));
        expect(r.outcomes).toEqual(["timeout"]);
        expect(r.urls).toHaveLength(3);
        expect(r.at).toBeLessThan(15_000);
    });

    it("treats a reply that is not the expected JSON like a failed request", async () => {
        expect((await watch(() => reply(200, "<html>"))).outcomes).toEqual(["timeout"]);
        expect((await watch(() => reply(200, { nope: 1 }))).outcomes).toEqual(["timeout"]);
    });

    it("keeps asking through busy (429) and server errors, then still switches", async () => {
        const r = await watch(n => n <= 5 ? reply(n % 2 ? 429 : 503, "") : reply(200, { state: "active" }));
        expect(r.outcomes).toEqual(["ok"]);
    });

    it("never waits forever on a request that does not answer", async () => {
        const r = await watch(() => new Promise(() => {}));
        expect(r.outcomes).toEqual(["timeout"]);
        expect(r.at).toBeLessThanOrEqual(185_000);
    });

    it("never throws when fetch itself throws", async () => {
        const r = await watch(() => { throw new Error("blocked"); });
        expect(r.outcomes).toEqual(["timeout"]);
    });
});

describe("the thanks page on its own (S1 to S5)", () => {
    it("hides the home page under the thanks view (S2)", () => {
        const t = runThanks("?payment_id=pay_1&status=succeeded&license_key=LK-001");
        expect(t.section.hidden).toBe(false);
        expect(t.others.every(o => o.hidden)).toBe(true);
        // A plain visit leaves the home page alone.
        const plain = runThanks("");
        expect(plain.others.every(o => !o.hidden)).toBe(true);
    });

    it("a pending Discord return switches to all set when the relay says active, and keeps it on refresh", () => {
        const t = runThanks("?from=discord&payment_id=pay_1&status=processing");
        expect(t.result.shown).toEqual(["discord-pending"]);
        expect(t.watched?.base).toBe("https://relay.test/v1/purchase-status");
        expect(t.watched?.purchase).toEqual({ param: "payment_id", id: "pay_1" });
        t.finish("ok");
        expect(t.result.shown).toEqual(["discord"]);
        expect(t.result.replaced).toBe("/?from=discord&result=ok#thanks");
        expect(t.visible("timeout")).toBe(0);
    });

    it("a pending return the relay calls failed shows the failed view and no key", () => {
        const t = runThanks("?from=discord&payment_id=pay_1&status=processing&license_key=LK-001");
        expect(t.result.shown).toEqual(["discord-pending", "fallback"]);
        t.finish("failed");
        expect(t.result.shown).toEqual(["failed"]);
        expect(t.result.replaced).toBe("/?from=discord&result=failed#thanks");
    });

    it("says to check Subline → Settings when the relay never answers, or there is no id to ask about", () => {
        const t = runThanks("?from=discord&subscription_id=sub_1&status=pending");
        expect(t.visible("timeout")).toBe(0);
        t.finish("timeout");
        expect(t.result.shown).toEqual(["discord-pending"]);
        expect(t.visible("timeout")).toBe(1);
        // A refresh of a cleaned pending address has no id: say it straight away.
        expect(runThanks("?from=discord&result=pending").visible("timeout")).toBe(1);
        expect(runThanks("?from=discord&result=pending").watched).toBeNull();
        // No fetch in this browser: the same, with no error.
        expect(runThanks("?from=discord&payment_id=pay_1&status=processing", { noFetch: true }).visible("timeout")).toBe(1);
    });

    it("does not check a return that already says paid or failed", () => {
        expect(runThanks("?from=discord&payment_id=pay_1&status=succeeded").watched).toBeNull();
        expect(runThanks("?payment_id=pay_1&status=failed").watched).toBeNull();
    });

    it("says the code is in the email only after a one-time purchase, never after AI (S3)", () => {
        expect(runThanks("?from=discord&payment_id=pay_1&status=succeeded").visible("email")).toBe(2);
        expect(runThanks("?from=discord&subscription_id=sub_1&status=active").visible("email")).toBe(0);
        expect(runThanks("?from=discord&subscription_id=sub_1&payment_id=pay_1&status=active").visible("email")).toBe(0);
        // Unknown after a refresh: leave it out.
        expect(runThanks("?from=discord&result=ok").visible("email")).toBe(0);
    });

    it("reads an old ?from=buy return as a plain site return: the code, with no /buy view (0.2.8)", () => {
        expect(parse("?from=buy&payment_id=pay_1&status=succeeded&license_key=LK-001", ""))
            .toEqual({ state: "ok", keys: ["LK-001"], fromDiscord: false, fromInstaller: false });
        const t = runThanks("?from=buy&payment_id=pay_1&status=succeeded&license_key=LK-001");
        expect(t.result.shown).toEqual(["ok", "keys"]);
        expect(t.result.code).toBe("LK-001");
        expect(t.visible("site-only")).toBe(3);
        expect(t.result.replaced).toBe("/?result=ok#thanks");
        const failed = runThanks("?from=buy&payment_id=pay_1&status=failed");
        expect(failed.result.shown).toEqual(["failed"]);
    });

    it("has the copy in the shipped thanks view, with no buy-only lines and no way back to a site checkout", () => {
        const thanks = section("thanks");
        expect(thanks).not.toMatch(/data-thanks-buy|data-thanks-retry|I have a code|#pricing/);
        // A code is entered inside Discord now, never in the installer.
        expect(thanks).toContain('<p class="fine" data-thanks-site-only>Enter it in Discord, in <b>Subline → Settings</b> under <b>Enter a code</b>. It\'s in your receipt email too.</p>');
        expect(thanks).not.toContain("when the installer asks");
        expect(thanks).toContain('<p class="lead">Nothing was charged. Go back to Discord and try again.</p>');
        expect(thanks).toContain('<p class="fine">Using a VPN? Turn it off only while you pay. Discord can stay on.</p>');
        const script = PAGE.slice(PAGE.lastIndexOf("<script>"));
        expect(script).not.toMatch(/buy-only|buy-nokey|fromBuy|"buy\/"/);
    });
});

describe("the address and contact (S6, S7)", () => {
    it("points canonical and og:url at subline.page", () => {
        expect(PAGE).toContain('<link rel="canonical" href="https://subline.page/">');
        expect(PAGE).toContain('<meta property="og:url" content="https://subline.page/">');
        expect(PRIVACY).toContain('<link rel="canonical" href="https://subline.page/privacy/">');
        expect(PAGE).not.toContain("surfer05.github.io");
        expect(PRIVACY).not.toContain("surfer05.github.io");
    });

    it("gives support@subline.page as the contact, and sends no one to a public issue with a code", () => {
        expect(section("footer")).toContain('<a href="mailto:support@subline.page">support@subline.page</a>');
        expect(PRIVACY).toContain('<a href="mailto:support@subline.page">support@subline.page</a>');
        expect(PAGE).not.toContain("github.com/surfer05/subline/issues");
    });
});

describe("no purchase on the website (0.2.8)", () => {
    it("has no /buy page, in design or built", () => {
        expect(existsSync(join(ROOT, "design", "site", "buy"))).toBe(false);
        expect(existsSync(join(ROOT, "site", "buy"))).toBe(false);
        expect(readFileSync(BUILD_SITE, "utf8")).not.toMatch(/BUY_OUT|site", "buy"|design\/site\/buy/);
    });

    it("links to /buy from nowhere, and starts no checkout", () => {
        for (const [name, html] of [["home", PAGE], ["privacy", PRIVACY]] as const) {
            expect(html, name).not.toMatch(/href="[^"]*buy\/?"/);
            expect(html, name).not.toContain("checkout.dodopayments.com");
            expect(html, name).not.toContain("data-buy=");
        }
    });

    it("never publishes release notes still marked DRAFT", () => {
        // Read without comments: a commented-out guard does not count.
        const publish = shCode(readFileSync(join(ROOT, "scripts", "publish-release.sh"), "utf8"));
        const guard = publish.indexOf('if grep -q "DRAFT" "$NOTES"; then stop');
        const notes = publish.indexOf('NOTES="$DEV/docs/release-notes/$TAG.md"');
        expect(notes).toBeGreaterThan(-1);
        expect(guard).toBeGreaterThan(notes);
        // Checked before anything is published.
        expect(guard).toBeLessThan(publish.indexOf("gh release create"));
    });

    it("publishes no /buy page, and removes the old one from the live site, in both publish scripts", () => {
        for (const script of ["publish-release.sh", "publish-site.sh"]) {
            // Read without comments: a commented-out removal does not count.
            const publish = shCode(readFileSync(join(ROOT, "scripts", script), "utf8"));
            expect(publish, script).not.toContain('cp "$DEV/site/buy/index.html"');
            expect(publish, script).not.toContain('mkdir -p "$PUB/buy"');
        }
        expect(shCode(readFileSync(join(ROOT, "scripts", "publish-release.sh"), "utf8"))).toContain('rm -rf "$PUB/buy"');
        expect(shCode(readFileSync(join(ROOT, "scripts", "publish-site.sh"), "utf8"))).toContain('mirror_site "$DEV" "$PUB"');
        // The one copy both scripts share removes it after every mirror.
        const mirror = shCode(readFileSync(join(ROOT, "scripts", "siteMirror.sh"), "utf8"));
        expect(mirror.indexOf('rm -rf "$pub/buy"')).toBeGreaterThan(mirror.indexOf("rsync -a --delete"));
    });
});

describe("the browser add-on buttons (0.2.8)", () => {
    const CHROME = "https://chromewebstore.google.com/detail/subline/abcdefghijklmnopabcdefghijklmnop";
    const FIREFOX = "https://addons.mozilla.org/firefox/addon/subline/";
    const HERO = readFileSync(join(ROOT, "design", "site", "hero", "index.html"), "utf8");

    it("ship the published Chrome link (2026-10-19), Firefox hidden, and the site and the installer share the same links", () => {
        expect(STORE_URLS).toEqual({ chrome: "https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa", firefox: "" });
        expect(STORE_URLS).toEqual(BROWSER_STORE_URLS);
        expect(PAGE).toContain('<span data-store="chrome"> · <a href="https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa">Chrome</a></span>');
        expect(PAGE).not.toContain('data-store="firefox"');
        expect(PAGE).not.toMatch(/>Firefox</);
        // The design keeps both, hidden, in the one "Also for" line under the button (2026-10-19:
        // a button, links in the row, and note lines all looked out of place).
        const cta = HERO.slice(HERO.indexOf('<div class="cta" id="downloads">'), HERO.indexOf("</div>", HERO.indexOf('<div class="cta" id="downloads">')));
        expect(cta).not.toContain("data-store=");
        const also = HERO.slice(HERO.indexOf('<p class="also">'), HERO.indexOf("</p>", HERO.indexOf('<p class="also">')));
        expect(also).toContain('Also for <a data-hero="secondary"');
        expect(also).toContain('<span data-hero="intel" hidden> · <a data-dl="mac-intel"');
        expect(also).toContain('<span data-store="chrome" hidden> · <a href="#">Chrome</a></span>');
        expect(also).toContain('<span data-store="firefox" hidden> · <a href="#">Firefox</a></span>');
    });

    it("show in the Also for line once a link is set, each on its own", () => {
        const both = withStoreLinks(HERO, { chrome: CHROME, firefox: FIREFOX });
        expect(both).toContain(`<span data-store="chrome"> · <a href="${CHROME}">Chrome</a></span>`);
        expect(both).toContain(`<span data-store="firefox"> · <a href="${FIREFOX}">Firefox</a></span>`);
        const chromeOnly = withStoreLinks(HERO, { chrome: CHROME, firefox: "" });
        expect(chromeOnly).toContain('data-store="chrome"');
        expect(chromeOnly).not.toContain('data-store="firefox"');
        const none = withStoreLinks(HERO, { chrome: "", firefox: "" });
        expect(none).not.toContain("data-store=");
    });

    it("refuse a link that is not https on that store's own host", () => {
        for (const bad of ["http://chromewebstore.google.com/detail/x", "https://chromewebstore.google.com.evil.example/x", "https://example.com/", "nope"]) {
            expect(() => withStoreLinks(HERO, { chrome: bad, firefox: "" }), bad).toThrow(/store link/);
        }
        expect(() => withStoreLinks(HERO, { chrome: FIREFOX, firefox: "" })).toThrow(/store link/);
    });

    it("refuse a design whose store buttons changed shape, rather than shipping them wrong", () => {
        expect(() => withStoreLinks(HERO.replace('data-store="firefox"', 'data-store="ff"'), { chrome: "", firefox: "" })).toThrow(/firefox/);
    });
});

describe("the privacy page (0.2.9)", () => {
    const visible = PRIVACY
        .replace(/<style[\s\S]*?<\/style>/g, " ")
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ");

    it("describes 0.2.9: AI only, no Google Translate", () => {
        expect(visible).toContain("It describes what the current version (0.2.9) does today.");
        expect(visible).toContain("Version 0.2.9 translates only with AI and does not use Google Translate.");
        expect(visible).toContain("Last updated 6 November 2026");
    });

    // Spec decision 1: no Google processor in 0.2.9. Google Translate is
    // named only under Older versions (0.2.8 and earlier still use it).
    it("names Google Translate only for 0.2.8 and earlier, and has no Google Translate processor row", () => {
        const older = PRIVACY.indexOf('<h2 id="older">');
        const before = PRIVACY.slice(0, older), after = PRIVACY.slice(PRIVACY.indexOf('<h2 id="off">'));
        expect(before).not.toMatch(/translate-pa\.googleapis|≈ text|Google \(≈\)|(go|goes|sent|straight) to Google\b/);
        expect(before).not.toContain("≈");
        expect(PRIVACY).not.toContain("<tr><td>Google (Translate)</td>");
        expect(after).not.toMatch(/<tr><td>Google \(Translate\)/);
        const old = PRIVACY.slice(older, PRIVACY.indexOf('<h2 id="off">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(old).toContain("Versions 0.2.8 and earlier also show a ≈ line from Google Translate.");
        expect(old).toContain("Updating to 0.2.9 stops all of this.");
        expect(old).toContain("Version 0.2.9 never does this: it sends every translation to the relay.");
    });

    it("explains the 7 days of AI: when they start, what the relay keeps, and the per-address limit", () => {
        expect(PRIVACY).toContain('<li><a href="#periods">The 7 days of AI</a></li>');
        const part = PRIVACY.slice(PRIVACY.indexOf('<h2 id="periods">'), PRIVACY.indexOf('<h2 id="surfaces">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("A linked Discord account that is at least 30 days old gets 7 days of AI, once ever.");
        expect(part).toContain("They start with the first ✦ translation the relay sends back to it, not at install or link.");
        expect(part).toContain("A server code gives 30 days of AI.");
        // access.ts accessOf: a promo redeemed during the 7 days starts its 30 days at their end;
        // isKeptPromo and acct.grandfather: AI for good (owner, 2026-10-25).
        expect(part).toContain("If you redeem it during your 7 days, its 30 days start when the 7 days end.");
        expect(part).toContain("A server code redeemed before 0.2.9 keeps AI for good, with no end.");
        expect(part).toContain("AI paid for before the price change keeps AI for good, with no end.");
        expect(part).not.toMatch(/\b3 days\b/);
        expect(part).toContain("For the 7 days, under the keyed hash of your Discord account id. For a server code, under the code. No expiry.");
        expect(part).toContain("It is deleted at the end of that UTC day. After 10 starts, new periods from that address wait until the next day.");
        expect(part).toContain("A network problem never ends a period.");
        const ip = PRIVACY.slice(PRIVACY.indexOf('<h2 id="ip">'), PRIVACY.indexOf("<h3>Keyed hashes</h3>"));
        expect(ip).toContain("<tr><td>Starts of AI periods</td>");
        // relay index.ts translateAiOnly and access.ts accessBody: a ✦ request or a
        // status check for a period not started passes the address to startAllowed.
        expect(ip).not.toContain("Not used by the relay's code.</td>");
        expect(ip).not.toContain("Only for the daily install counts");
        expect(ip).toContain('<tr><td>✦ translation</td><td data-k="Form">Only for a period that has not started: a keyed hash of IPv4 in full or the first 64 bits of IPv6, for the start limit (see Starts of AI periods). Otherwise not used by the relay\'s code.</td><td data-k="How long">Until the end of that UTC day, only for a period start. Otherwise not kept.</td></tr>');
        expect(ip).toContain("Before a period has started, a check also reads the start limit for the address (see Starts of AI periods). It stores nothing for that.");
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        expect(retention).toContain("<tr><td>AI period start</td>");
        expect(retention).toContain("<tr><td>AI period starts per address</td>");
        expect(retention).toContain("<tr><td>AI use per day</td>");
        expect(retention).toContain('<tr><td>Daily totals</td><td data-k="Holds">Numbers only.</td><td data-k="How long">400 days</td></tr>');
    });

    // Spec decision 5: the hidden daily ceiling is never shown as a number.
    it("never shows the daily AI ceiling as a number", () => {
        expect(visible).not.toMatch(/2,?500|2,?000 ✦/);
        expect(visible).toContain("every kind of AI has a daily ceiling, far above normal reading. When it is reached, translation pauses until 00:00 UTC, and Subline says so.");
    });

    it("says what linking stores, and what it never stores", () => {
        expect(PRIVACY).toContain('<h2 id="linking">Linking your Discord account</h2>');
        expect(visible).toContain("asks only for identify");
        expect(visible).toContain("a keyed hash of your Discord account id");
        expect(visible).toContain("the day your Discord account was made");
        expect(visible).toMatch(/never stores or logs your Discord account id, the one-time code, the tokens, your username or your email/i);
        expect(visible).toContain("Translation requests never carry your Discord account id.");
    });

    // 0.2.8 (no takeover, account.ts rules 1 to 3): the id in settings.json
    // is shared by every local account until a CONFIRMED link binds it; the
    // first account seen no longer takes it. These pinned the 0.2.6 rule.
    it("says there is no computer limit for a linked account, and how install ids follow Discord accounts (0.2.8, no takeover)", () => {
        expect(visible).toContain("A linked account has no computer limit.");
        expect(visible).toContain("Until a Discord account links the install id in settings.json , every Discord account on this computer uses it.");
        expect(visible).toContain("The account that links it keeps it. Every other Discord account on this computer then gets its own install id, made inside Discord.");
        expect(visible).not.toMatch(/first (Discord )?account (Subline sees|that links|to link)/);
        expect(visible).not.toContain("installOwner");
        expect(visible).not.toContain("does not use a second computer slot");
    });

    it("names the settings that record which account linked the install id, and the local list of accounts", () => {
        const settingsFile = PRIVACY.slice(PRIVACY.indexOf("<h3>Vencord's settings file</h3>"), PRIVACY.indexOf("<h3>Subline's own folder</h3>"));
        expect(settingsFile).toContain("<code>installBinding</code>");
        expect(settingsFile).toContain("<code>installPendingBind</code>");
        const flat = settingsFile.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(flat).toContain("It is not the Discord id itself, and it is never sent anywhere.");
        const local = PRIVACY.slice(PRIVACY.indexOf("<h3>Inside Discord's storage</h3>"), PRIVACY.indexOf("<h3>Vencord's settings file</h3>"));
        expect(local.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "))
            .toContain("For each Discord account that linked here: its Discord username and whether its plan was live when it was last signed in here.");
    });

    it("says every link names the signed-in account, and the relay only compares that id", () => {
        expect(visible).toContain("the id of the Discord account that is signed in");
        expect(visible).toContain("The relay only compares the two ids. It never stores or logs the one Subline sent.");
        expect(visible).toContain("The name and picture Subline shows before a link come from Discord on your computer. They are never sent.");
    });

    it("covers the browser fallback: what the relay keeps, and for how long", () => {
        expect(PRIVACY).toContain('<h3 id="link-browser">If Discord\'s Authorize window is missing</h3>');
        const part = PRIVACY.slice(PRIVACY.indexOf('id="link-browser"'), PRIVACY.indexOf('<h3 id="move">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("at most 5 minutes");
        expect(part).toContain("the scrambled install id of the computer that asked");
        expect(part).toContain("a keyed hash of its network address");
        expect(part).toContain("6-digit code");
        const ip = PRIVACY.slice(PRIVACY.indexOf('<h2 id="ip">'), PRIVACY.indexOf("<h3>Keyed hashes</h3>"));
        expect(ip).toContain("<tr><td>Linking in a web browser</td>");
    });

    it("covers Move my plan: who can, how often, and what is kept", () => {
        expect(PRIVACY).toContain('<h3 id="move">Move my plan</h3>');
        const part = PRIVACY.slice(PRIVACY.indexOf('<h3 id="move">'), PRIVACY.indexOf("<h3>Lost Discord account</h3>")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("Only the Discord account that holds the plan can move it");
        expect(part).toContain("The new account must Authorize too.");
        expect(part).toContain("at most once every 30 days");
        expect(part).toContain("a one-time ticket");
        expect(part).toContain("10 minutes");
        expect(part).toContain("the newest 200");
        expect(part).toContain("the newest 50");
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        expect(retention).toContain("<tr><td>Move ticket</td>");
        expect(retention).toContain("<tr><td>Moves</td>");
        expect(retention).toContain("<tr><td>Browser sign-in code</td>");
    });

    it("covers names and pronouns: when they are sent, to whom, and the setting", () => {
        expect(PRIVACY).toContain('<li><a href="#names">Names and pronouns</a></li>');
        expect(PRIVACY).toContain('<h2 id="names">Names and pronouns</h2>');
        const part = PRIVACY.slice(PRIVACY.indexOf('<h2 id="names">'), PRIVACY.indexOf('<h2 id="local">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("Names and pronouns");
        expect(part).toContain("It is on by default.");
        expect(part).toContain("only when you rest the pointer on it, or when you open that person's profile card");
        expect(part).toContain("Nothing is sent when the pointer only passes over a name.");
        expect(part).toContain("Never in the member list, the DM list or voice channels.");
        expect(part).toContain("written in a script your reading language does not use");
        expect(part).toContain("A name in your own script is never sent by itself.");
        expect(part).toContain("Emoji, symbols and digits do not count.");
        expect(part).toContain("People can write any text in the pronouns field, so it follows the profile text rule");
        expect(part).toContain("press ✦");
        expect(part).toContain("To the relay and an AI service, like profile text.");
        expect(part).not.toContain("Google");
        expect(part).toContain("no username, no Discord ids and no context");
        expect(part).toContain("no channel or DM switch");
        expect(part).not.toMatch(/server names?, channel names?|role names? (are|is) sent/);
        const off = PRIVACY.slice(PRIVACY.indexOf('<h2 id="off">'), PRIVACY.indexOf('<h2 id="third-parties">'));
        expect(off).toContain("<tr><td><b>Names and pronouns</b> off</td>");
    });

    it("says every relay request names the Subline version and the app or add-on it runs in", () => {
        expect(visible).toContain("Every request from Subline to the relay also names the Subline version and the app it runs in: the Subline app's version, or the add-on and its version.");
        const account = PRIVACY.slice(PRIVACY.indexOf("<h3>Account and computers</h3>"), PRIVACY.indexOf("<h3>On your computer</h3>")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(account).toContain("the Subline version and the app version each computer last reported");
        expect(account).toContain("A computer that had its plan before 0.2.8 keeps it until a Discord account on it links.");
    });

    it("says how to have relay data deleted, through support", () => {
        const choices = PRIVACY.slice(PRIVACY.indexOf('<h2 id="choices">'), PRIVACY.indexOf('<h2 id="children">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(choices).toContain("To have your data on the relay deleted, write to support@subline.page");
        expect(choices).toContain("Deleting your codes and account ends your plan.");
        expect(choices).toContain("Dodo keeps its own records of a purchase.");
    });

    it("covers the browser add-on, and says the website sells nothing", () => {
        expect(PRIVACY).toContain('<h2 id="browser">The browser add-on</h2>');
        expect(visible).toContain("This website sells nothing.");
        expect(visible).not.toMatch(/buy link|subline\.page\/buy|from this website: the buy/i);
        expect(visible).toContain("The Subline app (the installer) never contacts the relay.");
        // The manifests (webManifest.mjs) hold discord.com access, used to remove Discord's CSP.
        expect(visible).not.toContain("Its permissions let it reach only");
        expect(visible).toContain("The add-on also has access to discord.com pages.");
        expect(visible).toContain("it removes Discord's Content-Security-Policy headers from those pages");
    });

    it("lists the link in the retention table, and support can unlink", () => {
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        expect(retention).toContain("<td>Discord link</td>");
        const choices = PRIVACY.slice(PRIVACY.indexOf('<h2 id="choices">'), PRIVACY.indexOf('<h2 id="children">'));
        expect(choices.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain("support can unlink your Discord account");
    });

    it("says settings.json can hold the codes of other Discord accounts on this computer, and whose code is saved", () => {
        // account.ts swapCodeFields keeps each signed-out account's code fields in accountCodes; codeAccount names the holder.
        const settingsFile = PRIVACY.slice(PRIVACY.indexOf("<h3>Vencord's settings file</h3>"), PRIVACY.indexOf("<h3>Subline's own folder</h3>"));
        expect(settingsFile).toContain("<code>accountCodes</code>");
        expect(settingsFile).toContain("<code>codeAccount</code>");
        expect(settingsFile.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain("The codes of other Discord accounts on this computer, in plain text.");
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        expect(retention).toContain("<td>Codes (yours and other Discord accounts' on this computer), install id, settings</td>");
    });

    it("says the 0.2.9 add-on reaches only the relay, and where it keeps the settings", () => {
        // webManifest.mjs NETWORK_HOSTS: the relay only since 0.2.9.
        expect(visible).toContain("The add-on's own background part sends these requests, only to relay.subline.page . Version 0.2.9 of the add-on has no access to Google's translate service.");
        // And where the add-on keeps the fields settings.json holds on the desktop.
        expect(visible).toContain("In the browser add-on, the same fields are kept in your browser's storage for discord.com");
    });

    // 0.2.8 spec decision 4: a computer with a plan from before 0.2.8 keeps
    // translating unlinked (relay v2.ts mustLink), so message text leaves it
    // before any link. The page must never say otherwise. 0.2.9: "a plan" is
    // AI (relay access.ts), and ⚡ without AI sends one message a press.
    it("says when translation starts: a linked account with AI, or a plan this computer had before 0.2.8", () => {
        expect(visible).not.toContain("Before you link your Discord account and have a plan, Subline translates nothing.");
        expect(visible).not.toContain("Only after you link your Discord account, and only when that account has a plan.");
        const short = PRIVACY.slice(PRIVACY.indexOf('<h2 id="short">'), PRIVACY.indexOf('<h2 id="messages">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(short).toContain("Subline translates nothing until this computer has AI.");
        // access.ts accessOf: unlinked, only a bought plan (r.ai, r.buyer) or a server code (r.promo) is served.
        expect(short).not.toContain("A plan from before 0.2.8 keeps working on this computer until a Discord account on it links.");
        expect(short).toContain("On a computer that had its plan before 0.2.8, a bought plan or a server code keeps working until a Discord account on it links.");
        expect(short).toContain("An early-user or gifted plan does not. It needs a link, then gives the 7 days of AI.");
        expect(short).toContain("These keep AI for good: a plan bought before 0.2.9, a server code redeemed before 0.2.9, and AI paid for before the price change.");
        expect(short).toContain("Without AI, a message is sent only when you press ⚡ on it, up to 5 a day.");
        const when = PRIVACY.slice(PRIVACY.indexOf("<h3>When a message is sent</h3>"), PRIVACY.indexOf("<h3>What is not sent</h3>")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(when).toContain("By itself, only while this computer has AI: your linked Discord account has AI, or this computer had a bought plan or a server code before 0.2.8 and no Discord account on it has linked yet.");
    });

    // Spec decision 2 (skip.ts): only what has nothing to translate stays local.
    it("says what stays on the computer: only text with nothing to translate for this reader", () => {
        const notSent = PRIVACY.slice(PRIVACY.indexOf("<h3>What is not sent</h3>"), PRIVACY.indexOf('<h2 id="ai">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(notSent).toContain("This is text that is only emoji, mentions, links, digits or punctuation, and laughter. A word repeated many times is still sent.");
        expect(notSent).toContain("If you read English, English chat shorthand also stays on your computer");
    });

    // 0.2.6 and 0.2.7 do not link either (main's engines/relay.ts sends
    // x-subline-api: 2): the spec's old-computer rule covers 0.2.7 and older.
    it("names 0.2.7 as the newest version that does not link", () => {
        expect(visible).toContain("Older versions (0.2.7 and earlier) do not link.");
        expect(visible).not.toContain("0.2.5 and earlier");
    });

    // settings.ts PlanCard: the code is shown with no Copy button (owner, 2026-10-13).
    it("never promises a Copy button next to the code in Subline's Settings", () => {
        const local = PRIVACY.slice(PRIVACY.indexOf("<h3>On your computer</h3>"), PRIVACY.indexOf('<h2 id="payments">'));
        expect(local).toContain("under <b>Your code</b>");
        expect(local).not.toMatch(/Copy button/);
    });

    // relay link.ts LINK_POLL_PER_HOUR (`lpi:`), move.ts MOVE_START_PER_HOUR
    // (`mvs:`) and the move locks (`mvl:`, MOVE_LOCK_MS): every object the
    // relay keeps is named on the page.
    it("lists the browser-wait counter, the move-start counter and the move lock", () => {
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        const linkRow = retention.match(/<tr><td>Linking limits<\/td>.*?<\/tr>/)?.[0] ?? "";
        expect(linkRow).toContain("checks while it waits for your browser");
        const ipRow = PRIVACY.match(/<tr><td>Linking limit<\/td>.*?<\/tr>/)?.[0] ?? "";
        expect(ipRow).toContain("Your install has its own limits: 10 links an hour, and 400 checks an hour while it waits for your browser.");
        expect(retention).toContain("<tr><td>Move limit</td><td data-k=\"Holds\">Count of move starts per computer, under its scrambled install id. Limit 10 an hour, deleted when the hour ends.</td><td data-k=\"How long\">About an hour</td></tr>");
        expect(retention).toContain("<tr><td>Move lock</td><td data-k=\"Holds\">Keyed hash of each Discord account id in a running move, and a random lock token.</td><td data-k=\"How long\">About a minute</td></tr>");
    });

    it("never says the hourly link limits are kept in memory", () => {
        const rows = [...PRIVACY.matchAll(/<tr><td>Linking limits?<\/td>.*?<\/tr>/g)].map(m => m[0]);
        expect(rows).toHaveLength(2);
        for (const row of rows) {
            expect(row).not.toMatch(/in memory/);
            expect(row).toContain("deleted when the hour ends");
        }
    });

    // prefSync.ts + relay prefs.ts (`prefs:<acctId>`), channelSync.ts +
    // relay channels.ts (`chs:<acctId>`, salted SHA-256, CHANNELS_MAX 1000,
    // 60 POSTs an hour per install under `pfp:` / `chp:`).
    it("covers the settings and 🌐 sync of a linked account: what goes, when, what the relay keeps", () => {
        expect(PRIVACY).toContain('<li><a href="#sync">Settings and 🌐 choices on every computer</a></li>');
        const part = PRIVACY.slice(PRIVACY.indexOf('<h2 id="sync">'), PRIVACY.indexOf('<h2 id="account">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("Without a link, these choices stay on your computer only.");
        expect(part).toContain("Five settings from Subline → Settings : your reading language, Earlier messages , All servers , Profiles, embeds and more , and Names and pronouns .");
        expect(part).toContain("The channel id is never sent.");
        expect(part).toContain("the first 16 hex characters of a SHA-256 hash of a salt and the channel id");
        expect(part).toContain("( /v1/prefs and /v1/channels )");
        expect(part).toContain("3 seconds after a setting changes, 2 seconds after a globe click.");
        expect(part).toContain("After a failure: again after 30 seconds, 2 minutes and 10 minutes.");
        expect(part).toContain("Past 1,000, the oldest \"back to normal\" entries go first, then the oldest of the rest. No expiry.");
        expect(part).toContain("So with a channel id in hand, someone with the relay's data could check whether that channel is on your list.");
        expect(part).toContain("at most 60 times an hour for settings, and 60 times an hour for 🌐 choices.");
        expect(part).toContain("The relay's code does not use your IP address for these requests.");
        // The old row said the globe choices never leave the computer.
        const local = PRIVACY.slice(PRIVACY.indexOf("<h3>Inside Discord's storage</h3>"), PRIVACY.indexOf("<h3>Vencord's settings file</h3>"));
        expect(local).not.toContain('<td data-k="Contents">The ids of channels you turned on or off with the globe button.</td>');
        expect(local).toContain("<tr><td>Settings for each account</td>");
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        expect(retention).toContain("<tr><td>Synced settings</td>");
        expect(retention).toContain("<tr><td>Synced 🌐 choices</td>");
        expect(retention).toContain("<tr><td>Sync limits</td>");
    });

    // events.ts + relay funnel.ts countEvent (`ever:ev:` 400 days, `rl:sev:` 2 days, EVENTS_PER_ADDR_DAY 100);
    // engines/relay.ts FUNNEL_EVENTS (5 steps + 7 HEARD_EVENTS); the add-on's router.ts BRIDGE_METHODS has relayEvent.
    it("covers the link and price steps and the heard-from answer (/v1/event), from the app and the add-on", () => {
        const part = PRIVACY.slice(PRIVACY.indexOf('<h3 id="steps">'), PRIVACY.indexOf("<h3>The Subline app</h3>")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("The request holds only the step's name, from that fixed list of twelve: the five steps and the seven answers.");
        expect(part).toContain("Subline asks this once per computer, after your first translation.");
        expect(part).toContain("only that answer's name is sent. Skip or closing the question sends nothing.");
        expect(part).toContain("Each step goes at most once per Discord session.");
        expect(part).toContain("The browser add-on sends these too. In Firefox, only if you allowed technical and interaction data for Subline.");
        expect(part).not.toContain("The browser add-on does not send these.");
        expect(part).toContain("one answer per install for the question");
        const browser = PRIVACY.slice(PRIVACY.indexOf('<h2 id="browser">'));
        expect(browser).not.toContain("It does not send link and price steps");
        expect(browser).toContain("and link and price steps, all to the relay.");
        expect(part).toContain("for 400 days");
        expect(part).toContain("at most 100 steps per IP address a day");
        const ip = PRIVACY.slice(PRIVACY.indexOf('<h2 id="ip">'), PRIVACY.indexOf("<h3>Keyed hashes</h3>"));
        expect(ip).toContain("<tr><td>Link and price steps</td>");
        const retention = PRIVACY.slice(PRIVACY.indexOf('<h2 id="retention">'), PRIVACY.indexOf('<h2 id="choices">'));
        expect(retention).toContain("<tr><td>Link and price step markers</td>");
    });

    // shareCard.ts / sharePanel.tsx (made on the computer, never sent); usageDays.ts (VcTranslate_usage,
    // 60 days, never sent); upgradeCopy.ts CHROME_REVIEWS_URL and REVIEW_COPY (desktop: the feedback box).
    it("says what Share translation and the review request do, and that neither sends anything", () => {
        const part = PRIVACY.slice(PRIVACY.indexOf("<h3>Share translation and the review request</h3>"), PRIVACY.indexOf("<h3>Nothing is sent by itself</h3>")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("The author's name and picture, mentions of people, roles and channels, links, the server and any Discord ids are left out, and text hidden as a spoiler stays hidden. Other names typed in the message stay. You see the image first, so you can check it.");
        expect(part).not.toContain("channel names, links");
        expect(part).toContain("Subline sends nothing: you choose where to paste it.");
        expect(part).toContain("In the add-on for Chrome, Edge, Brave and Opera, the button opens the add-on's reviews on the Chrome Web Store. In the Discord app and in Firefox, it opens this feedback box. The question itself sends nothing.");
        const local = PRIVACY.slice(PRIVACY.indexOf("<h3>Inside Discord's storage</h3>"), PRIVACY.indexOf("<h3>Vencord's settings file</h3>"));
        expect(local).toContain("<tr><td>Days used</td>");
        expect(local).toContain("The dates of up to 60 days on which a translation showed");
        // usageDays.ts lastErrorAt (statusBeacon.ts recordError): the time, never the code.
        expect(local).toContain("and when the last error happened (the time only, not the error).");
        expect(local).toContain("whether the question where you heard about Subline showed");
    });

    // helperKick.ts (RELEASE_FEED_URL, launchctl kickstart / schtasks /Run), index.tsx
    // ASK_FOR_UPDATE_FIRST_MS 60 s and ASK_FOR_UPDATE_EVERY_MS 5 min; helper.ts
    // DEFAULT_UPDATE_INTERVAL_MS and launchAgent.ts DEFAULT_INTERVAL_SECONDS: 5 minutes.
    it("says Subline inside Discord checks the release file too, and the helper's real schedule", () => {
        const part = PRIVACY.slice(PRIVACY.indexOf('<h3 id="update-discord">'), PRIVACY.indexOf('<h3 id="steps">')).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        expect(part).toContain("While the Discord app is open, Subline downloads the same release file from GitHub: one minute after it starts, then every 5 minutes.");
        expect(part).toContain("starts the helper now");
        expect(part).toContain("The browser add-on does not do this.");
        expect(visible).not.toContain("It checks at most every 6 hours");
        expect(visible).toContain("It checks at most every 5 minutes, or sooner when Subline is broken or missing");
        expect(visible).toContain("It runs at login, every 5 minutes, and when Discord's files change.");
        expect(visible).not.toContain("It runs at login, every hour");
    });

    // link.ts silentLinkAttempt: GET then POST Discord's /oauth2/authorize through RestAPI.
    it("never says Subline makes no requests to Discord besides the Authorize window", () => {
        expect(visible).not.toContain("Apart from opening Discord's own Authorize window, Subline makes no requests to Discord's servers.");
        expect(visible).toContain("Subline asks Discord once per Discord session whether that account already authorized Subline");
        expect(visible).toContain("Only if Discord answers yes, Subline sends the approval with no window");
    });

    it("keeps its words plain: no em dashes, no free or trial, no Plugins or VcTranslate", () => {
        expect(PRIVACY).not.toContain("—");
        expect(visible).not.toMatch(/\b(free|trial)\b/i);
        expect(visible).not.toMatch(/Plugins|VcTranslate/);
        // Every in-page link points at a heading that exists.
        for (const [, id] of PRIVACY.matchAll(/href="#([a-z0-9-]+)"/g)) expect(PRIVACY, id).toContain(`id="${id}"`);
    });
});

describe("the v0.2.0 release notes", () => {
    it("say exactly who gets Automatic at no charge", () => {
        const notes = readFileSync(join(ROOT, "docs", "release-notes", "v0.2.0.md"), "utf8");
        expect(notes).toContain("Early users get Automatic at no charge: anyone whose Subline used ✦ AI at least once "
            + "before September 29, 2026, and every AI subscriber active at release.");
        expect(notes).not.toContain("—");
    });

    it("tell anyone who thinks they were early where to ask", () => {
        const notes = readFileSync(join(ROOT, "docs", "release-notes", "v0.2.0.md"), "utf8");
        expect(notes).toContain("Think you were early but Subline asks you to pay? Ask on GitHub: https://github.com/surfer05/subline/issues.");
    });
});

describe("the v0.2.0 release day checklist", () => {
    it("lists every release-day step in docs/RELEASING.md", () => {
        const doc = readFileSync(join(ROOT, "docs", "RELEASING.md"), "utf8");
        const day = doc.slice(doc.indexOf("## v0.2.0 release day"));
        expect(day.length).toBeGreaterThan(20);
        for (const must of [
            "relay/wrangler.jsonc", "src/userplugins/vcTranslate/checkout.ts", "installer/src/app/activation.ts",
            "design/site/pricing/index.html", "npx wrangler deploy", "$1.99", "2026-09-29T11:56:40Z",
            "before", "SUBLINE_ALLOW_PLACEHOLDER", "--notes-file ../docs/release-notes/v0.2.0.md", "monthly", "payment page"
        ]) expect(day, must).toContain(must);
    });
});

describe("the v0.2.4 release day checklist", () => {
    it("sets HASH_PEPPER before the deploy, calls /admin/stats once after it, and smoke-tests the new endpoints", () => {
        const doc = readFileSync(join(ROOT, "docs", "RELEASING.md"), "utf8");
        const start = doc.indexOf("## v0.2.4 release day");
        expect(start).toBeGreaterThanOrEqual(0);
        const day = doc.slice(start, doc.indexOf("## v0.2.3 release day"));
        const pepper = day.indexOf("openssl rand -hex 32 | npx wrangler secret put HASH_PEPPER");
        const deploy = day.indexOf("npx wrangler deploy");
        const stats = day.indexOf("/admin/stats");
        expect(pepper).toBeGreaterThanOrEqual(0);
        expect(pepper).toBeLessThan(deploy);
        expect(deploy).toBeLessThan(stats);
        expect(day).toContain("Authorization: Bearer $ADMIN_TOKEN");
        expect(day).toMatch(/`POST \/v1\/feedback` with an empty body must answer 400, not 404/);
        expect(day).toMatch(/`POST \/v1\/patch-health` with an empty body must answer 400, not 503/);
        expect(stats).toBeLessThan(day.indexOf("bash scripts/release-0.2.4.sh"));
    });
});

describe("the v0.2.3 release day checklist", () => {
    it("deploys and smoke-tests the relay before the GitHub release that the live feed pushes", () => {
        const doc = readFileSync(join(ROOT, "docs", "RELEASING.md"), "utf8");
        const start = doc.indexOf("## v0.2.3 release day");
        expect(start).toBeGreaterThanOrEqual(0);
        const day = doc.slice(start, doc.indexOf("## v0.2.0 release day"));
        for (const must of ["Email Routing", "npx wrangler deploy", "v3", "/v1/patch-health", "/v1/purchase-status", "Preview ✦",
            "--notes-file ../docs/release-notes/v0.2.3.md", "buy/index.html", "CNAME", ".nojekyll"]) expect(day, must).toContain(must);
        expect(day.indexOf("npx wrangler deploy")).toBeLessThan(day.indexOf("gh release create v0.2.3"));
        // The helper's own words (helper.ts), quoted right.
        expect(doc).not.toContain("Get the new Subline from surfer05.github.io/subline");
    });
});

describe("the site's tab icon is the Subline logo (2026-10-14)", () => {
    const root = join(import.meta.dirname, "..", "..");
    it("every page links the icon, and the icon files exist and are published", () => {
        for (const page of ["site/index.html", "site/privacy/index.html", "site/translate-discord-messages/index.html"]) {
            const html = readFileSync(join(root, page), "utf8");
            expect(html, page).toContain('<link rel="icon" href="/favicon.ico"');
            expect(html, page).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">');
        }
        const ico = readFileSync(join(root, "site", "favicon.ico"));
        expect([...ico.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
        expect(ico.readUInt16LE(4)).toBe(3);
        const png = readFileSync(join(root, "site", "apple-touch-icon.png"));
        expect(png.subarray(1, 4).toString()).toBe("PNG");
        expect(png.readUInt32BE(16)).toBe(180);
        // publish-site.sh mirrors the whole of site/ (scripts/siteMirror.sh), the icons too.
        expect(publishesWholeSite("publish-site.sh")).toBe(true);
        const release = readFileSync(join(root, "scripts", "publish-release.sh"), "utf8");
        expect(release).toContain('cp "$DEV/site/favicon.ico" "$PUB/favicon.ico"');
        expect(release).toContain('cp "$DEV/site/apple-touch-icon.png" "$PUB/apple-touch-icon.png"');
    });
});

describe("the share embed shows the chat image (2026-10-17)", () => {
    const root = join(import.meta.dirname, "..", "..");
    it("the home page names og.png, the image is 1200x630, and the site publish copies it", () => {
        const html = readFileSync(join(root, "site", "index.html"), "utf8");
        expect(html).toContain('<meta property="og:image" content="https://subline.page/og.png?v=2">');
        expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
        expect(html).toContain('<meta property="og:description" content="Every Discord message, in your language.">');
        expect(html).not.toContain("Read what your friends are actually saying.");
        const png = readFileSync(join(root, "site", "og.png"));
        expect(png.subarray(1, 4).toString()).toBe("PNG");
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
        expect(publishesWholeSite("publish-site.sh")).toBe(true);
    });
});

describe("search engines can find the site (2026-10-20)", () => {
    const root = join(import.meta.dirname, "..", "..");
    it("keeps the Search Console tag (removing it unverifies the site), the sitemap and robots.txt", () => {
        const html = readFileSync(join(root, "site", "index.html"), "utf8");
        expect(html).toContain('<meta name="google-site-verification" content="QdwSK0cy49UNbvL2TPbLhySmAQsCAU6iZDmH8OH0ANQ">');
        expect(readFileSync(join(root, "site", "sitemap.xml"), "utf8")).toContain("<loc>https://subline.page/</loc>");
        expect(readFileSync(join(root, "site", "robots.txt"), "utf8")).toContain("Sitemap: https://subline.page/sitemap.xml");
        expect(publishesWholeSite("publish-site.sh")).toBe(true);
    });

    it("has the guide page: in the sitemap, linked from the footer, published, honest words only", () => {
        const guide = readFileSync(join(root, "site", "translate-discord-messages", "index.html"), "utf8");
        expect(guide).toContain("<title>How to translate Discord messages automatically · Subline</title>");
        expect(guide).toContain('<link rel="canonical" href="https://subline.page/translate-discord-messages/">');
        expect(guide).toContain('href="../#downloads"');
        const text = guide.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");
        expect(text).not.toMatch(/\bfree\b|\btrial\b|VcTranslate|Plugins|—/i);
        expect(readFileSync(join(root, "site", "sitemap.xml"), "utf8")).toContain("<loc>https://subline.page/translate-discord-messages/</loc>");
        expect(readFileSync(join(root, "site", "index.html"), "utf8")).toContain('<a href="translate-discord-messages/">How to translate Discord</a>');
        expect(publishesWholeSite("publish-site.sh")).toBe(true);
    });

    // 0.2.9 is AI only: Subline's own part of the guide has no ≈ line, no
    // Automatic and no Google (other tools may still be named for using it).
    it("describes Subline 0.2.9 on the guide: AI lines only, 7 days, then $1.99 a month", () => {
        const guide = readFileSync(join(root, "site", "translate-discord-messages", "index.html"), "utf8");
        const sub = guide.slice(guide.indexOf('<div class="gd-sub">'));
        const text = sub.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
        expect(text).toContain("7 days of AI included, from your first translation. Then $1.99 a month, $9.99 a year, or $19.99 once to keep it for good.");
        expect(text).toContain("✦ text goes through our server, which doesn't store your messages, and we ask the AI providers to keep nothing.");
        expect(text).not.toMatch(/≈|Automatic|\$4\.99|\bGoogle\b/);
    });
});

describe("the site's pings (design/site/hero/ping.js, relay POST /v1/hit)", () => {
    const { pingRef, downloadOs, sendPing, HIT_URL } = new Function(`${PING_JS}\nreturn { pingRef: pingRef, downloadOs: downloadOs, sendPing: sendPing, HIT_URL: HIT_URL };`)() as {
        pingRef: (search: string, referrer: string, host: string) => string;
        downloadOs: (dl: string | null, hero: string | null) => string;
        sendPing: (url: string, payload: unknown, nav: unknown, fetchFn: unknown) => string;
        HIT_URL: string;
    };
    const script = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"));

    it("ships ping.js verbatim, sending to the relay's /v1/hit only", () => {
        for (const line of PING_JS.trim().split("\n")) expect(script).toContain(line.trim());
        expect(HIT_URL).toBe("https://relay.subline.page/v1/hit");
        // The relay already serves this site (purchase check); no new host.
        const hosts = new Set([...script.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map(m => m[1]));
        expect([...hosts].sort()).toEqual(["api.github.com", "docs.dodopayments.com", "github.com", "relay.subline.page"]);
    });

    it("takes the source from ?ref=, else the referring site's host name only, never this site", () => {
        expect(pingRef("?ref=reddit", "https://t.co/abc", "subline.page")).toBe("reddit");
        expect(pingRef("?from=discord&ref=kpop%20server", "", "subline.page")).toBe("kpop server");
        expect(pingRef("", "https://www.reddit.com/r/x/comments/1?utm=y", "subline.page")).toBe("www.reddit.com");
        expect(pingRef("", "https://user:pw@evil.example:8443/path", "subline.page")).toBe("evil.example");
        expect(pingRef("", "https://subline.page/privacy/", "subline.page")).toBe("");
        expect(pingRef("", "", "subline.page")).toBe("");
        expect(pingRef("?ref=%E0%A4%A", "", "subline.page")).toBe("");
        expect(pingRef("?ref=" + "a".repeat(100), "", "subline.page")).toHaveLength(64);
    });

    it("names the computer type of the button pressed", () => {
        expect(downloadOs("win", null)).toBe("win");
        expect(downloadOs("mac", "primary")).toBe("mac");
        expect(downloadOs("mac-intel", null)).toBe("mac");
        expect(downloadOs(null, "primary")).toBe("mac");     // "Download for Mac" before the OS is known
        expect(downloadOs(null, "secondary")).toBe("win");   // "Windows"
    });

    it("uses sendBeacon, falls back to fetch keepalive with no cookie and no referrer, and never throws", async () => {
        const sent: unknown[][] = [];
        expect(sendPing("u", { e: "visit" }, { sendBeacon: (...a: unknown[]) => { sent.push(a); return true; } }, null)).toBe("beacon");
        expect(sent).toEqual([["u", '{"e":"visit"}']]);
        const fetched: any[] = [];
        const f = (url: string, init: unknown) => { fetched.push([url, init]); return Promise.reject(new Error("offline")); };
        expect(sendPing("u", { e: "visit" }, { sendBeacon: () => false }, f)).toBe("fetch");
        expect(sendPing("u", { e: "visit" }, { sendBeacon: () => { throw new Error("blocked"); } }, f)).toBe("fetch");
        expect(fetched[0][1]).toEqual({
            method: "POST", body: '{"e":"visit"}', keepalive: true, mode: "no-cors", credentials: "omit",
            referrerPolicy: "no-referrer", headers: { "content-type": "text/plain" }
        });
        expect(sendPing("u", { e: "visit" }, {}, () => { throw new Error("no"); })).toBe("none");
        expect(sendPing("u", { e: "visit" }, null, null)).toBe("none");
        await new Promise(r => setTimeout(r, 0)); // the rejected fetch is caught: no unhandled rejection
    });

    /** Run the shipped wiring against a fake page: buttons by attributes, beacons recorded. */
    function runWiring(o: { search?: string; referrer?: string; beacon?: boolean } = {}) {
        const start = script.indexOf("(function () {\n    var send = function (payload)");
        expect(start).toBeGreaterThanOrEqual(0);
        const iife = script.slice(start, script.indexOf("})();", start) + 5);
        type Btn = { attrs: Record<string, string>; handlers: Array<(e: unknown) => void>; getAttribute(k: string): string | null; addEventListener(t: string, f: (e: unknown) => void): void };
        const btn = (attrs: Record<string, string>): Btn => ({
            attrs, handlers: [],
            getAttribute(k) { return k in this.attrs ? this.attrs[k]! : null; },
            addEventListener(t, f) { if (t === "click") this.handlers.push(f); }
        });
        const buttons = [btn({ "data-hero": "primary", "data-dl": "win" }), btn({ "data-hero": "secondary", "data-dl": "mac" }), btn({ "data-dl": "mac-intel" }), btn({ "data-hero": "primary" })];
        const beacons: Array<{ url: string; body: any }> = [];
        const navigator = { sendBeacon: (url: string, body: string) => { beacons.push({ url, body: JSON.parse(body) }); return o.beacon !== false; } };
        const fetched: Array<{ url: string; body: any }> = [];
        const fetch = (url: string, init: { body: string }) => { fetched.push({ url, body: JSON.parse(init.body) }); return Promise.resolve(); };
        const document = { referrer: o.referrer ?? "", querySelectorAll: (sel: string) => { expect(sel).toBe('[data-dl], [data-hero="primary"], [data-hero="secondary"]'); return buttons; } };
        const location = { search: o.search ?? "", hostname: "subline.page" };
        new Function("document", "location", "navigator", "fetch", `${PING_JS}\n${iife}`)(document, location, navigator, fetch);
        const press = (i: number) => { const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; buttons[i]!.handlers.forEach(h => h(ev)); return ev; };
        return { beacons, fetched, press };
    }

    it("sends one visit ping when the page opens, and one download ping per button press, without stopping the download", () => {
        const { beacons, press } = runWiring({ search: "?ref=reddit" });
        expect(beacons).toEqual([{ url: "https://relay.subline.page/v1/hit", body: { e: "visit", ref: "reddit" } }]);
        for (let i = 0; i < 4; i++) expect(press(i).defaultPrevented).toBe(false);
        expect(beacons.slice(1).map(b => b.body)).toEqual([
            { e: "download", os: "win", ref: "reddit" },
            { e: "download", os: "mac", ref: "reddit" },
            { e: "download", os: "mac", ref: "reddit" },
            { e: "download", os: "mac", ref: "reddit" }
        ]);
    });

    it("falls back to fetch when the beacon is refused, with the referring site as the source", () => {
        const { fetched } = runWiring({ referrer: "https://www.youtube.com/watch?v=abc", beacon: false });
        expect(fetched).toEqual([{ url: "https://relay.subline.page/v1/hit", body: { e: "visit", ref: "www.youtube.com" } }]);
    });

    it("pings from every page: the privacy and guide pages send one visit ping, with the same ping.js and nothing else", () => {
        const guide = readFileSync(join(ROOT, "site", "translate-discord-messages", "index.html"), "utf8");
        for (const [name, html] of [["privacy", PRIVACY], ["guide", guide]] as const) {
            const scripts = html.match(/<script>[\s\S]*?<\/script>/g) ?? [];
            expect(scripts, name).toHaveLength(1);
            for (const line of PING_JS.trim().split("\n")) expect(scripts[0], name).toContain(line.trim());
            expect(scripts[0], name).toContain('sendPing(HIT_URL, { e: "visit", ref: pingRef(location.search, document.referrer, location.hostname) }');
            expect(scripts[0], name).not.toContain('{ e: "download"'); // the home page's download ping (ping.js's own comment names it too)
            const hosts = new Set([...scripts[0]!.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map(m => m[1]));
            expect([...hosts], name).toEqual(["relay.subline.page"]);
        }
    });

    it("counts a visit once: a page opened from another page of this site sends no visit ping, even with a ?ref=", () => {
        const { visitCounts } = new Function(`${PING_JS}\nreturn { visitCounts: visitCounts };`)() as { visitCounts: (s: string, r: string, h: string) => boolean };
        expect(visitCounts("", "", "subline.page")).toBe(true);
        expect(visitCounts("", "https://www.google.com/", "subline.page")).toBe(true);
        expect(visitCounts("", "https://subline.page/privacy/", "subline.page")).toBe(false);
        expect(visitCounts("", "https://SUBLINE.page:443/x", "subline.page")).toBe(false);
        // A guide's download button: counted on the guide already. The home
        // page still sends ref=g-how-to with its download pings.
        expect(visitCounts("?ref=g-how-to", "https://subline.page/how-to/", "subline.page")).toBe(false);
        expect(visitCounts("?ref=r-studytogether", "https://www.reddit.com/", "subline.page")).toBe(true);
        expect(visitCounts("?ref=r-studytogether", "", "subline.page")).toBe(true);
        expect(visitCounts("?ref=", "https://subline.page/how-to/", "subline.page")).toBe(false);
        expect(visitCounts("", "https://subline.page.evil.example/", "subline.page")).toBe(true);
        expect(visitCounts("", "not a url", "subline.page")).toBe(true);
        // The home page asks it too, before its own visit ping.
        expect(PAGE).toContain('if (visitCounts(location.search, document.referrer, location.hostname)) send({ e: "visit", ref: ref });');
    });
});

// The question moved from Discord to the download moment (2026-11-06). The
// relay counts {e: "heard", h} on /v1/hit in the same ev_heard_* counters
// (relay funnel.ts SITE_HEARD_SOURCES: every name but store).
describe("where did you hear about Subline, after a download press (design/site/hero/heard.js)", () => {
    const HEARD_JS = readFileSync(join(ROOT, "design", "site", "hero", "heard.js"), "utf8");
    const { heardStorage, heardAnswered, heardRemember, heardPayload, HEARD_KEY } = new Function(
        `${HEARD_JS}\nreturn { heardStorage: heardStorage, heardAnswered: heardAnswered, heardRemember: heardRemember, heardPayload: heardPayload, HEARD_KEY: HEARD_KEY };`
    )() as {
        heardStorage: (win: unknown) => any; heardAnswered: (store: unknown) => boolean; heardRemember: (store: unknown) => void;
        heardPayload: (name: unknown) => { e: string; h: string } | null; HEARD_KEY: string;
    };
    const script = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"));
    const CHIPS = [["server", "A Discord server"], ["friend", "A friend"], ["reddit", "Reddit"], ["video", "YouTube or TikTok"], ["search", "A web search"], ["other", "Somewhere else"]];
    const memStore = () => { const m: Record<string, string> = {}; return { m, getItem: (k: string) => (k in m ? m[k]! : null), setItem: (k: string, v: string) => { m[k] = v; } }; };

    it("ships heard.js verbatim, on the home page only, with no new host", () => {
        for (const line of HEARD_JS.trim().split("\n")) expect(script).toContain(line.trim());
        expect(HEARD_JS).not.toMatch(/https?:\/\//);
        const guide = readFileSync(join(ROOT, "site", "translate-discord-messages", "index.html"), "utf8");
        for (const html of [PRIVACY, guide]) expect(html).not.toContain("heardPayload");
    });

    it("shows the question hidden under the hero download and the thanks view's downloads, with the six answers in order and no store answer", () => {
        for (const id of ["hero", "thanks"]) {
            const part = section(id);
            const box = part.slice(part.indexOf('<div class="heard" data-heard hidden aria-live="polite">'));
            expect(box.length, id).toBeLessThan(part.length);
            expect(box).toContain('<span class="heard-q">Where did you hear about Subline?</span>');
            const chips = [...box.matchAll(/<button type="button" class="heard-chip" data-heard-pick="([a-z]+)">([^<]+)<\/button>/g)].map(m => [m[1], m[2]]);
            expect(chips, id).toEqual(CHIPS);
            expect(box).toContain("<div data-heard-done hidden>Thanks!</div>");
            expect(box).not.toMatch(/Chrome|store/i);
        }
        // Under the buttons: after the hero's download, not inside its row.
        const hero = section("hero");
        expect(hero.indexOf("data-heard ")).toBeGreaterThan(hero.indexOf('id="downloads"'));
        expect(hero.indexOf("data-heard ")).toBeGreaterThan(hero.indexOf('data-hero="phone"'));
        // Its own style, which keeps [hidden] parts hidden despite display:flex.
        expect(PAGE).toContain(".heard [hidden]{display:none}");
        expect(PAGE.match(/^\.heard\{/gm)).toHaveLength(1);
    });

    it("sends only a chip's name, from the relay's list", () => {
        for (const [name] of CHIPS) expect(heardPayload(name)).toEqual({ e: "heard", h: name });
        for (const bad of ["store", "Reddit", "", null, undefined, "heard_reddit", "toString", 1]) expect(heardPayload(bad), String(bad)).toBeNull();
    });

    it("keeps only a mark in local storage, and never throws when storage is blocked, full or missing", () => {
        const s = memStore();
        expect(heardAnswered(s)).toBe(false);
        heardRemember(s);
        expect(s.m).toEqual({ [HEARD_KEY]: "1" });
        expect(HEARD_KEY).toBe("subline-heard");
        expect(heardAnswered(s)).toBe(true);
        const broken = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("QuotaExceededError"); } };
        expect(heardAnswered(broken)).toBe(false);
        expect(() => heardRemember(broken)).not.toThrow();
        expect(heardAnswered(null)).toBe(false);
        expect(() => heardRemember(null)).not.toThrow();
        // Reading window.localStorage itself throws where cookies are blocked.
        expect(heardStorage({ get localStorage() { throw new Error("SecurityError"); } })).toBeNull();
        expect(heardStorage(null)).toBeNull();
        expect(heardStorage({ localStorage: s })).toBe(s);
    });

    /** Run the shipped wiring against a fake page: two sections, each with download links and a question. */
    function runHeard(o: { store?: any; beacon?: boolean } = {}) {
        const start = script.indexOf("(function () {\n    var store = heardStorage(window);");
        expect(start).toBeGreaterThanOrEqual(0);
        const iife = script.slice(start, script.indexOf("})();", start) + 5);
        type El = { hidden: boolean; attrs: Record<string, string>; handlers: Array<() => void>; getAttribute(k: string): string | null; addEventListener(t: string, f: () => void): void };
        const el = (attrs: Record<string, string> = {}, hidden = false): El => ({
            hidden, attrs, handlers: [],
            getAttribute(k) { return k in this.attrs ? this.attrs[k]! : null; },
            addEventListener(t, f) { if (t === "click") this.handlers.push(f); }
        });
        const mkBox = () => {
            const ask = el(), done = el({}, true);
            const chips = CHIPS.map(([name]) => el({ "data-heard-pick": name! }));
            const box: any = el({ "data-heard": "" }, true);
            box.ask = ask; box.done = done; box.chips = chips;
            box.querySelectorAll = (sel: string) => { expect(sel).toBe("[data-heard-pick]"); return chips; };
            box.querySelector = (sel: string) => sel === "[data-heard-ask]" ? ask : sel === "[data-heard-done]" ? done : null;
            return box;
        };
        const thanksBox = mkBox(), heroBox = mkBox();
        const sec = (box: any) => ({ contains: (b: any) => b === box });
        const thanksSec = sec(thanksBox), heroSec = sec(heroBox);
        const link = (attrs: Record<string, string>, s: any) => Object.assign(el(attrs), { closest: (q: string) => { expect(q).toBe("section"); return s; } });
        const links = [link({ "data-dl": "mac" }, thanksSec), link({ "data-hero": "primary", "data-dl": "mac" }, heroSec),
            link({ "data-hero": "secondary", "data-dl": "win" }, heroSec), link({ "data-dl": "mac-intel" }, heroSec)];
        const document = {
            querySelectorAll: (sel: string) => sel === "[data-heard]" ? [thanksBox, heroBox]
                : sel === '[data-dl], [data-hero="primary"], [data-hero="secondary"]' ? links : (() => { throw new Error("unexpected selector " + sel); })()
        };
        const store = "store" in o ? o.store : memStore();
        const window = { localStorage: store };
        const beacons: Array<{ url: string; body: any }> = [];
        const navigator = { sendBeacon: (url: string, body: string) => { beacons.push({ url, body: JSON.parse(body) }); return o.beacon !== false; } };
        const fetched: Array<{ url: string; body: any }> = [];
        const fetch = (url: string, init: { body: string }) => { fetched.push({ url, body: JSON.parse(init.body) }); return Promise.resolve(); };
        new Function("window", "document", "navigator", "fetch", `${PING_JS}\n${HEARD_JS}\n${iife}`)(window, document, navigator, fetch);
        const press = (l: El) => l.handlers.forEach(h => h());
        return { thanksBox, heroBox, links, beacons, fetched, store, press };
    }

    it("stays hidden until a download press, then shows once, under the buttons of the part that was pressed", () => {
        const r = runHeard();
        expect([r.heroBox.hidden, r.thanksBox.hidden]).toEqual([true, true]);
        expect(r.beacons).toEqual([]);
        r.press(r.links[1]!);
        expect([r.heroBox.hidden, r.thanksBox.hidden]).toEqual([false, true]);
        // More presses on this page show nothing more, and send nothing.
        for (const l of r.links) r.press(l);
        expect(r.thanksBox.hidden).toBe(true);
        expect(r.beacons).toEqual([]);
        // A buyer on the thanks view gets the line there.
        const t = runHeard();
        t.press(t.links[0]!);
        expect([t.heroBox.hidden, t.thanksBox.hidden]).toEqual([true, false]);
        // Every download link and button shows it: Windows, Intel Mac too.
        for (const i of [2, 3]) { const x = runHeard(); x.press(x.links[i]!); expect(x.heroBox.hidden, String(i)).toBe(false); }
    });

    it("one tap: Thanks!, one ping with the answer's name to /v1/hit, and the mark; a second tap sends nothing", () => {
        const r = runHeard();
        r.press(r.links[1]!);
        r.press(r.heroBox.chips[2]);
        expect(r.beacons).toEqual([{ url: "https://relay.subline.page/v1/hit", body: { e: "heard", h: "reddit" } }]);
        expect(r.heroBox.ask.hidden).toBe(true);
        expect(r.heroBox.done.hidden).toBe(false);
        expect(r.store.m).toEqual({ "subline-heard": "1" });
        for (const chip of r.heroBox.chips) r.press(chip);
        expect(r.beacons).toHaveLength(1);
        // The beacon refused: the same answer goes by fetch keepalive, once.
        const f = runHeard({ beacon: false });
        f.press(f.links[1]!);
        f.press(f.heroBox.chips[5]);
        f.press(f.heroBox.chips[0]);
        expect(f.fetched).toEqual([{ url: "https://relay.subline.page/v1/hit", body: { e: "heard", h: "other" } }]);
    });

    it("never shows again in a browser that answered, and still works once per page where storage is blocked", () => {
        const answered = memStore();
        answered.setItem("subline-heard", "1");
        const r = runHeard({ store: answered });
        for (const l of r.links) r.press(l);
        expect([r.heroBox.hidden, r.thanksBox.hidden]).toEqual([true, true]);
        expect(r.heroBox.chips[0].handlers).toHaveLength(0);
        const blocked = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("SecurityError"); } };
        const b = runHeard({ store: blocked });
        b.press(b.links[1]!);
        expect(b.heroBox.hidden).toBe(false);
        b.press(b.heroBox.chips[0]);
        b.press(b.heroBox.chips[1]);
        expect(b.beacons.map(x => x.body)).toEqual([{ e: "heard", h: "server" }]);
        expect(b.heroBox.done.hidden).toBe(false);
        const none = runHeard({ store: null });
        none.press(none.links[1]!);
        none.press(none.heroBox.chips[3]);
        expect(none.beacons.map(x => x.body)).toEqual([{ e: "heard", h: "video" }]);
    });

    it("never stops or delays the download: the press handler prevents nothing and the box never covers the page", () => {
        const iife = script.slice(script.indexOf("(function () {\n    var store = heardStorage(window);"));
        const body = iife.slice(0, iife.indexOf("})();"));
        expect(body).not.toMatch(/preventDefault|stopPropagation|setTimeout|location|window\.open|focus\(/);
        expect(PAGE).not.toMatch(/\.heard[^{]*\{[^}]*position:\s*(fixed|absolute)/);
    });
});

describe("the privacy page on the pings and the counts", () => {
    const flat = PRIVACY.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    it("no longer says the site has no analytics, and says exactly what a ping holds and what is kept", () => {
        expect(flat).not.toContain("No analytics.");
        expect(flat).not.toContain("This is never sent anywhere.");
        expect(flat).not.toContain("kept 35 days");
        expect(flat).not.toContain("No local storage.");
        for (const line of [
            "No cookies. No third-party analytics, scripts, fonts or images. Local storage holds one mark only: that this browser answered where you heard about Subline.",
            "After you press a download button, the home page asks where you heard about Subline. If you tap an answer, one more ping holds only that answer's name, and the relay counts it, at most 10 answers per IP address a day.",
            "This website sends Subline's server one ping when you open one of its pages, one when you press a download button, and one if you then answer where you heard about Subline.",
            "At most 30 page opens, 10 download presses and 10 answers are counted per address a day.",
            "Pings to Subline's server. Every page of this website, this one too, sends one ping to the relay when it opens. A page you reach from another page of this website sends none, because your visit was already counted. The home page sends one more when you press a download button.",
            "A ping holds the source: the page's ?ref= value, or the name of the site you came from (for example reddit.com, never the full address). A download ping also holds the computer type of the button: Mac or Windows.",
            "A ping sets no cookie and holds no id. The relay keeps no IP address, no browser details and no id from it.",
            "The relay keeps only daily counts: page opens, and download presses for Mac and for Windows, each also per source. It keeps up to 50 source names a day. Other sources count as \"other\". The counts are kept 400 days.",
            "To limit fake counts, the relay counts at most 30 page opens and 10 download presses per IP address a day.",
            "The guess is never sent. A download ping says only which button you pressed: Mac or Windows.",
            "The relay also counts how many installs check in each day, and how many of them are new.",
            "For this, it keeps only scrambled markers, never your install id.",
            "The relay counts per day how many checkouts start, for Automatic and for AI. It counts new purchases the same way.",
            "A purchase with a 100%-off coupon is not counted as a purchase."
        ]) expect(flat).toContain(line);
    });
});
