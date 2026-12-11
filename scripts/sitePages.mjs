/**
 * The site's data-driven pages: design/site/pages/<slug>.md, built into
 * site/<slug>/index.html by scripts/buildSite.mjs.
 *
 * Pure: no file system, no network. buildSite.mjs reads the files and hands
 * the text in, so a test runs the same checks on any text it likes.
 *
 * A page file is front matter, then a body:
 *
 *   ---
 *   title: How to read Korean Discord servers
 *   description: One line for search results, 160 characters at most.
 *   query: translate korean discord
 *   updated: 2026-11-02
 *   noindex: false
 *   ---
 *   ## A heading
 *   A paragraph, with **bold**, *italic*, `code` and [a link](https://github.com/subline-page/vctranslate).
 *
 * The body allows only `##`, `###`, paragraphs, `-` and `1.` lists, `> ` notes
 * and the inline marks above. Raw HTML is refused and every piece of text is
 * escaped, so a page file can never put markup or script on the site. The
 * one exception is a source note: lines from `<!--` to `-->`, starting and
 * ending a line, which say where a claim was checked. They are dropped and
 * never published.
 *
 * WHY THE BUILD REFUSES INSTEAD OF WARNING. These pages are written by an
 * agent and published by a workflow with no person in between. Every rule
 * below is one a person would otherwise have to catch by reading: the words
 * Subline never uses, a page so close to another that search engines treat it
 * as a copy (5-word shingles, Jaccard over 0.35), a page too thin to be worth
 * an address (under 350 words), a link to a page that does not exist, a link
 * to a site not in LINK_HOSTS or to a file to download (an agent that read a
 * hostile page must not put a fake download on subline.page). A failed build
 * publishes nothing, and its message names the file and the rule.
 */

/** Front matter keys. Every one but noindex is required. */
export const PAGE_FIELDS = ["title", "description", "query", "updated", "noindex", "lang"];
const REQUIRED = ["title", "description", "query", "updated"];

/**
 * The relay keeps at most 40 characters of a ?ref= (relay/src/funnel.ts
 * REF_MAX_CHARS). The button's ref is "g-" + slug, so a slug of up to 38
 * characters is always counted under its own name, never as "other".
 */
export const SLUG_MAX = 38;
export const TITLE_MAX = 70;
export const DESCRIPTION_MAX = 160;
export const MIN_WORDS = 350;
export const SHINGLE_WORDS = 5;
export const MAX_SIMILARITY = 0.35;

/** Addresses the site already uses, or used, for something else. */
export const RESERVED_SLUGS = new Set(["privacy", "translate-discord-messages", "buy", "guides", "index", "thanks", "pricing", "downloads"]);

/**
 * Words Subline never uses where a visitor reads (copy rules): no "free" or
 * "trial" (0.2.9 sells 7 days of AI, then a plan), never the internal name
 * VcTranslate, never "plugin" (settings are Discord's own Subline section),
 * no em dash (site style), no ≈ line and no old Automatic price (0.2.9).
 */
export const FORBIDDEN = [
    { re: /\bfree\b/i, why: 'the word "free"' },
    { re: /\btrials?\b/i, why: 'the word "trial"' },
    { re: /vctranslate/i, why: "the name VcTranslate" },
    { re: /\bplug-?ins?\b/i, why: 'the word "plugin"' },
    { re: /—/, why: "an em dash (—)" },
    { re: /≈/, why: "the ≈ sign" },
    { re: /\$4\.99/, why: "the old $4.99 price" }
];

/**
 * The language a page is written in (front matter lang, default en). Each one
 * carries the words of the page frame (date line, the Subline box, the button)
 * and the words Subline never uses in that language: no "free" or "trial" in
 * any language, same rule as FORBIDDEN.
 */
