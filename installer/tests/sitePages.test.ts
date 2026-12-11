/**
 * The data-driven pages (design/site/pages/<slug>.md → site/<slug>/index.html,
 * scripts/sitePages.mjs and scripts/buildSite.mjs).
 *
 * These pages are written by an agent and published with no person in
 * between, so the build is the only reader. Worst cases first: every rule that
 * must stop the build is tried with text built to break exactly it, and the
 * build itself is run (--check, which writes nothing) on a folder of bad pages.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    MAX_SIMILARITY, MIN_WORDS, SLUG_MAX,
    checkPages, ctaHref, externalLinkProblem, parsePage, renderPage, shingles, similarity, words
} from "../../scripts/sitePages.mjs";
import { shouldSkip } from "../../src/userplugins/vcTranslate/skip";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUILD_SITE = join(ROOT, "scripts", "buildSite.mjs");

/** Seeded text: `n` words from a fixed list, different for each seed, with no banned word in the list. */
function prose(seed: number, n = 400): string {
    const vocab = ("server channel message reader language korean spanish hindi japanese chat moving fast slang joke typo " +
        "friend raid stream evening weekend study group voice text line under every word meaning context reply thread " +
        "rules status bio name pronoun profile window settings globe switch account link plan month year price day " +
        "night morning laugh story game match team score sorry thanks hello later tomorrow today really maybe always " +
        "never often quickly slowly loud quiet bright dark green blue red small large long short early late open " +
        "closed busy calm happy tired ready late teacher student lesson homework exam book page note map city river").split(" ");
    // xorshift32: 32-bit integer steps, so no float rounding and no short low-bit cycles.
    let x = (Math.imul(seed + 1, 2654435761) >>> 0) || 1;
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
        x ^= x << 13; x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5; x >>>= 0;
        out.push(vocab[x % vocab.length]!);
    }
    // Sentences of 12 words, so the paragraphs look like paragraphs.
    const sentences: string[] = [];
    for (let i = 0; i < out.length; i += 12) sentences.push(out.slice(i, i + 12).join(" ") + ".");
    return sentences.join(" ");
}

function src(o: { title?: string; description?: string; query?: string; updated?: string; noindex?: string; body?: string; extra?: string } = {}): string {
    const fm = [
        o.title !== "" ? `title: ${o.title ?? "Read a Korean Discord server"}` : "",
        o.description !== "" ? `description: ${o.description ?? "How to follow a fast Korean chat in your own language."}` : "",
        o.query !== "" ? `query: ${o.query ?? "translate korean discord"}` : "",
        o.updated !== "" ? `updated: ${o.updated ?? "2026-11-02"}` : "",
        o.noindex !== undefined ? `noindex: ${o.noindex}` : "",
        o.extra ?? ""
    ].filter(Boolean).join("\n");
    return `---\n${fm}\n---\n${o.body ?? `## Why\n${prose(1)}\n`}`;
}

const err = (f: () => unknown): string => {
    try { f(); } catch (e) { return String((e as Error).message); }
    return "(no error)";
};

