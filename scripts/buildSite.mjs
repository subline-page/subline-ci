#!/usr/bin/env node
/**
 * Assemble site/index.html from the design system.
 *
 * The sections in `design/site/` are standalone previews — each is a whole HTML
 * document that links `../../tokens.css`, so a designer can open any one of them
 * on its own. The shipped site is one file with no external requests. This
 * script is the join between those two facts.
 *
 * WHY A SCRIPT AND NOT A COPY-PASTE. `docs/DESIGN-SYSTEM.md` says adopting a
 * design change should be "drop in the new files, rebuild". Hand-merging four
 * documents into one breaks that the first time anything is revised: the copy
 * in site/ silently stops matching design/, and there is no way to tell by
 * looking. Here the generated file carries a banner saying not to edit it, and
 * regenerating is one command.
 *
 * `--check` re-runs the build and fails if the result differs from what is on
 * disk, so CI (or a person) can catch a hand-edited site/index.html.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { withStoreLinks } from "./storeLinks.mjs";
import { GENERATED_MARK, PAGE_STYLE, checkPages, hreflangLinks, parsePage, renderPage } from "./sitePages.mjs";
import { INDEXNOW_KEY, KEY_FILE } from "./indexnow.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESIGN = join(ROOT, "design");
const OUT = join(ROOT, "site", "index.html");
/** The /privacy page: everything Subline sends, keeps and deletes, in detail. Linked from the footer. */
const PRIVACY_OUT = join(ROOT, "site", "privacy", "index.html");
/** For search engines: every public page, and where the list is. */
const SITEMAP_OUT = join(ROOT, "site", "sitemap.xml");
const ROBOTS_OUT = join(ROOT, "site", "robots.txt");
/** The guide for "translate Discord messages" searches. Linked from the footer. */
const GUIDE_PATH = "translate-discord-messages/";
const GUIDE_OUT = join(ROOT, "site", "translate-discord-messages", "index.html");
/**
 * The data-driven pages: design/site/pages/<slug>.md, each built into
 * site/<slug>/index.html (scripts/sitePages.mjs). SUBLINE_PAGES_DIR points
 * the build at another folder; the tests use it with --check, which writes nothing.
 */
const PAGES_SRC = process.env.SUBLINE_PAGES_DIR || join(DESIGN, "site", "pages");
/** IndexNow's proof that the site is ours: the public key, served at the site root (scripts/indexnow.mjs). */
const KEY_OUT = join(ROOT, "site", KEY_FILE);

/** Order on the page. Not alphabetical — this is the argument the page makes. */
const SECTIONS = ["thanks", "hero", "try", "compare", "tiles", "pricing", "footer"];

/**
 * Sections that ship HIDDEN and are shown by the page script. "thanks" is the
 * return from checkout: it only makes sense when Dodo sent the buyer back
 * (or the address ends in #thanks), so it is first on the page and hidden.
 * "try" needs the script to answer, so with scripts off it stays out of sight.
 */
const HIDDEN_SECTIONS = new Set(["thanks", "try"]);

/**
 * The pure checkout-return parser, inlined into the page script. It lives in
 * its own file so tests can run the exact same text in node.
 */
const THANKS_JS = readFileSync(join(DESIGN, "site", "thanks", "thanks.js"), "utf8").trim();

/**
 * The hero demo's player. The hero preview loads it with <script src>; the
 * page inlines it (the site makes no request for its own scripts).
 */
const DEMO_JS = readFileSync(join(DESIGN, "site", "hero", "demo.js"), "utf8").trim();

/**
 * The site's two pings to the relay (POST /v1/hit): one when the page opens,
 * one when a download button is pressed. Daily counts only, for the owner's
 * funnel; the privacy page says exactly what they carry. Inlined like the
 * demo, so a node test runs the same text.
 */
const PING_JS = readFileSync(join(DESIGN, "site", "hero", "ping.js"), "utf8").trim();

/**
 * "Where did you hear about Subline?" after a download press (home page
 * only; its answer goes out as one more /v1/hit ping). Inlined like the pings.
 */
const HEARD_JS = readFileSync(join(DESIGN, "site", "hero", "heard.js"), "utf8").trim();

/** The Try box's request and its answers (relay POST /v1/try). Inlined like the pings. */
const TRY_JS = readFileSync(join(DESIGN, "site", "try", "try.js"), "utf8").trim();

/**
 * Every page but the home page: one visit ping when a visit starts there
 * (visitCounts in ping.js), nothing else. The home page has its own wiring
 * below, with the download pings. The privacy page says exactly this.
 */
const VISIT_SCRIPT = `<script>
(function () {
  "use strict";

  ${PING_JS.split("\n").join("\n  ")}

  if (!visitCounts(location.search, document.referrer, location.hostname)) return;
  sendPing(HIT_URL, { e: "visit", ref: pingRef(location.search, document.referrer, location.hostname) }, navigator,
    typeof fetch === "function" ? function (u, o) { return fetch(u, o); } : null);
})();
</script>`;

const REPO = "subline-page/subline";