export const LANGS = {
    en: {
        updated: "Updated",
        ctaTitle: "Subline: every message, already translated",
        ctaText: "Subline translates any language into yours, right under each message in Discord, as it arrives. Only you see it.",
        ctaPrice: "7 days of AI included, from your first translation. Then <strong>$1.99 a month</strong>, or <strong>$9.99 a year</strong>.",
        ctaButton: "Get Subline",
        forbidden: []
    },
    es: {
        updated: "Actualizado",
        ctaTitle: "Subline: cada mensaje, ya traducido",
        ctaText: "Subline traduce cualquier idioma al tuyo, justo debajo de cada mensaje de Discord, en cuanto llega. Solo lo ves tú.",
        ctaPrice: "7 días de IA incluidos desde tu primera traducción. Después, <strong>1,99 US$ al mes</strong> o <strong>9,99 US$ al año</strong>.",
        ctaButton: "Consigue Subline",
        forbidden: [{ re: /\bgratis\b|\bgratuit[oa]s?\b|\bprueba gratuita\b/i, why: 'the word "gratis/gratuito"' }]
    },
    pt: {
        updated: "Atualizado",
        ctaTitle: "Subline: cada mensagem, já traduzida",
        ctaText: "O Subline traduz qualquer idioma para o seu, logo abaixo de cada mensagem do Discord, assim que ela chega. Só você vê.",
        ctaPrice: "7 dias de IA incluídos a partir da primeira tradução. Depois, <strong>US$ 1,99 por mês</strong> ou <strong>US$ 9,99 por ano</strong>.",
        ctaButton: "Baixar o Subline",
        forbidden: [{ re: /gr[aá]tis|\bgratuit[oa]s?\b|\bteste gr[aá]tis\b|\bper[ií]odo de teste\b/i, why: 'the word "grátis/gratuito"' }]
    },
    ja: {
        updated: "更新日",
        ctaTitle: "Subline: すべてのメッセージを、すぐ自分の言語で",
        ctaText: "Subline は、Discord のメッセージが届いた瞬間に、その真下へあなたの言語の翻訳を表示します。見えるのはあなただけです。",
        ctaPrice: "最初の翻訳から7日間は AI 翻訳が含まれます。その後は<strong>月額 US$1.99</strong>、または<strong>年額 US$9.99</strong>です。",
        ctaButton: "Subline を入手",
        forbidden: [{ re: /無料|フリー|トライアル|お試し/, why: 'the word "無料/トライアル"' }]
    },
    ko: {
        updated: "업데이트",
        ctaTitle: "Subline: 모든 메시지를 바로 내 언어로",
        ctaText: "Subline은 디스코드 메시지가 도착하는 즉시, 바로 아래에 내 언어로 번역을 보여 줍니다. 나만 볼 수 있습니다.",
        ctaPrice: "첫 번역부터 7일 동안 AI 번역이 포함됩니다. 이후에는 <strong>월 US$1.99</strong> 또는 <strong>연 US$9.99</strong>입니다.",
        ctaButton: "Subline 받기",
        forbidden: [{ re: /무료|공짜|체험/, why: 'the word "무료/체험"' }]
    },
    tr: {
        updated: "Güncellendi",
        ctaTitle: "Subline: her mesaj, hemen çevrilmiş",
        ctaText: "Subline, Discord'da gelen her mesajın hemen altına, mesaj gelir gelmez kendi dilinde çeviriyi koyar. Yalnızca sen görürsün.",
        ctaPrice: "İlk çeviriden itibaren 7 gün yapay zeka çevirisi dahildir. Sonrasında <strong>ayda 1,99 ABD doları</strong> ya da <strong>yılda 9,99 ABD doları</strong>.",
        ctaButton: "Subline'ı edin",
        forbidden: [{ re: /[üÜ]cretsiz|bedava|deneme/i, why: 'the word "ücretsiz/bedava/deneme"' }]
    },
    vi: {
        updated: "Cập nhật",
        ctaTitle: "Subline: mỗi tin nhắn, dịch ngay",
        ctaText: "Subline dịch mọi ngôn ngữ sang ngôn ngữ của bạn, ngay bên dưới từng tin nhắn Discord, vừa nhận là có. Chỉ mình bạn thấy.",
        ctaPrice: "Gói dịch AI 7 ngày đã bao gồm, tính từ lần dịch đầu tiên. Sau đó là <strong>1,99 USD mỗi tháng</strong> hoặc <strong>9,99 USD mỗi năm</strong>.",
        ctaButton: "Tải Subline",
        forbidden: [{ re: /miễn phí|dùng thử/i, why: 'the word "miễn phí/dùng thử"' }]
    },
    ru: {
        updated: "Обновлено",
        ctaTitle: "Subline: каждое сообщение уже переведено",
        ctaText: "Subline переводит любой язык на ваш и показывает перевод прямо под каждым сообщением в Discord, как только оно приходит. Видите его только вы.",
        ctaPrice: "Первые 7 дней ИИ-перевода включены, считая с первого перевода. Дальше <strong>1,99 доллара США в месяц</strong> или <strong>9,99 доллара США в год</strong>.",
        ctaButton: "Скачать Subline",
        forbidden: [{ re: /бесплатн|пробн|триал/i, why: 'the word "бесплатно/пробный"' }]
    },
    de: {
        updated: "Aktualisiert",
        ctaTitle: "Subline: jede Nachricht, schon übersetzt",
        ctaText: "Subline übersetzt jede Sprache in deine, direkt unter jeder Discord-Nachricht, sobald sie ankommt. Nur du siehst sie.",
        ctaPrice: "Die ersten 7 Tage KI-Übersetzung sind enthalten, ab deiner ersten Übersetzung. Danach <strong>1,99 US-Dollar im Monat</strong> oder <strong>9,99 US-Dollar im Jahr</strong>.",
        ctaButton: "Subline holen",
        forbidden: [{ re: /kostenlos|gratis|kostenfrei|testphase|testversion|probezeit|probeabo/i, why: 'the word "kostenlos/gratis/Test"' }]
    },
    fr: {
        updated: "Mis à jour",
        ctaTitle: "Subline : chaque message, déjà traduit",
        ctaText: "Subline traduit n'importe quelle langue dans la vôtre, juste sous chaque message Discord, dès son arrivée. Vous seul la voyez.",
        ctaPrice: "Les 7 premiers jours de traduction par IA sont inclus, à partir de votre première traduction. Ensuite, <strong>1,99 $US par mois</strong> ou <strong>9,99 $US par an</strong>.",
        ctaButton: "Obtenir Subline",
        forbidden: [{ re: /gratuit|gratos|offert|essai/i, why: 'the word "gratuit/essai"' }]
    },
    id: {
        updated: "Diperbarui",
        ctaTitle: "Subline: setiap pesan, langsung diterjemahkan",
        ctaText: "Subline menerjemahkan bahasa apa pun ke bahasamu, tepat di bawah setiap pesan Discord, begitu pesan masuk. Hanya kamu yang melihatnya.",
        ctaPrice: "7 hari terjemahan AI sudah termasuk, dihitung dari terjemahan pertamamu. Setelah itu <strong>US$1,99 per bulan</strong> atau <strong>US$9,99 per tahun</strong>.",
        ctaButton: "Dapatkan Subline",
        forbidden: [{ re: /gratis|cuma-cuma|percobaan|uji coba/i, why: 'the word "gratis/percobaan"' }]
    }
};