describe("a page file that must stop the build", () => {
    it("names the file for a front matter that is not closed, or missing", () => {
        expect(err(() => parsePage("---\ntitle: x\n## body", "korean-chat"))).toBe("design/site/pages/korean-chat.md: the front matter is not closed (no second --- line)");
        expect(err(() => parsePage("## no front matter", "korean-chat"))).toContain("korean-chat.md: line 1: must start with a front matter line ---");
        expect(err(() => parsePage("", "korean-chat"))).toContain("korean-chat.md");
    });

    it("refuses each missing required field, by name", () => {
        for (const field of ["title", "description", "query", "updated"] as const) {
            expect(err(() => parsePage(src({ [field]: "" }), "korean-chat")), field).toContain(`missing "${field}"`);
        }
    });

    it("refuses an unknown key, a key set twice, a bad date and a noindex that is not true or false", () => {
        expect(err(() => parsePage(src({ extra: "author: someone" }), "x"))).toContain('unknown front matter key "author"');
        expect(err(() => parsePage(src({ extra: "title: again" }), "x"))).toContain('"title" is set twice');
        for (const d of ["2026-02-30", "2026-11-2", "yesterday", "2026/11/02"]) expect(err(() => parsePage(src({ updated: d }), "x")), d).toContain("updated must be a real date");
        expect(err(() => parsePage(src({ noindex: "yes" }), "x"))).toContain("noindex must be true or false");
    });

    it("refuses a title or description too long for search results", () => {
        expect(err(() => parsePage(src({ title: "a".repeat(71) }), "x"))).toContain("the title is 71 characters; at most 70");
        expect(err(() => parsePage(src({ description: "a".repeat(161) }), "x"))).toContain("the description is 161 characters; at most 160");
    });

    it("refuses a bad, reserved or too long file name (the download ref must fit the relay's 40 characters)", () => {
        for (const slug of ["Korean", "korean_chat", "-x", "x--y", "x.y", "../x", ""]) expect(err(() => parsePage(src(), slug)), slug).toContain("lowercase letters, digits and single dashes");
        for (const slug of ["privacy", "translate-discord-messages", "buy", "index"]) expect(err(() => parsePage(src(), slug)), slug).toContain("an address the site already uses");
        expect(err(() => parsePage(src(), "a".repeat(SLUG_MAX + 1)))).toContain(`at most ${SLUG_MAX}`);
        expect(("g-" + "a".repeat(SLUG_MAX)).length).toBeLessThanOrEqual(40);
        expect(parsePage(src(), "a".repeat(SLUG_MAX)).slug).toHaveLength(SLUG_MAX);
    });

    it("refuses raw HTML anywhere in the body, and a # heading or a heading deeper than ###, with the line", () => {
        for (const bad of ["<script>alert(1)</script>", "hi <img src=x onerror=alert(1)>", "hi <!-- note -->", "</p>", "<a href=x>y</a>"]) {
            expect(err(() => parsePage(src({ body: `## A\n${prose(2)}\n${bad}\n` }), "x")), bad).toMatch(/x\.md: line 9: raw HTML is not allowed/);
        }
        expect(err(() => parsePage(src({ body: `# Title again\n${prose(2)}` }), "x"))).toContain("only ## and ### headings");
        expect(err(() => parsePage(src({ body: `#### Deep\n${prose(2)}` }), "x"))).toContain("only ## and ### headings");
        expect(err(() => parsePage(src({ body: "\n\n" }), "x"))).toContain("the body is empty");
    });

    it("refuses a source note that is never closed, or has text after its -->, with the line", () => {
        expect(err(() => parsePage(src({ body: `## A\n${prose(2)}\n<!-- source: x.ts:1\nstill open\n` }), "x"))).toBe("design/site/pages/x.md: line 9: a <!-- source note is never closed with -->");
        expect(err(() => parsePage(src({ body: `## A\n${prose(2)}\n<!-- source --> <script>alert(1)</script>\n` }), "x"))).toBe("design/site/pages/x.md: line 9: nothing may follow --> on the line that closes a <!-- source note");
        expect(err(() => parsePage(src({ body: `## A\n<!-- a\nb --> <b>x</b>\n${prose(2)}` }), "x"))).toContain("line 9: nothing may follow -->");
        // Only a note at the very start can hide anything; a body that is all note is empty.
        expect(err(() => parsePage(src({ body: "<!-- only a note -->\n" }), "x"))).toContain("the body is empty");
    });

    it("drops a source note entirely: not on the page, not counted, not checked for banned words", () => {
        const note = "<!-- source: src/userplugins/vcTranslate/link.ts:29 LINK_SCOPES; <script>alert(1)</script> free trial -->";
        const long = "<!--\n  source: relay/src/access.ts:98\n  <img src=x onerror=alert(1)>\n-->";
        const p = parsePage(src({ body: `${note}\n## A\nFirst half of a line,\n${long}\nsecond half. ${prose(4)}\n<!---->\n- one\n<!-- between items -->\n- two\n` }), "x");
        expect(p.blocks.map(b => b.kind)).toEqual(["h2", "p", "list"]);
        expect(p.blocks[1]!.text.startsWith("First half of a line, second half.")).toBe(true);
        expect((p.blocks[2] as { items: unknown[] }).items).toHaveLength(2);
        const html = renderPage(p, { site: "https://subline.page/", tokens: "", styles: "", pingScript: "" });
        expect(html.split("<!--")).toHaveLength(2); // only the GENERATED mark
        for (const gone of ["source:", "access.ts", "onerror", "alert(1)", "vcTranslate"]) expect(html, gone).not.toContain(gone);
        expect(checkPages([p])).toEqual([]);
        expect(words(p.text)).not.toContain("source");
    });

    it("refuses a link that is not https or a path on this site", () => {
        for (const url of ["https://x.example/\"onmouseover=alert", "http://example.com", "javascript:alert(1)", "data:text/html,x", "//evil.example", "../privacy/", "mailto:a@b.c"]) {
            expect(err(() => parsePage(src({ body: `## A\nSee [this](${url}) now. ${prose(2)}` }), "x")), url).toMatch(/x\.md: line 8: link ".*" must start with https:\/\//);
        }
    });

    it("escapes every piece of text, so a page can never carry markup", () => {
        const p = parsePage(src({ title: 'A "quoted" & <odd> title', body: `## 1 > 0 & "q"\nA **bold < b** and [x & y](https://example.com/?a=1&b=2) ${prose(3)}` }), "x");
        const html = renderPage(p, { site: "https://subline.page/", tokens: "", styles: "", pingScript: "" });
        expect(html).toContain("<title>A &quot;quoted&quot; &amp; &lt;odd&gt; title · Subline</title>");
        expect(html).toContain("<h2>1 &gt; 0 &amp; &quot;q&quot;</h2>");
        expect(html).toContain('<a href="https://example.com/?a=1&amp;b=2" rel="noopener">x &amp; y</a>');
        expect(html).not.toContain("<odd>");
    });
});

describe("the rules across pages (checkPages)", () => {
    const page = (slug: string, o: Parameters<typeof src>[0] = {}) => parsePage(src(o), slug);

    it("passes good, distinct pages", () => {
        expect(checkPages([page("one", { body: `## A\n${prose(11)}` }), page("two", { body: `## B\n${prose(12)}` })])).toEqual([]);
    });

    it("refuses every banned word in the title, description or body, naming the file and the word", () => {
        const cases: Array<[string, string]> = [
            ["Free Korean translation", 'the word "free"'],
            ["Start your trial today", 'the word "trial"'],
            ["Install the VcTranslate tool", "the name VcTranslate"],
            ["Get the plugin", 'the word "plugin"'],
            ["Discord plug-ins compared", 'the word "plugin"'],
            ["Fast — and right", "an em dash"],
            ["Only $4.99", "the old $4.99 price"]
        ];
        for (const [title, why] of cases) {
            const errors = checkPages([page("x", { title })]);
            expect(errors, title).toEqual([expect.stringContaining(`design/site/pages/x.md: the title has ${why}`)]);
        }
        expect(checkPages([page("x", { description: "It is free." })])[0]).toContain('the description has the word "free"');
        expect(checkPages([page("x", { body: `## A\n${prose(4)} Trials end.` })])[0]).toContain('the body has the word "trial"');
        // Not banned: words that merely contain one.
        expect(checkPages([page("x", { body: `## A\nfreedom freely industrial plugged ${prose(4)}` })])).toEqual([]);
        // A link's address is not visible text; its words are.
        expect(checkPages([page("x", { body: `## A\nSee [this guide](https://support.discord.com/free-trial). ${prose(4)}` })])).toEqual([]);
        expect(checkPages([page("x", { body: `## A\nSee [a free tool](https://discord.com/). ${prose(4)}` })])[0]).toContain('the word "free"');
    });

    it("refuses a link to any site not on the list, and any link to a file to download, naming file, line and host", () => {
        // A page written after reading a hostile page: a fake download, a look-alike host, a hidden host.
        const bad: Array<[string, RegExp]> = [
            ["https://evil.example/Subline-Setup.exe", /names a file to download; link to \/#downloads instead/],
            ["https://evil.example/subline", /goes to evil\.example\/subline, which is not a site a page may link to/],
            ["https://github.com/subline-page/subline/releases/download/v0.2.9/Subline-0.2.9-mac.dmg", /names a file to download/],
            ["https://github.com/subline-page/subline/archive/main.ZIP", /names a file to download/],
            ["https://github.com/evil/subline", /goes to github\.com\/evil\/subline/],
            ["https://github.com/subline-pagex/x", /goes to github\.com\/subline-pagex\/x/],
            ["https://github.com.evil.example/subline-page/", /goes to github\.com\.evil\.example/],
            ["https://github.com@evil.example/subline-page/", /must be a plain https address/],
            ["https://discord.com:8443/", /must be a plain https address/],
            ["https://subline.page.evil.example/", /goes to subline\.page\.evil\.example/],
            ["https://chromewebstore.google.com/detail/other-extension/abcdefghijklmnopabcdefghijklmnop", /goes to chromewebstore\.google\.com/],
            ["https://chromewebstore.google.com/detail/eenbmffpbhjoadmigpnhidcoafmcncaax", /goes to chromewebstore\.google\.com/],
            ["https://xn--dscord-6ya.com/", /is not a site a page may link to/]
        ];
        for (const [url, why] of bad) {
            const errors = checkPages([page("x", { body: `## A\nSee [this](${url}) now. ${prose(4)}` })]);
            expect(errors, url).toHaveLength(1);
            expect(errors[0], url).toMatch(/^design\/site\/pages\/x\.md: line \d+: link "/);
            expect(errors[0], url).toMatch(why);
        }
        for (const url of [
            "https://github.com/subline-page/vctranslate", "https://github.com/Vendicated/Vencord",
            "https://chromewebstore.google.com/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa",
            "https://chromewebstore.google.com/detail/eenbmffpbhjoadmigpnhidcoafmcncaa",
            "https://www.virustotal.com/gui/file/1441a9cf2ad09a1810e2809323e338a193cbb0f3c75b6b8ed3b29e5ffcf25f0d",
            "https://vencord.dev/", "https://discord.com/terms", "https://support.discord.com/hc/en-us", "https://policies.google.com/privacy",
            "https://subline.page/privacy/"
        ]) expect(checkPages([page("x", { body: `## A\nSee [this](${url}) now. ${prose(4)}` })]), url).toEqual([]);
        expect(externalLinkProblem("https://x.example/%E0")).toBe("has a broken %-escape in its path");
    });

    it(`refuses a body under ${MIN_WORDS} words, counting only the body`, () => {
        const short = page("x", { body: `## A\n${prose(5, MIN_WORDS - 2)}` }); // + "A" heading = MIN_WORDS - 1
        expect(words(short.text)).toHaveLength(MIN_WORDS - 1);
        expect(checkPages([short])).toEqual([`design/site/pages/x.md: the body has ${MIN_WORDS - 1} words; at least ${MIN_WORDS}`]);
        const enough = page("x", { body: `## A\n${prose(5, MIN_WORDS - 1)}` });
        expect(checkPages([enough])).toEqual([]);
    });

    it(`refuses a near copy (5-word runs, Jaccard over ${MAX_SIMILARITY}) of another page or of a hand-written page`, () => {
        const base = prose(21, 600);
        const w = base.split(" ");
        // Change every 12th word: 7 in 12 of the 5-word runs survive (Jaccard about 0.41).
        const near = w.map((x, i) => (i % 12 === 0 ? "zebra" + i : x)).join(" ");
        const a = page("aaa", { body: `## A\n${base}` });
        const b = page("bbb", { body: `## B\n${near}` });
        expect(similarity(shingles(a.text), shingles(b.text))).toBeGreaterThan(MAX_SIMILARITY);
        const errors = checkPages([a, b]);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/^design\/site\/pages\/aaa\.md: too close to design\/site\/pages\/bbb\.md \(\d+% of 5-word runs shared; at most 35%\)/);
        expect(checkPages([b], [{ name: "the guide", path: "translate-discord-messages/", text: base }])[0]).toContain("too close to the guide");
        // A page that shares a few phrases is fine.
        const some = w.map((x, i) => (i % 3 === 0 ? "zebra" + i : x)).join(" ");
        expect(similarity(shingles(base), shingles(some))).toBeLessThan(MAX_SIMILARITY);
    });

    it("refuses a link to a page that does not exist, and allows every page that does", () => {
        const fixed = [{ name: "the guide", path: "translate-discord-messages/", text: "" }, { name: "privacy", path: "privacy/", text: "" }];
        const ok = page("one", { body: `## A\n[g](/translate-discord-messages/) [p](/privacy/#try) [h](/) [t](/two/) [t2](/two) [d](/#downloads) ${prose(6)}` });
        expect(checkPages([ok, page("two", { body: `## B\n${prose(7)}` })], fixed)).toEqual([]);
        const bad = page("one", { body: `## A\n${prose(6)}\nSee [gone](/gone-page/).` });
        expect(checkPages([bad], fixed)).toEqual(['design/site/pages/one.md: line 9: link "/gone-page/" goes to no page on this site']);
    });

    it("checks 200 pages in reasonable time (every pair is compared)", () => {
        const many = Array.from({ length: 200 }, (_, i) => page(`page-${i}`, { body: `## A\n${prose(100 + i, 500)}` }));
        const t = Date.now();
        expect(checkPages(many)).toEqual([]);
        expect(Date.now() - t).toBeLessThan(15_000);
    });
});

describe("the rendered page", () => {
    const p = parsePage(src({ body: `## Reading fast chats\n${prose(8)}\n\n- one *point*\n- two \`code\`\n\n1. first\n2. second\n\n> A note.\n\n### Smaller\nText.` }), "korean-chat");
    const html = renderPage(p, { site: "https://subline.page/", tokens: "TOKENS", styles: "STYLES", pingScript: "<script>PING</script>" });

    it("has its own address, the icons, the share image and the download button with this page as the source", () => {
        expect(html).toContain('<link rel="canonical" href="https://subline.page/korean-chat/">');
        expect(html).toContain('<meta property="og:url" content="https://subline.page/korean-chat/">');
        expect(html).toContain('<link rel="icon" href="/favicon.ico"');
        expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">');
        expect(html).toContain('<meta property="og:image" content="https://subline.page/og.png?v=2">');
        expect(ctaHref("korean-chat")).toBe("/?ref=g-korean-chat#downloads");
        expect(html).toContain('<a class="btn btn-primary" href="/?ref=g-korean-chat#downloads">Get Subline</a>');
        expect(html.match(/class="btn btn-primary"/g)).toHaveLength(1);
        expect(html).toContain("<script>PING</script>");
        expect(html).not.toContain('name="robots"');
    });

    it("renders the allowed marks", () => {
        expect(html).toContain("<h2>Reading fast chats</h2>");
        expect(html).toContain("<ul>\n<li>one <em>point</em></li>\n<li>two <code>code</code></li>\n</ul>");
        expect(html).toContain("<ol>\n<li>first</li>\n<li>second</li>\n</ol>");
        expect(html).toContain('<p class="pg-note">A note.</p>');
        expect(html).toContain("<h3>Smaller</h3>\n<p>Text.</p>");
    });

    it("says the price and what Subline does in the same words as the site, with no banned word", () => {
        expect(html).toContain("Subline translates any language into yours, right under each message in Discord, as it arrives. Only you see it.");
        expect(html).toContain("7 days of AI included, from your first translation. Then <strong>$1.99 a month</strong>, or <strong>$9.99 a year</strong>.");
        const text = html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");
        expect(text).not.toMatch(/\bfree\b|\btrial\b|VcTranslate|\bplugins?\b|—/i);
    });

    it("marks a noindex page for search engines", () => {
        const hidden = renderPage(parsePage(src({ noindex: "true" }), "x"), { site: "https://subline.page/", tokens: "", styles: "", pingScript: "" });
        expect(hidden).toContain('<meta name="robots" content="noindex">');
    });
});

describe("the build with pages (scripts/buildSite.mjs --check, which writes nothing)", () => {
    function check(files: Record<string, string>) {
        const dir = mkdtempSync(join(tmpdir(), "subline-pages-"));
        for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
        return spawnSync(process.execPath, [BUILD_SITE, "--check"], { env: { ...process.env, SUBLINE_PAGES_DIR: dir }, encoding: "utf8" });
    }

    it("stops on bad pages, listing every problem with its file, before anything is compared", () => {
        const r = check({
            "good-one.md": src({ body: `## A\n${prose(31)}` }),
            "short-one.md": src({ body: "## A\nToo short." }),
            "Bad Name.md": src(),
            "open-one.md": "---\ntitle: x\n",
            "free-one.md": src({ title: "Free translation", body: `## A\n${prose(32)}` }),
            "notes.txt": "not a page"
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("design/site/pages: 4 problem(s). Nothing was built.");
        expect(r.stderr).toContain("design/site/pages/short-one.md: the body has 3 words; at least 350");
        expect(r.stderr).toContain("design/site/pages/Bad Name.md: the file name must be lowercase");
        expect(r.stderr).toContain("design/site/pages/open-one.md: the front matter is not closed");
        expect(r.stderr).toContain('design/site/pages/free-one.md: the title has the word "free"');
        expect(r.stderr).not.toContain("good-one");
    });

    it("builds an empty folder: no page problem, and every page main has is then reported as removed", () => {
        // Runs on main after pages exist too (the site autodeploy runs this file), so it compares with them.
        const real = readdirSync(join(ROOT, "design", "site", "pages")).filter(n => n.endsWith(".md")).map(n => n.slice(0, -3));
        const r = check({});
        expect(r.stderr).not.toContain("problem(s)");
        if (real.length === 0) {
            expect(r.stderr).toBe("");
            expect(r.status).toBe(0);
        } else {
            expect(r.status).toBe(1);
            for (const slug of real) expect(r.stderr).toContain(`site/${slug}/ (its source design/site/pages/${slug}.md is gone)`);
        }
    });

    it("reports a good page as missing from site/ until it is built (so main always matches --check)", () => {
        const r = check({ "korean-chat.md": src({ body: `## A\n${prose(33)}` }) });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("site/korean-chat/index.html");
        expect(r.stderr).toContain("site/sitemap.xml");
    });
});

describe("the sitemap and the IndexNow key file", () => {
    it("lists the hand-written pages without a date, and writes the key file at the site root", async () => {
        const sitemap = readFileSync(join(ROOT, "site", "sitemap.xml"), "utf8");
        for (const p of ["", "translate-discord-messages/", "privacy/"]) expect(sitemap).toContain(`<url><loc>https://subline.page/${p}</loc></url>`);
        const { INDEXNOW_KEY, KEY_FILE } = await import("../../scripts/indexnow.mjs");
        expect(INDEXNOW_KEY).toMatch(/^[0-9a-f]{32}$/);
        expect(readFileSync(join(ROOT, "site", KEY_FILE), "utf8")).toBe(INDEXNOW_KEY + "\n");
    });
});

describe("claims the published pages make about Subline (design/site/pages, growth/stores)", () => {
    const dir = join(ROOT, "design", "site", "pages");
    const pages = readdirSync(dir).filter(n => n.endsWith(".md")).map(n => ({ name: n, text: readFileSync(join(dir, n), "utf8").replace(/^<!--[\s\S]*?^-->$/gm, "") }));
    const chrome = readFileSync(join(ROOT, "growth", "stores", "chrome.md"), "utf8");

    it("never says the sign-in always shows Discord's window: on another computer it is reused with no window (link.ts silentLinkAttempt)", () => {
        expect(pages.length).toBeGreaterThan(0);
        for (const p of pages) {
            for (const m of p.text.matchAll(/[^.\n]*Discord shows its own Authorize window/g)) expect(m[0], p.name).toMatch(/The first time, Discord shows/);
            expect(p.text, p.name).not.toMatch(/The one request Subline makes to Discord/i);
            expect(p.text, p.name).not.toMatch(/never automates anything(?! in your chats)/i);
            expect(p.text, p.name).not.toMatch(/automates anything in Discord/i);
        }
    });

    it("never says the server keeps no message text without the ⚡ exception the privacy page gives", () => {
        const clause = "For a ⚡ translation without AI, it keeps only a scrambled form of the text for up to 3 days, so the same message is not counted twice.";
        for (const [name, text] of [...pages.map(p => [p.name, p.text] as const), ["growth/stores/chrome.md", chrome] as const]) {
            for (const m of text.matchAll(/[^\n]*server does not (?:store|keep) (?:the )?messages?[^\n]*/gi)) expect(m[0], name).toContain(clause);
        }
        expect(chrome).toContain(clause);
    });

    it("says the Mac app is signed by its developer, not by Apple", () => {
        for (const p of pages) expect(p.text, p.name).not.toMatch(/signed and notarized by Apple/i);
    });

    it("calls a line English chat shorthand only when the local check really keeps it on the computer (skip.ts)", () => {
        // General rules only: the agent may rewrite these pages, so no sentence is pinned.
        for (const p of pages) {
            for (const m of p.text.matchAll(/"([^"]+)" is English chat shorthand/g)) {
                expect(shouldSkip(m[1]!, false, "en"), `${p.name}: "${m[1]}"`).toBe(true);
            }
        }
        expect(shouldSkip("lol ok", false, "en")).toBe(false); // why the example changed
    });
});

describe("page languages", () => {
    const site = { site: "https://subline.page/", tokens: "", styles: "", pingScript: "" };

    it("an English page is the default: lang en and the English frame", () => {
        const p = parsePage(src(), "read-korean");
        expect(p.lang).toBe("en");
        const html = renderPage(p, site);
        expect(html).toContain('<html lang="en">');
        expect(html).toContain(">Get Subline</a>");
    });

    it("a Spanish page gets lang es and the Spanish frame, with the same button address", () => {
        const p = parsePage(src({ extra: "lang: es" }), "leer-coreano");
        const html = renderPage(p, site);
        expect(html).toContain('<html lang="es">');
        expect(html).toContain(">Consigue Subline</a>");
        expect(html).toContain("1,99 US$ al mes");
        expect(html).toContain(`href="${ctaHref("leer-coreano")}"`);
        expect(html).not.toContain("Get Subline");
    });

    it("a language Subline has no frame for is refused", () => {
        expect(() => parsePage(src({ extra: "lang: xx" }), "x-page")).toThrow(/lang must be one of/);
    });

    it("the words for free are refused in that language", () => {
        const es = parsePage(src({ extra: "lang: es", body: `## Por qué\n${prose(3)} es gratis.\n` }), "es-page");
        expect(checkPages([es]).join("\n")).toMatch(/gratis/);
        const pt = parsePage(src({ extra: "lang: pt", body: `## Por quê\n${prose(4)} é grátis.\n` }), "pt-page");
        expect(checkPages([pt]).join("\n")).toMatch(/grátis/);
        const pt2 = parsePage(src({ extra: "lang: pt", body: `## Por quê\n${prose(5)} um teste gratuito.\n` }), "pt-page-2");
        expect(checkPages([pt2]).join("\n")).toMatch(/grátis|gratuito/);
    });

    it("English free and trial stay refused on every language's page", () => {
        const es = parsePage(src({ extra: "lang: es", body: `## Por qué\n${prose(6)} free trial.\n` }), "es-free");
        const out = checkPages([es]).join("\n");
        expect(out).toMatch(/"free"/);
        expect(out).toMatch(/"trial"/);
    });
});