/** Where the site lives. Canonical and og:url point here (the old github.io address redirects). */
const SITE = "https://subline.page/";

/**
 * The relay's public purchase check (relay R7). The thanks view asks it, for a
 * pending return, whether the purchase went through. It answers with a state
 * only, never personal data. A relay without it (404, CORS, offline) is fine:
 * the view then says where to look instead of showing an error.
 */
const STATUS_URL = "https://relay.subline.page/v1/purchase-status";

/** Everything between the outermost <style> tags. */
function styleOf(html) {
    const match = /<style>([\s\S]*?)<\/style>/.exec(html);
    return match ? match[1].trim() : "";
}

/** Everything inside <body>. buildSite wraps each section in .wrap itself (the previews don't). */
function bodyOf(html) {
    const match = /<body>([\s\S]*?)<\/body>/.exec(html);
    if (!match) throw new Error("no <body>");
    return match[1].trim();
}

/**
 * Merge the section stylesheets, keeping the first definition of each rule.
 *
 * Every preview repeats the same base rules so that it can stand alone. Emitting
 * all four copies would trade a readable stylesheet for nothing; keeping the
 * FIRST occurrence (rather than the last) means the shared base wins and a
 * section's own additions still follow it.
 */
function mergeStyles(styles) {
    const seen = new Set();
    const out = [];
    for (const sheet of styles) {
        for (const rule of topLevelRules(sheet)) {
            const trimmed = rule.trim();
            if (trimmed === "") continue;
            const key = trimmed.replace(/\s+/g, " ");
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(trimmed);
        }
    }
    return out.join("\n");
}

/**
 * Split a stylesheet into TOP-LEVEL rules, respecting brace depth.
 *
 * The obvious `split(/(?<=\})/)` (split after every `}`) is wrong for any
 * nested at-rule: it cuts `@media (...) { .x {} }` in half at the inner
 * brace, and the dedup below then drops or reorders the orphaned outer `}`,
 * leaving the sheet permanently unbalanced. That is the source of every
 * "unstyled screen" and "boxes with no padding" this project has hit - the
 * installer's design.css carried two lost braces this way, hand-patched in
 * the output; this fixes it in the generator so both outputs are correct.
 *
 * A top-level rule is everything from one depth-0 position to the next: emit a
 * chunk each time the brace depth returns to zero.
 */
function topLevelRules(sheet) {
    const rules = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < sheet.length; i++) {
        const ch = sheet[i];
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) {
                rules.push(sheet.slice(start, i + 1));
                start = i + 1;
            }
        }
    }
    // Trailing content with no closing brace (a comment, or a syntax error we
    // would rather surface than swallow) rides along as its own chunk.
    if (start < sheet.length && sheet.slice(start).trim() !== "") {
        rules.push(sheet.slice(start));
    }
    return rules;
}

const tokens = readFileSync(join(DESIGN, "tokens.css"), "utf8").trim();

/**
 * THE AUTOMATIC PRODUCT ID PLACEHOLDER.
 *
 * Until the owner creates the Dodo product, design/site/pricing carries
 * `pdt_AUTOMATIC_PENDING` in the Automatic card's Buy link. That link would be
 * a Dodo 404, so the build never ships it:
 *   - without SUBLINE_ALLOW_PLACEHOLDER=1 the build (and `--check`) refuses,
 *     naming the file, so a release can never be built with it by accident;
 *   - with it (dogfood builds), the Automatic card's button is rewritten to
 *     point at #downloads with the text "Download", because the installer is
 *     where Automatic is bought anyway.
 * `--check` rebuilds the same way the build did, so run both with the same
 * setting: with the override while the placeholder is there, plain once the
 * real id is in. Once the real id replaces the placeholder the card links to
 * checkout with no change here.
 */
const AUTOMATIC_PLACEHOLDER = "pdt_AUTOMATIC_PENDING";
const ALLOW_PLACEHOLDER = process.env.SUBLINE_ALLOW_PLACEHOLDER === "1";

function withoutPlaceholderBuy(name, body) {
    if (!body.includes(AUTOMATIC_PLACEHOLDER)) return body;
    if (!ALLOW_PLACEHOLDER) {
        console.error(
            `design/site/${name}/index.html still has the placeholder Automatic product id (${AUTOMATIC_PLACEHOLDER}). ` +
            "Put the real Dodo product id in, or set SUBLINE_ALLOW_PLACEHOLDER=1 for a dogfood build " +
            "(the Automatic button then points to #downloads)."
        );
        process.exit(1);
    }
    const out = body.replace(
        /<a ([^>]*)data-buy="automatic"([^>]*)href="[^"]*pdt_AUTOMATIC_PENDING[^"]*"([^>]*)>[^<]*<\/a>/,
        '<a $1data-buy="automatic"$2href="#downloads"$3>Download</a>'
    );
    // The design comment names the placeholder too; drop it from the page.
    return out.replace(/<!--[\s\S]*?pdt_AUTOMATIC_PENDING[\s\S]*?-->\s*/g, "");
}

/**
 * The hero's "Add to Chrome" / "Add to Firefox" buttons: shown with their
 * store link, or left out while it is empty (scripts/storeLinks.mjs). A bad
 * link stops the build, naming it.
 */