/**
 * The only sites a page may link to, each with the path it must start with
 * ("" for any). Downloads of Subline go through the home page (/#downloads),
 * never a page's own link. Add a site here, in main's code, by hand.
 */
export const LINK_HOSTS = [
    ["subline.page", ""],
    ["github.com", "/subline-page/"],
    ["github.com", "/Vendicated/"],
    ["chromewebstore.google.com", "/detail/eenbmffpbhjoadmigpnhidcoafmcncaa"],
    ["chromewebstore.google.com", "/detail/subline/eenbmffpbhjoadmigpnhidcoafmcncaa"],
    ["www.virustotal.com", "/gui/"],
    ["vencord.dev", ""],
    ["discord.com", ""],
    ["support.discord.com", ""],
    ["policies.google.com", ""]
];

/** A path that names a file to download or run: refused on every site. */
const DOWNLOAD_FILE = /\.(?:exe|msi|msix|dmg|pkg|app|zip|7z|rar|tar|gz|tgz|xz|bz2|apk|ipa|deb|rpm|appimage|sh|bat|cmd|ps1|scr|jar|crx|xpi|iso|img)$/i;

/** Why an https link may not be on a page, or null when it may. */
export function externalLinkProblem(url) {
    let u;
    try { u = new URL(url); } catch { return "is not a valid address"; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return "must be a plain https address, with no name, password or port";
    let path;
    try { path = decodeURIComponent(u.pathname); } catch { return "has a broken %-escape in its path"; }
    if (DOWNLOAD_FILE.test(path)) return "names a file to download; link to /#downloads instead";
    const host = u.hostname.toLowerCase();
    // A prefix ending in "/" is a folder; any other is a whole path segment.
    const under = prefix => prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(prefix + "/");
    const ok = LINK_HOSTS.some(([h, prefix]) => host === h && under(prefix));
    return ok ? null : `goes to ${host}${path}, which is not a site a page may link to (LINK_HOSTS in scripts/sitePages.mjs)`;
}

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** HTML-escape text for an element or an attribute. */
export function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A real calendar date written YYYY-MM-DD. */
function isDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s + "T00:00:00Z");
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Parse one page file. Returns the page, or throws an Error whose message
 * starts with the file name (and the line, where there is one).
 */