function storeButtons(name, body) {
    if (name !== "hero") return body;
    try {
        return withStoreLinks(body);
    } catch (error) {
        console.error(String(error?.message ?? error));
        process.exit(1);
    }
}

const parts = SECTIONS.map(name => {
    const html = readFileSync(join(DESIGN, "site", name, "index.html"), "utf8");
    // A preview's own <script src> (the hero demo) is inlined below instead.
    const body = bodyOf(html).replace(/\s*<script src="[^"]*"><\/script>/g, "");
    return { name, style: styleOf(html), body: storeButtons(name, withoutPlaceholderBuy(name, body)) };
});

/** The language pages (front matter lang other than en), for the hreflang links. */
const LANG_ALTERNATES = existsSync(PAGES_SRC)
    ? readdirSync(PAGES_SRC).filter(n => n.endsWith(".md")).map(n => {
        const src = readFileSync(join(PAGES_SRC, n), "utf8");
        const m = src.match(/^lang:\s*([a-z]{2})\s*$/m);
        return m && m[1] !== "en" && !/^noindex:\s*true\s*$/m.test(src) ? { lang: m[1], slug: n.slice(0, -3) } : null;
    }).filter(Boolean).sort((a, b) => a.lang.localeCompare(b.lang))
    : [];

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Subline: read Discord in your language</title>
<meta name="description" content="Subline puts a translation underneath any Discord message written in a language you don't read. It runs inside the Discord you already have.">
<meta property="og:title" content="Subline">
<meta property="og:description" content="Every Discord message, in your language.">
<meta property="og:type" content="website">
<meta property="og:url" content="${SITE}">
<meta property="og:image" content="${SITE}og.png?v=2">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Korean Discord messages, each with its English translation underneath">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#14544f">
<link rel="canonical" href="${SITE}">
${hreflangLinks(SITE, LANG_ALTERNATES)}<meta name="google-site-verification" content="QdwSK0cy49UNbvL2TPbLhySmAQsCAU6iZDmH8OH0ANQ">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">

<!-- GENERATED by scripts/buildSite.mjs from design/. Do not edit by hand:
     the next \`pnpm build:site\` will overwrite it. Change design/ instead. -->

<style>
${tokens}
</style>

<style>
${mergeStyles(parts.map(p => p.style))}
</style>
</head>
<body>

${parts.map(p => `<!-- ${p.name} -->\n<section id="${p.name}"${HIDDEN_SECTIONS.has(p.name) ? " hidden" : ""}>\n<div class="wrap">\n${p.body}\n</div>\n</section>`).join("\n\n")}

<script>
(function () {
  "use strict";

  var REPO = ${JSON.stringify(REPO)};
  var STATUS_URL = ${JSON.stringify(STATUS_URL)};

  ${THANKS_JS.split("\n").join("\n  ")}

  // Back from checkout: show the thanks view, and only it (no hero, pricing or
  // downloads under it). The key is written with textContent only and never
  // sent anywhere. Then the address is cut back to "?result=<state>#thanks"
  // (keeping any from=) with history.replaceState, so the key does not sit in
  // the address bar, the history list, or a link someone copies to share the
  // page. A refresh then shows the same view without the key; it is also in
  // the receipt email.
  // A pending return is checked with the relay (watchPurchase) for about 3
  // minutes. Only the payment or subscription id is sent, never the key. The
  // view switches to "You're all set." or "Payment didn't go through." when
  // the relay knows; if it never does, the Discord view says where to look.
  (function () {
    var ret = parseCheckoutReturn(location.search, location.hash);
    var section = document.getElementById("thanks");
    if (!ret || !section) return;
    // Read before the address is cleaned: the status check needs the id.
    var purchase = purchaseOf(location.search);
    section.hidden = false;
    [].forEach.call(document.querySelectorAll("body > section"), function (s) { if (s !== section) s.hidden = true; });
    function part(name) { return section.querySelector("[data-thanks-" + name + "]"); }
    function each(name, fn) { [].forEach.call(section.querySelectorAll("[data-thanks-" + name + "]"), fn); }
    var d = ret.fromDiscord, inst = ret.fromInstaller;
    var site = !d && !inst;
    // The code is in the email only after a one-time purchase. AI is a
    // subscription and does not change the code, so its view leaves that out.
    var oneTime = !!purchase && purchase.param === "payment_id";
    var fb = part("fallback");
    function show(state) {
      ret.state = state;
      var views = {
        "ok": site && state === "ok", "pending": site && state === "pending",
        "discord": d && state === "ok", "discord-pending": d && state === "pending",
        "installer": inst && state === "ok", "installer-pending": inst && state === "pending",
        "failed": state === "failed"
      };
      for (var name in views) { var el = part(name); if (el) el.hidden = !views[name]; }
      if (fb && state === "failed") fb.hidden = true;
    }
    show(ret.state);
    each("email", function (el) { el.hidden = !oneTime; });
    // A Discord or installer return that carried a key: offer it collapsed,
    // only as the way out if the purchase has not switched on by itself.
    if (fb) {
      var fk = (d || inst) && ret.state !== "failed" && ret.fallbackKeys && ret.fallbackKeys.length ? ret.fallbackKeys[0] : null;
      fb.hidden = !fk;
      if (fk) {
        var fbD = fb.querySelector("[data-thanks-fallback-discord]"), fbI = fb.querySelector("[data-thanks-fallback-installer]");
        if (fbD) fbD.hidden = !d;
        if (fbI) fbI.hidden = !inst;
        var fbCode = fb.querySelector("[data-thanks-fallback-code]"), fbBtn = fb.querySelector("[data-thanks-fallback-copy]");
        if (fbCode) fbCode.textContent = fk;
        if (fbCode && fbBtn) fbBtn.addEventListener("click", function () { copyText(fk, fbCode, fbBtn); });
      }
    }
    var keysBox = part("keys"), row = part("key");
    if (keysBox && row) {
      keysBox.hidden = ret.keys.length === 0;
      var list = row.parentNode, last = row;
      ret.keys.forEach(function (key, i) {
        var r = i === 0 ? row : row.cloneNode(true);
        if (i > 0) { list.insertBefore(r, last.nextSibling); last = r; }
        r.querySelector("[data-thanks-code]").textContent = key;
        var btn = r.querySelector("[data-thanks-copy]");
        btn.addEventListener("click", function () { copyText(key, r.querySelector("[data-thanks-code]"), btn); });
      });
    }
    function clean() {
      try {
        // The key and Dodo's parameters leave the address; the from= and the
        // outcome stay, so a refresh shows the same view and the same outcome.
        var keep = cleanedReturnSearch(ret);
        if (location.search !== keep && history.replaceState) history.replaceState(null, "", location.pathname + keep + "#thanks");
      } catch (e) { /* the view still shows */ }
    }
    clean();
    if (ret.state !== "pending") return;
    function notYet() { each("timeout", function (el) { el.hidden = false; }); }
    if (!purchase || typeof fetch !== "function") { notYet(); return; }
    watchPurchase(STATUS_URL, purchase, {
      fetch: function (url, opts) { return fetch(url, opts); },
      setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
      now: function () { return Date.now(); }
    }, function (how) {
      if (how === "ok" || how === "failed") {
        show(how);
        // The relay's answer replaces the outcome Dodo's return gave, so a
        // refresh keeps it. location.search is already the cleaned one.
        clean();
      } else {
        notYet();
      }
    });
  })();

  function copyText(text, node, btn) {
    function done() { btn.textContent = "Copied"; setTimeout(function () { btn.textContent = "Copy"; }, 2000); }
    function fallback() {
      // Select the code so Cmd/Ctrl+C works, and try the old copy command.
      try {
        var range = document.createRange();
        range.selectNodeContents(node);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        if (document.execCommand("copy")) done();
      } catch (e) { /* the code stays selected */ }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }
  var RELEASES = "https://github.com/" + REPO + "/releases/latest";
  document.documentElement.classList.add("js");

  // ONE place decides the visitor's OS. The hero button, the download card
  // order, the Mac chip pick and the install tab all read it, so they cannot
  // disagree. An iPad in desktop mode reports "MacIntel", so a touch screen on
  // a "Mac" is treated as unknown: it must never be handed a .dmg.
  function detectOS() {
    var ua = navigator.userAgent || "";
    if (/iPhone|iPad|iPod|Android/i.test(ua)) return "unknown";
    var uad = navigator.userAgentData;
    var p = (uad && uad.platform) || navigator.platform || ua;
    if (/Win/i.test(p)) return "windows";
    if (/Mac/i.test(p) && !(navigator.maxTouchPoints > 1)) return "mac";
    return "unknown";
  }
  var os = detectOS();

  // Hero. Without JS both links go to the releases page. Windows: the button
  // downloads the .exe, "Mac" is the other link, and the line about Windows'
  // first-run warning shows. Mac: the button downloads the .dmg, "Windows" is
  // the other link, and the Intel Mac link shows. A phone gets a line saying Subline
  // runs on a computer. The data-dl hook lets the release lookup below fill in
  // the exact file.
  var heroPrimary = document.querySelector('[data-hero="primary"]');
  var heroSecondary = document.querySelector('[data-hero="secondary"]');
  function heroLine(name) { var el = document.querySelector('[data-hero="' + name + '"]'); if (el) el.hidden = false; }
  if (heroPrimary && heroSecondary && os === "windows") {
    heroPrimary.textContent = "Download for Windows";
    heroPrimary.setAttribute("data-dl", "win");
    heroSecondary.textContent = "Mac";
    heroSecondary.setAttribute("data-dl", "mac");
    heroLine("win-note");
  } else if (heroPrimary && heroSecondary && os === "mac") {
    heroPrimary.setAttribute("data-dl", "mac");
    heroSecondary.setAttribute("data-dl", "win");
    heroLine("intel");
  } else if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "") || navigator.maxTouchPoints > 1) {
    heroLine("phone");
  }

  // The thanks view's downloads follow the same rule: Windows first and filled
  // on Windows, and the Intel line only on a Mac (Safari can't tell Intel
  // from Apple Silicon, so a buyer there needs the manual link right here).
  (function thanksDownloads() {
    var tWin = document.querySelector('#thanks [data-dl="win"]');
    var tMac = document.querySelector('#thanks [data-dl="mac"]');
    if (os === "windows" && tWin && tMac) {
      tMac.parentNode.insertBefore(tWin, tMac);
      tWin.classList.replace("btn-secondary", "btn-primary");
      tMac.classList.replace("btn-primary", "btn-secondary");
    }
    var tIntel = document.querySelector("#thanks [data-thanks-intel]");
    if (tIntel) tIntel.hidden = os !== "mac";
  })();

  // Every download link starts pointed at the releases page (in the HTML, so
  // it works with JS off) and is only ever REPLACED with something more
  // specific. A blocked request, a rate-limited API or an offline visitor
  // therefore still lands somewhere that works.
  var links = [].slice.call(document.querySelectorAll("[data-dl]"));
  links.forEach(function (a) { if (!a.getAttribute("href") || a.getAttribute("href") === "#") a.href = RELEASES; });

  ${PING_JS.split("\n").join("\n  ")}

  // One visit ping now (unless the visit began on another page of this site,
  // which counted it), and one download ping per press of a download button
  // (the hero buttons, whichever system they were set to, and every data-dl
  // link). Never waits and never stops the download: the link opens as usual.
  (function () {
    var send = function (payload) {
      return sendPing(HIT_URL, payload, navigator, typeof fetch === "function" ? function (u, o) { return fetch(u, o); } : null);
    };
    var ref = pingRef(location.search, document.referrer, location.hostname);
    if (visitCounts(location.search, document.referrer, location.hostname)) send({ e: "visit", ref: ref });
    [].forEach.call(document.querySelectorAll('[data-dl], [data-hero="primary"], [data-hero="secondary"]'), function (a) {
      a.addEventListener("click", function () {
        send({ e: "download", os: downloadOs(a.getAttribute("data-dl"), a.getAttribute("data-hero")), ref: ref });
      });
    });
  })();

  ${HEARD_JS.split("\n").join("\n  ")}

  // "Where did you hear about Subline?" A download press shows the line under
  // the buttons of the part of the page that was pressed (the hero, or the
  // thanks view), once per page and only while this browser has not answered.
  // The download goes on as usual: nothing here stops or slows it. One tap
  // shows "Thanks!", sends one ping, and keeps the mark (heard.js).
  (function () {
    var store = heardStorage(window);
    var boxes = [].slice.call(document.querySelectorAll("[data-heard]"));
    if (!boxes.length || heardAnswered(store)) return;
    var shown = false, sent = false;
    function show(a) {
      if (shown || heardAnswered(store)) return;
      var part = a.closest ? a.closest("section") : null;
      var box = boxes.filter(function (b) { return !part || part.contains(b); })[0];
      if (!box) return;
      shown = true;
      box.hidden = false;
    }
    boxes.forEach(function (box) {
      [].forEach.call(box.querySelectorAll("[data-heard-pick]"), function (chip) {
        chip.addEventListener("click", function () {
          var payload = heardPayload(chip.getAttribute("data-heard-pick"));
          if (sent || !payload) return;
          sent = true;
          heardRemember(store);
          sendPing(HIT_URL, payload, navigator, typeof fetch === "function" ? function (u, o) { return fetch(u, o); } : null);
          var ask = box.querySelector("[data-heard-ask]"), done = box.querySelector("[data-heard-done]");
          if (ask) ask.hidden = true;
          if (done) done.hidden = false;
        });
      });
    });
    [].forEach.call(document.querySelectorAll('[data-dl], [data-hero="primary"], [data-hero="secondary"]'), function (a) {
      a.addEventListener("click", function () { show(a); });
    });
  })();

  function set(kind, url) {
    links.filter(function (a) { return a.getAttribute("data-dl") === kind; })
         .forEach(function (a) { a.href = url; });
  }

  // ONE Mac button. It links the Apple Silicon build unless the browser gives
  // positive evidence of an Intel Mac. Apple Silicon is the default because
  // every Mac sold since 2020 has it, and a detection that fails or is blocked
  // should land on the common case. The "Intel version" line under the button
  // is the manual override, so a wrong guess costs one click.
  var mac = { arch: "arm", arm: null, intel: null };
  function applyMac() {
    var url = mac.arch === "intel" ? mac.intel : mac.arm;
    if (url) set("mac", url);
  }
  function rendererSaysIntel() {
    // Chrome and Firefox expose the real GPU: "Apple M1" on Apple Silicon,
    // "Intel", "AMD Radeon" and so on on an Intel Mac. Safari reports "Apple GPU"
    // on every Mac, which is not evidence either way, so it stays on the default.
    try {
      var gl = document.createElement("canvas").getContext("webgl");
      if (!gl) return false;
      var info = gl.getExtension("WEBGL_debug_renderer_info");
      var r = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      return !/Apple (M\\d|GPU)/i.test(r) && /Intel|AMD|Radeon|NVIDIA|GeForce/i.test(r);
    } catch (e) {
      return false;
    }
  }
  if (os === "mac") {
    var uad = navigator.userAgentData;
    if (uad && uad.getHighEntropyValues) {
      // Chromium browsers answer "arm" or "x86" directly.
      uad.getHighEntropyValues(["architecture"])
        .then(function (v) { mac.arch = v.architecture === "x86" ? "intel" : v.architecture === "arm" ? "arm" : (rendererSaysIntel() ? "intel" : "arm"); })
        .catch(function () { mac.arch = rendererSaysIntel() ? "intel" : "arm"; })
        .then(applyMac);
    } else if (rendererSaysIntel()) {
      mac.arch = "intel";
    }
  }

  // GitHub's /releases/latest/download/<name> shortcut needs the literal asset
  // name, and ours carry the version, so anything hardcoded here would keep
  // serving an old build forever. Resolve at runtime instead.
  // The unauthenticated API allows 60 calls an hour per IP, so a shared
  // network can run out. Keep the answer for 10 minutes per tab.
  var CACHE_KEY = "subline-release";
  function getRelease() {
    try {
      var cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
      if (cached && cached.r && Date.now() - cached.t < 600000) return Promise.resolve(cached.r);
    } catch (e) { /* storage blocked: just fetch */ }
    return fetch("https://api.github.com/repos/" + REPO + "/releases/latest", {
      headers: { Accept: "application/vnd.github+json" }
    })
      .then(function (res) { return res.ok ? res.json() : Promise.reject(res.status); })
      .then(function (release) {
        var slim = {
          tag_name: release.tag_name,
          assets: (release.assets || []).map(function (a) { return { name: a.name, browser_download_url: a.browser_download_url }; })
        };
        try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), r: slim })); } catch (e) { /* fine */ }
        return slim;
      });
  }

  getRelease()
    .then(function (release) {
      var assets = release.assets || [];
      function find(test) {
        for (var i = 0; i < assets.length; i++) if (test(assets[i].name)) return assets[i];
        return null;
      }
      var exe = find(function (n) { return /\\.exe$/i.test(n); });
      var arm = find(function (n) { return /arm64.*\\.dmg$/i.test(n); });
      var intel = find(function (n) { return /(x64|x86_64|intel).*\\.dmg$/i.test(n); });
      var anyDmg = find(function (n) { return /\\.dmg$/i.test(n); });

      if (exe) set("win", exe.browser_download_url);
      if (intel) set("mac-intel", intel.browser_download_url);
      // A build with no matching asset keeps pointing at the releases page
      // rather than at the other architecture, which would not open.
      mac.arm = arm ? arm.browser_download_url : anyDmg ? anyDmg.browser_download_url : null;
      mac.intel = intel ? intel.browser_download_url : null;
      applyMac();

      if (release.tag_name) {
        [].forEach.call(document.querySelectorAll("[data-version]"), function (el) {
          el.textContent = release.tag_name;
          el.setAttribute("data-state", "resolved");
        });
      }
    })
    .catch(function () {
      // Links already point at the releases page. That page lists several
      // files, so show the line that says which one to pick.
      [].forEach.call(document.querySelectorAll("[data-fallback]"), function (el) { el.hidden = false; });
      [].forEach.call(document.querySelectorAll("[data-version]"), function (el) { el.setAttribute("data-state", "failed"); });
    });

  ${TRY_JS.split("\n").join("\n  ")}

  // The Try box. Shown only here, with scripts on, and never under the thanks
  // view. The answer is written with textContent only. The text is sent once
  // per press, to the relay only, and kept nowhere.
  (function () {
    var box = document.getElementById("try");
    var thanks = document.getElementById("thanks");
    if (!box || typeof fetch !== "function" || (thanks && !thanks.hidden)) return;
    var form = box.querySelector("[data-try-form]");
    var input = box.querySelector("[data-try-text]");
    var lang = box.querySelector("[data-try-lang]");
    var go = box.querySelector("[data-try-go]");
    var out = box.querySelector("[data-try-out]");
    var fail = box.querySelector("[data-try-fail]");
    var msg = box.querySelector("[data-try-msg]");
    var dl = box.querySelector("[data-try-dl]");
    if (!form || !input || !lang || !go || !out || !fail || !msg) return;
    lang.value = tryTarget(navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]);
    box.hidden = false;
    var busy = false;
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (busy) return;
      var bad = tryCheck(input.value);
      out.hidden = true;
      if (bad) { msg.textContent = tryMessage(bad); if (dl) dl.hidden = true; fail.hidden = false; return; }
      busy = true;
      go.disabled = true;
      go.textContent = "Translating…";
      fail.hidden = true;
      tryRequest(TRY_URL, input.value, lang.value, function (u, o) { return fetch(u, o); }, {
        setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
        clearTimeout: function (t) { clearTimeout(t); }
      }).then(function (r) {
        busy = false;
        go.disabled = false;
        go.textContent = "Translate";
        if (r.ok) { out.textContent = "✦ " + r.text; out.hidden = false; return; }
        msg.textContent = tryMessage(r.reason);
        if (dl) dl.hidden = r.reason === "empty" || r.reason === "long" || r.reason === "same";
        fail.hidden = false;
      });
    });
  })();

  ${DEMO_JS.split("\n").join("\n  ")}
})();
</script>

</body>
</html>
`;