export function parsePage(src, slug) {
    const file = `design/site/pages/${slug}.md`;
    const fail = (msg, line) => { throw new Error(`${file}${line ? `: line ${line}` : ""}: ${msg}`); };
    if (typeof src !== "string") fail("could not be read");
    if (!SLUG_RE.test(slug)) fail("the file name must be lowercase letters, digits and single dashes (for example how-to-x.md)");
    if (slug.length > SLUG_MAX) fail(`the file name is ${slug.length} characters; at most ${SLUG_MAX}, so the download button's ref is counted under its own name`);
    if (RESERVED_SLUGS.has(slug)) fail(`"${slug}" is an address the site already uses`);

    const lines = src.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
    if (lines[0] !== "---") fail("must start with a front matter line ---", 1);
    const end = lines.indexOf("---", 1);
    if (end < 0) fail("the front matter is not closed (no second --- line)");

    const meta = {};
    for (let i = 1; i < end; i++) {
        const line = lines[i];
        if (line.trim() === "") continue;
        const m = /^([a-z]+):\s*(.*)$/.exec(line);
        if (!m) fail("front matter lines are key: value", i + 1);
        const [, key, raw] = m;
        if (!PAGE_FIELDS.includes(key)) fail(`unknown front matter key "${key}" (allowed: ${PAGE_FIELDS.join(", ")})`, i + 1);
        if (key in meta) fail(`"${key}" is set twice`, i + 1);
        let value = raw.trim();
        if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
        meta[key] = value;
    }
    for (const key of REQUIRED) if (!meta[key]) fail(`missing "${key}" in the front matter`);
    if (meta.title.length > TITLE_MAX) fail(`the title is ${meta.title.length} characters; at most ${TITLE_MAX}`);
    if (meta.description.length > DESCRIPTION_MAX) fail(`the description is ${meta.description.length} characters; at most ${DESCRIPTION_MAX}`);
    if (!isDate(meta.updated)) fail(`updated must be a real date written YYYY-MM-DD, not "${meta.updated}"`);
    if (meta.noindex !== undefined && meta.noindex !== "true" && meta.noindex !== "false") fail(`noindex must be true or false, not "${meta.noindex}"`);
    if (meta.lang !== undefined && !Object.hasOwn(LANGS, meta.lang)) fail(`lang must be one of ${Object.keys(LANGS).join(", ")}, not "${meta.lang}"`);

    const blocks = parseBody(lines.slice(end + 1), end + 2, fail);
    if (blocks.length === 0) fail("the body is empty");
    const bodyText = blocks.map(b => b.kind === "list" || b.kind === "olist" ? b.items.map(i => i.text).join("\n") : b.text).join("\n\n");
    return {
        slug,
        file,
        title: meta.title,
        description: meta.description,
        query: meta.query,
        updated: meta.updated,
        noindex: meta.noindex === "true",
        lang: meta.lang ?? "en",
        blocks,
        links: blocks.flatMap(b => b.kind === "list" || b.kind === "olist" ? b.items.flatMap(i => i.links) : b.links),
        /** What a visitor reads in the body: the marks and link targets taken out. */
        text: bodyText
    };
}