/* ---------------------------------------------------------------------- *
 * The /privacy page
 *
 * The full account of what leaves the computer, where it goes, what is kept
 * and for how long. Too long for the home page, which links it from the
 * footer. Built from design/site/privacy on its own.
 * ---------------------------------------------------------------------- */

const privacyHtml = readFileSync(join(DESIGN, "site", "privacy", "index.html"), "utf8");

const privacyPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Subline Privacy</title>
<meta name="description" content="What Subline sends, where it goes, what is kept and for how long.">
<meta property="og:title" content="Subline Privacy">
<meta property="og:type" content="website">
<meta property="og:url" content="${SITE}privacy/">
<link rel="canonical" href="${SITE}privacy/">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">

<!-- GENERATED by scripts/buildSite.mjs from design/site/privacy. Do not edit by hand. -->

<style>
${tokens}
</style>

<style>
${mergeStyles([styleOf(privacyHtml)])}
</style>
</head>
<body>

<section id="privacy">
<div class="wrap">
${bodyOf(privacyHtml)}
</div>
</section>

${VISIT_SCRIPT}

</body>
</html>
`;

/* ---------------------------------------------------------------------- *
 * The guide page (/translate-discord-messages/)
 *
 * Every way to translate Discord messages, honestly, ending at Subline. For
 * search. Uses the privacy page's long-form styles plus its own.
 * ---------------------------------------------------------------------- */

const guideHtml = readFileSync(join(DESIGN, "site", "guide", "index.html"), "utf8");
const GUIDE_TITLE = "How to translate Discord messages automatically";

const guidePage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${GUIDE_TITLE} · Subline</title>
<meta name="description" content="Compare bots, right-click apps, extensions and mods, and see how Subline translates every message automatically, right under it.">
<meta property="og:title" content="${GUIDE_TITLE}">
<meta property="og:type" content="article">
<meta property="og:url" content="${SITE}${GUIDE_PATH}">
<meta property="og:image" content="${SITE}og.png?v=2">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${SITE}${GUIDE_PATH}">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">

<!-- GENERATED by scripts/buildSite.mjs from design/site/guide. Do not edit by hand. -->

<style>
${tokens}
</style>

<style>
${mergeStyles([styleOf(privacyHtml), styleOf(guideHtml)])}
</style>
</head>
<body>

<section id="guide">
<div class="wrap">
${bodyOf(guideHtml)}
</div>
</section>

${VISIT_SCRIPT}

</body>
</html>
`;

/* ---------------------------------------------------------------------- *
 * The data-driven pages (design/site/pages/<slug>.md → site/<slug>/)
 *
 * Written by the growth agent and published by .github/workflows/site-autodeploy.yml.
 * scripts/sitePages.mjs holds the format and the rules; any broken rule stops
 * the build here, naming the file, before anything is written. Each page has
 * the guide's look, the visit ping, and a download button that brings the
 * visitor to the home page with ?ref=g-<slug>.
 * ---------------------------------------------------------------------- */

const pageSlugs = existsSync(PAGES_SRC)
    ? readdirSync(PAGES_SRC).filter(name => name.endsWith(".md")).map(name => name.slice(0, -3)).sort()
    : [];
const pageErrors = [];
const pages = [];
for (const slug of pageSlugs) {
    try {
        pages.push(parsePage(readFileSync(join(PAGES_SRC, slug + ".md"), "utf8"), slug));
    } catch (error) {
        pageErrors.push(String(error?.message ?? error));
    }
}
/** The hand-written pages, as text: a generated page may link to them, and may not copy them. */
const visibleText = html => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/g, " ");
pageErrors.push(...checkPages(pages, [
    { name: "the guide (design/site/guide)", path: GUIDE_PATH, text: visibleText(bodyOf(guideHtml)) },
    { name: "the privacy page (design/site/privacy)", path: "privacy/", text: visibleText(bodyOf(privacyHtml)) }
]));
if (pageErrors.length > 0) {
    console.error(`design/site/pages: ${pageErrors.length} problem(s). Nothing was built.`);
    for (const e of pageErrors) console.error("  " + e);
    process.exit(1);
}
const pageStyles = mergeStyles([styleOf(privacyHtml), styleOf(guideHtml), PAGE_STYLE]);
const builtPages = pages.map(p => ({
    page: p,
    out: join(ROOT, "site", p.slug, "index.html"),
    html: renderPage(p, { site: SITE, tokens, styles: pageStyles, pingScript: VISIT_SCRIPT, alternates: LANG_ALTERNATES })
}));