/**
 * The body as blocks. Each inline piece is checked here, so a bad line is
 * named by its line number.
 */
function parseBody(lines, firstLine, fail) {
    const blocks = [];
    let para = null;
    let list = null;
    const close = () => { para = null; list = null; };
    let comment = 0;
    lines.forEach((line, i) => {
        const n = firstLine + i;
        const trimmed = line.trim();
        // A source note: whole lines from <!-- to -->, dropped before anything
        // else sees them. It never reaches the page, the word count or the
        // banned-word check (a note may cite src/userplugins/... by path).
        if (!comment && trimmed.startsWith("<!--")) comment = n;
        if (comment) {
            const end = trimmed.indexOf("-->", n === comment ? 4 : 0);
            if (end < 0) return;
            if (end + 3 !== trimmed.length) fail("nothing may follow --> on the line that closes a <!-- source note", n);
            comment = 0;
            return;
        }
        if (trimmed === "") { close(); return; }
        if (/<[A-Za-z!\/?]/.test(line)) fail("raw HTML is not allowed; use the page marks (##, -, **bold**, [text](url))", n);
        let m;
        if ((m = /^(#{1,6})\s+(.+)$/.exec(trimmed))) {
            if (m[1].length !== 2 && m[1].length !== 3) fail("only ## and ### headings are allowed (the title is the page's one # heading)", n);
            close();
            blocks.push({ kind: m[1].length === 2 ? "h2" : "h3", ...inline(m[2], n, fail) });
            return;
        }
        if ((m = /^-\s+(.+)$/.exec(trimmed)) || (m = /^\d+\.\s+(.+)$/.exec(trimmed))) {
            const kind = /^-/.test(trimmed) ? "list" : "olist";
            para = null;
            if (!list || list.kind !== kind) { list = { kind, items: [] }; blocks.push(list); }
            list.items.push(inline(m[1], n, fail));
            return;
        }
        if ((m = /^>\s?(.*)$/.exec(trimmed))) {
            close();
            blocks.push({ kind: "note", ...inline(m[1], n, fail) });
            return;
        }
        list = null;
        if (para) {
            const more = inline(trimmed, n, fail);
            para.html += " " + more.html;
            para.text += " " + more.text;
            para.links.push(...more.links);
        } else {
            para = { kind: "p", ...inline(trimmed, n, fail) };
            blocks.push(para);
        }
    });
    if (comment) fail("a <!-- source note is never closed with -->", comment);
    return blocks;
}

/** A link target a page may use: https anywhere, or a path on this site. */
function linkOk(url) {
    return /^https:\/\/[^\s"'<>]+$/.test(url) || /^\/[a-z0-9\-\/]*(#[a-z0-9-]+)?$/.test(url) || /^#[a-z0-9-]+$/.test(url);
}

/** One line of inline marks: **bold**, *italic*, `code`, [text](url). Returns html, visible text and links. */
function inline(src, n, fail) {
    let html = "";
    let text = "";
    const links = [];
    let rest = src;
    const re = /\*\*(.+?)\*\*|\*(.+?)\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/;
    let m;
    while ((m = re.exec(rest))) {
        html += esc(rest.slice(0, m.index));
        text += rest.slice(0, m.index);
        if (m[1] !== undefined) { html += `<strong>${esc(m[1])}</strong>`; text += m[1]; }
        else if (m[2] !== undefined) { html += `<em>${esc(m[2])}</em>`; text += m[2]; }
        else if (m[3] !== undefined) { html += `<code>${esc(m[3])}</code>`; text += m[3]; }
        else {
            const url = m[5];
            if (!linkOk(url)) fail(`link "${url}" must start with https:// or be a path on this site (/...)`, n);
            links.push({ url, line: n });
            const external = url.startsWith("https://");
            html += `<a href="${esc(url)}"${external ? ' rel="noopener"' : ""}>${esc(m[4])}</a>`;
            text += m[4];
        }
        rest = rest.slice(m.index + m[0].length);
    }
    html += esc(rest);
    text += rest;
    return { html, text, links };
}

/** The words of a text, lowercased: letters and digits in any script. */
export function words(text) {
    // Japanese has no spaces: count its words with the runtime's segmenter.
    if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) {
        return [...new Intl.Segmenter("ja", { granularity: "word" }).segment(String(text).toLowerCase())].filter(x => x.isWordLike).map(x => x.segment);
    }
    return (String(text).toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? []);
}

/** The set of SHINGLE_WORDS-word runs of a text. */
export function shingles(text) {
    const w = words(text);
    const out = new Set();
    for (let i = 0; i + SHINGLE_WORDS <= w.length; i++) out.add(w.slice(i, i + SHINGLE_WORDS).join(" "));
    return out;
}

/** Jaccard similarity of two shingle sets: shared runs over all runs. 0 when both are empty. */
export function similarity(a, b) {
    if (a.size === 0 && b.size === 0) return 0;
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    let shared = 0;
    for (const s of small) if (big.has(s)) shared++;
    return shared / (a.size + b.size - shared);
}

/**
 * Every rule that needs more than one page at a time, plus the visible-word
 * rules. Returns the problems as messages, each naming its file; empty means
 * the pages may be published.
 *
 * `fixed` is the site's hand-written pages ({name, path, text}): a generated
 * page may not copy them either, and links to their paths are allowed.
 */
export function checkPages(pages, fixed = []) {
    const errors = [];
    const known = new Set(["/", ...fixed.map(f => "/" + f.path), ...pages.map(p => `/${p.slug}/`)]);
    for (const p of pages) {
        for (const [field, value] of [["title", p.title], ["description", p.description], ["body", p.text]]) {
            for (const f of [...FORBIDDEN, ...LANGS[p.lang ?? "en"].forbidden]) if (f.re.test(value)) errors.push(`${p.file}: the ${field} has ${f.why}, which Subline never uses`);
        }
        const count = words(p.text).length;
        if (count < MIN_WORDS) errors.push(`${p.file}: the body has ${count} words; at least ${MIN_WORDS}`);
        for (const l of p.links) {
            if (l.url.startsWith("https://")) {
                const why = externalLinkProblem(l.url);
                if (why) errors.push(`${p.file}: line ${l.line}: link "${l.url}" ${why}`);
                continue;
            }
            if (!l.url.startsWith("/")) continue;
            const path = l.url.replace(/#.*$/, "");
            const withSlash = path.endsWith("/") ? path : path + "/";
            if (!known.has(path) && !known.has(withSlash)) errors.push(`${p.file}: line ${l.line}: link "${l.url}" goes to no page on this site`);
        }
    }
    const sets = pages.map(p => ({ file: p.file, set: shingles(p.text) }));
    const others = fixed.map(f => ({ file: f.name, set: shingles(f.text) }));
    for (let i = 0; i < sets.length; i++) {
        for (const o of [...sets.slice(i + 1), ...others]) {
            const s = similarity(sets[i].set, o.set);
            if (s > MAX_SIMILARITY) {
                errors.push(`${sets[i].file}: too close to ${o.file} (${(s * 100).toFixed(0)}% of 5-word runs shared; at most ${MAX_SIMILARITY * 100}%). Search engines treat near-copies as spam; write it differently or drop one.`);
            }
        }
    }
    return errors;
}

/** The body as HTML. Every piece of text was escaped by the parser. */
export function bodyHtml(page) {
    return page.blocks.map(b => {
        if (b.kind === "h2" || b.kind === "h3") return `<${b.kind}>${b.html}</${b.kind}>`;
        if (b.kind === "note") return `<p class="pg-note">${b.html}</p>`;
        if (b.kind === "list" || b.kind === "olist") {
            const tag = b.kind === "list" ? "ul" : "ol";
            return `<${tag}>\n${b.items.map(i => `<li>${i.html}</li>`).join("\n")}\n</${tag}>`;
        }
        return `<p>${b.html}</p>`;
    }).join("\n");
}

/**
 * The language alternates every language page and the home page carry: one per
 * language page, the English home, and x-default. alternates: [{lang, slug}].
 */
export function hreflangLinks(site, alternates = []) {
    if (!alternates.length) return "";
    const rows = [["en", site], ...alternates.map(a => [a.lang, `${site}${a.slug}/`]), ["x-default", site]];
    return rows.map(([l, u]) => `<link rel="alternate" hreflang="${l}" href="${u}">\n`).join("");
}

/** The download button's address: the home page's downloads, with this page as the source. */
export function ctaHref(slug) {
    return `/?ref=g-${slug}#downloads`;
}

/** The one rule the pages add to the privacy and guide styles: a `> ` note. */
export const PAGE_STYLE = ".pg-note{margin:18px 0 0;padding:12px 16px;border-left:3px solid var(--accent);background:var(--panel);border-radius:0 var(--radius) var(--radius) 0;color:var(--muted);max-width:66ch}";

/** The marker on every generated page, so the build can find (and remove) one whose source is gone. */
export const GENERATED_MARK = "<!-- GENERATED by scripts/buildSite.mjs from design/site/pages/";

/**
 * The whole page. `o` holds what every page shares: the site address, the
 * tokens and merged styles, and the visit ping script.
 */
export function renderPage(page, o) {
    const url = `${o.site}${page.slug}/`;
    const L = LANGS[page.lang ?? "en"];
    return `<!doctype html>
<html lang="${page.lang ?? "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(page.title)} · Subline</title>
<meta name="description" content="${esc(page.description)}">
${page.noindex ? '<meta name="robots" content="noindex">\n' : ""}<meta property="og:title" content="${esc(page.title)}">
<meta property="og:description" content="${esc(page.description)}">
<meta property="og:type" content="article">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${o.site}og.png?v=2">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${url}">
${hreflangLinks(o.site, page.lang && page.lang !== "en" ? o.alternates : [])}<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">

${GENERATED_MARK}${page.slug}.md. Do not edit by hand. -->

<style>
${o.tokens}
</style>

<style>
${o.styles}
</style>
</head>
<body>

<section id="page">
<div class="wrap">
<div class="pv">

<a class="pv-back" href="/">← subline.page</a>

<h1>${esc(page.title)}</h1>
<p class="pv-date">${L.updated} ${page.updated}</p>
<p class="pv-intro">${esc(page.description)}</p>

${bodyHtml(page)}

<div class="gd-sub">
<h2>${L.ctaTitle}</h2>
<p>${L.ctaText}</p>
<p class="gd-price">${L.ctaPrice}</p>
<a class="btn btn-primary" href="${ctaHref(page.slug)}">${L.ctaButton}</a>
</div>

</div>
</div>
</section>

${o.pingScript}

</body>
</html>
`;
}