/** Generated page folders in site/ whose source is gone. Only a folder whose page carries the generated mark counts. */
function orphanPages() {
    const live = new Set(pageSlugs);
    return readdirSync(join(ROOT, "site"), { withFileTypes: true })
        .filter(d => d.isDirectory() && !live.has(d.name))
        .filter(d => {
            try { return readFileSync(join(ROOT, "site", d.name, "index.html"), "utf8").includes(GENERATED_MARK); } catch { return false; }
        })
        .map(d => d.name);
}

/* ---------------------------------------------------------------------- *
 * The installer stylesheet
 *
 * Same join, different target. Every screen preview in design/screens/ repeats
 * the whole shell stylesheet so it can be opened standalone; the renderer needs
 * one file. Merging by first-occurrence gives the shared shell once, followed by
 * whatever each screen adds.
 *
 * Emitted into installer/src/renderer/ because that is what copyRenderer.mjs
 * ships into dist/. The renderer declares no colour of its own — docs/DESIGN-SYSTEM.md §5.
 * ---------------------------------------------------------------------- */

const SCREEN_CSS = join(ROOT, "installer", "src", "renderer", "design.css");

const screenDirs = readdirSync(join(DESIGN, "screens")).filter(name => !name.startsWith("."));
const componentDirs = readdirSync(join(DESIGN, "components")).filter(name => !name.startsWith("."));

const screenStyles = [
    ...screenDirs.map(name => styleOf(readFileSync(join(DESIGN, "screens", name, "index.html"), "utf8"))),
    ...componentDirs.map(name => styleOf(readFileSync(join(DESIGN, "components", name, "index.html"), "utf8")))
];

const rendererCss = `/* GENERATED by scripts/buildSite.mjs from design/. Do not edit by hand.
   Tokens plus the merged shell and component rules, in one file because the
   renderer loads no external stylesheet. Change design/ and rebuild. */

${tokens}

${mergeStyles(screenStyles)}
`;

/**
 * The public pages, for Google and other search engines. The hand-written
 * pages carry no date (a build date would change every build); a generated
 * page carries its own "updated" date, so a new or changed page says so. A
 * noindex page is left out.
 */
const PAGES = [
    ...["", GUIDE_PATH, "privacy/"].map(p => ({ loc: p, lastmod: null })),
    ...pages.filter(p => !p.noindex).map(p => ({ loc: p.slug + "/", lastmod: p.updated }))
];
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${PAGES.map(p => `  <url><loc>${SITE}${p.loc}</loc>${p.lastmod ? `<lastmod>${p.lastmod}</lastmod>` : ""}</url>`).join("\n")}
</urlset>
`;
const robots = `User-agent: *
Allow: /

Sitemap: ${SITE}sitemap.xml
`;

if (process.argv.includes("--check")) {
    const stale = [];
    for (const [path, want] of [[SITEMAP_OUT, sitemap], [ROBOTS_OUT, robots], [GUIDE_OUT, guidePage], [KEY_OUT, INDEXNOW_KEY + "\n"], ...builtPages.map(b => [b.out, b.html])]) {
        let onDisk = null;
        try { onDisk = readFileSync(path, "utf8"); } catch { /* missing counts as stale */ }
        if (onDisk !== want) stale.push("site/" + path.split("/site/")[1]);
    }
    if (readFileSync(OUT, "utf8") !== page) stale.push("site/index.html");
    let privacyOnDisk = null;
    try { privacyOnDisk = readFileSync(PRIVACY_OUT, "utf8"); } catch { /* missing counts as stale */ }
    if (privacyOnDisk !== privacyPage) stale.push("site/privacy/index.html");
    if (readFileSync(SCREEN_CSS, "utf8") !== rendererCss) stale.push("installer/src/renderer/design.css");
    for (const slug of orphanPages()) stale.push(`site/${slug}/ (its source design/site/pages/${slug}.md is gone)`);
    if (stale.length > 0) {
        console.error("Out of date with design/: " + stale.join(", ") + ". Run `pnpm build:site`.");
        process.exit(1);
    }
    console.log("site/ and installer renderer match design/.");
} else {
    writeFileSync(OUT, page);
    mkdirSync(dirname(PRIVACY_OUT), { recursive: true });
    writeFileSync(PRIVACY_OUT, privacyPage);
    writeFileSync(SITEMAP_OUT, sitemap);
    mkdirSync(dirname(GUIDE_OUT), { recursive: true });
    writeFileSync(GUIDE_OUT, guidePage);
    writeFileSync(ROBOTS_OUT, robots);
    writeFileSync(KEY_OUT, INDEXNOW_KEY + "\n");
    for (const b of builtPages) {
        mkdirSync(dirname(b.out), { recursive: true });
        writeFileSync(b.out, b.html);
    }
    for (const slug of orphanPages()) {
        rmSync(join(ROOT, "site", slug), { recursive: true, force: true });
        console.log(`Removed site/${slug}/: its source design/site/pages/${slug}.md is gone.`);
    }
    writeFileSync(SCREEN_CSS, rendererCss);
    console.log(`Wrote site/index.html — ${SECTIONS.length} sections, ${(page.length / 1024).toFixed(1)} KB.`);
    console.log(`Wrote ${builtPages.length} page(s) from design/site/pages.`);
    console.log(`Wrote installer/src/renderer/design.css — ${(rendererCss.length / 1024).toFixed(1)} KB.`);
}
