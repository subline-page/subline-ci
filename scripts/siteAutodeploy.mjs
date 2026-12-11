#!/usr/bin/env node
/**
 * The checks and the copy behind .github/workflows/site-autodeploy.yml.
 *
 * The workflow takes page branches (claude/pages-*, growth/*) pushed by the
 * growth agent, and applies their FILES onto main as data: no code from a
 * branch ever runs. This script is main's own code, so it decides what a
 * branch may change. Each mode reads git's output and exits non-zero with the
 * reason when anything is outside what it allows:
 *
 *   --branch-changes TIP      stdin: `git diff --raw -z --no-renames --no-abbrev BASE TIP`.
 *                             Prints one "STATUS<TAB>path" line per change, or refuses
 *                             the whole branch (exit 2) naming each path it may not touch,
 *                             or each file at TIP over MAX_FILE_BYTES.
 *   --guard-main              stdin: `git diff --name-only -z BEFORE` (staged or committed).
 *                             Passes only pages, growth notes, the pages built from them
 *                             and the sitemap (exit 3 otherwise).
 *   --deploy-pages SITE PUB   copies the generated pages, the sitemap and the IndexNow
 *                             key file from SITE (main's built site/) onto the gh-pages
 *                             checkout PUB, removes generated pages whose source is gone,
 *                             and keeps CNAME and .nojekyll. Nothing else on the live
 *                             site is touched: main may hold home page changes that wait
 *                             for the next release. Holds the whole deploy (exit 4,
 *                             nothing copied) while the live privacy page differs from
 *                             main's: every page carries the visit ping, and the privacy
 *                             page must say so before any of them goes live.
 *   --guard-pub PUB           stdin: `git -C PUB diff --cached --name-only -z`. Passes only
 *                             generated pages, sitemap.xml and the key file (exit 3
 *                             otherwise). In particular the home page, and with it every
 *                             download link, can never change through this path.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { GENERATED_MARK, RESERVED_SLUGS, SLUG_MAX } from "./sitePages.mjs";
import { KEY_FILE } from "./indexnow.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** A page or a note is text; anything bigger than this is not one. */
export const MAX_FILE_BYTES = 1024 * 1024;
const PAGES_DIR = "design/site/pages";

const SLUG = `[a-z0-9]+(?:-[a-z0-9]+)*`;
const PAGE_SOURCE = new RegExp(`^design/site/pages/(${SLUG})\\.md$`);
/**
 * What the agent may write under growth/: its log, its page backlog and its
 * notes, plain names
 * only, no dot segments, no hidden files. Never growth/AGENT.md (its own
 * rules) or growth/stores/ (the copy the owner pastes into store dashboards):
 * an agent that read a hostile page must not rewrite either with no person
 * in between. Those change only through the owner.
 */
const GROWTH_FILE = /^growth\/(?:log\.md|backlog\.md|notes\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*)$/;
/** Where a refused path is named, what a branch may change instead. */
const MAY_CHANGE = `only ${PAGES_DIR}/<page>.md, growth/log.md, growth/backlog.md and growth/notes/ may change`;

/** A slug a generated page may have: the page rules' own limits. */
export function isPageSlug(slug) {
    return new RegExp(`^${SLUG}$`).test(slug) && slug.length <= SLUG_MAX && !RESERVED_SLUGS.has(slug);
}

/** The slug of a page source path, or null. */
export function sourceSlug(path) {
    const m = PAGE_SOURCE.exec(path);
    return m && isPageSlug(m[1]) ? m[1] : null;
}

/** Whether a branch may add, change or delete this path. */
export function branchMayTouch(path) {
    return sourceSlug(path) !== null || (GROWTH_FILE.test(path) && !path.split("/").some(p => p === ".." || p === "."));
}

/**
 * Parse `git diff --raw -z --no-renames --no-abbrev` output into
 * {status, oldMode, newMode, path} entries. Throws on anything it does not
 * recognise, so an odd diff refuses the branch rather than slipping past.
 */
export function parseRawDiff(text) {
    const parts = text.split("\0");
    if (parts.at(-1) === "") parts.pop();
    const out = [];
    for (let i = 0; i < parts.length; i += 2) {
        const m = /^:(\d{6}) (\d{6}) [0-9a-f]{40,64} [0-9a-f]{40,64} ([A-Z])\d*$/.exec(parts[i] ?? "");
        const path = parts[i + 1];
        if (!m || path === undefined) throw new Error(`unexpected git diff output near "${String(parts[i]).slice(0, 80)}"`);
        out.push({ oldMode: m[1], newMode: m[2], status: m[3], path });
    }
    return out;
}

/**
 * Decide on a branch from its changes. Returns {ok, changes, problems}. A
 * branch is all or nothing: one path it may not touch refuses every change.
 */
export function checkBranch(entries) {
    const problems = [];
    for (const e of entries) {
        if (!branchMayTouch(e.path)) {
            const owner = /^growth\/(?:AGENT\.md$|stores\/)/.test(e.path) ? " (growth/AGENT.md and growth/stores/ change only through the owner)" : "";
            problems.push(`${e.path}: ${MAY_CHANGE}${owner}`);
        }
        else if (!["A", "M", "D"].includes(e.status)) problems.push(`${e.path}: change type ${e.status} is not allowed (only add, change, delete)`);
        else if (e.status !== "D" && e.newMode !== "100644") problems.push(`${e.path}: must be a plain file (mode ${e.newMode}; links, submodules and executables are refused)`);
    }
    if (entries.length === 0) problems.push("the branch changes nothing");
    return { ok: problems.length === 0, changes: entries.map(e => ({ status: e.status, path: e.path })), problems };
}

/**
 * The paths a page commit on main may change: the branch's own files, each
 * changed page's built folder, and the sitemap. Returns the paths that fall
 * outside; empty means the commit is allowed.
 */
export function mainOutsiders(paths) {
    const slugs = new Set(paths.map(sourceSlug).filter(s => s !== null));
    return paths.filter(p => {
        if (branchMayTouch(p) || p === "site/sitemap.xml") return false;
        const m = /^site\/([^/]+)\/index\.html$/.exec(p);
        return !(m && slugs.has(m[1]));
    });
}

/**
 * The gh-pages paths a deploy may change. `isGenerated(slug)` says whether
 * `<slug>/index.html` is (or, for a removal, was) a generated page. Returns
 * the paths that fall outside.
 */
export function pubOutsiders(paths, isGenerated) {
    return paths.filter(p => {
        if (p === "sitemap.xml" || p === KEY_FILE) return false;
        const m = /^([^/]+)\/index\.html$/.exec(p);
        return !(m && isPageSlug(m[1]) && isGenerated(m[1]));
    });
}

/** The slugs of the page sources in a checkout. */
export function sourceSlugs(root) {
    const dir = join(root, PAGES_DIR);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(n => n.endsWith(".md")).map(n => n.slice(0, -3)).filter(isPageSlug).sort();
}

/**
 * Why the pages may not go live yet, or null. Every generated page sends the
 * visit ping, and the privacy page says which pages ping; the live privacy
 * page must be main's, byte for byte, before any page goes live. It goes live
 * only with scripts/publish-site.sh or publish-release.sh, never here.
 */
export function privacyHeld(siteDir, pubDir) {
    const main = join(siteDir, "privacy", "index.html");
    if (!existsSync(main)) throw new Error(`${main} is missing; run node scripts/buildSite.mjs`);
    let live = null;
    try { live = readFileSync(join(pubDir, "privacy", "index.html")); } catch (error) { live = null; }
    if (live !== null && live.equals(readFileSync(main))) return null;
    return `the live privacy page ${live === null ? "is missing" : "differs from main's"}, and the pages it describes must not go live before it. Run scripts/publish-site.sh once (after git pull --ff-only origin main); the next run then deploys the pages`;
}

/** Thrown when the deploy is held: nothing was copied, and the next run tries again. */
export class DeployHeld extends Error {}

/** Whether a file holds a generated page (its build mark). */
function hasMark(path) {
    try { return readFileSync(path, "utf8").includes(GENERATED_MARK); } catch { return false; }
}

/**
 * Copy the generated pages onto a gh-pages checkout. Returns {copied, removed}.
 * A slug whose built page is missing from SITE stops the deploy: main was not
 * built, and publishing half a set is worse than publishing none. A live
 * privacy page that is not main's holds it (DeployHeld), before any copy.
 */
export function deployPages(root, siteDir, pubDir) {
    const held = privacyHeld(siteDir, pubDir);
    if (held) throw new DeployHeld(held);
    const slugs = sourceSlugs(root);
    const copied = [];
    for (const slug of slugs) {
        const from = join(siteDir, slug, "index.html");
        if (!hasMark(from)) throw new Error(`${from} is missing or not a generated page; run node scripts/buildSite.mjs`);
        mkdirSync(join(pubDir, slug), { recursive: true });
        copyFileSync(from, join(pubDir, slug, "index.html"));
        copied.push(slug);
    }
    for (const name of ["sitemap.xml", KEY_FILE]) {
        if (!existsSync(join(siteDir, name))) throw new Error(`${join(siteDir, name)} is missing; run node scripts/buildSite.mjs`);
        copyFileSync(join(siteDir, name), join(pubDir, name));
    }
    const live = new Set(slugs);
    const removed = [];
    for (const d of readdirSync(pubDir, { withFileTypes: true })) {
        if (!d.isDirectory() || live.has(d.name) || !isPageSlug(d.name)) continue;
        if (hasMark(join(pubDir, d.name, "index.html"))) {
            rmSync(join(pubDir, d.name), { recursive: true, force: true });
            removed.push(d.name);
        }
    }
    writeFileSync(join(pubDir, "CNAME"), "subline.page\n");
    writeFileSync(join(pubDir, ".nojekyll"), "");
    return { copied, removed };
}

function readStdin() {
    try { return readFileSync(0, "utf8"); } catch { return ""; }
}
const zList = text => text.split("\0").filter(p => p !== "");

function main(argv) {
    const mode = argv[0];
    if (mode === "--branch-changes") {
        let entries;
        try { entries = parseRawDiff(readStdin()); } catch (error) {
            console.error(`refused: ${error.message}`);
            return 2;
        }
        const r = checkBranch(entries);
        const tip = argv[1];
        if (r.ok) {
            if (!/^[0-9a-f]{40,64}$/.test(tip ?? "")) { console.error("usage: --branch-changes TIP (the branch's full commit id)"); return 1; }
            for (const c of r.changes) {
                if (c.status === "D") continue;
                let size = Infinity;
                try { size = Number(execFileSync("git", ["cat-file", "-s", `${tip}:${c.path}`], { encoding: "utf8" }).trim()); } catch { size = Infinity; }
                if (!(size <= MAX_FILE_BYTES)) r.problems.push(`${c.path}: ${Number.isFinite(size) ? size + " bytes" : "could not be read"}; at most ${MAX_FILE_BYTES}`);
            }
            r.ok = r.problems.length === 0;
        }
        if (!r.ok) {
            console.error("refused: this branch changes files a page branch may not change:");
            for (const p of r.problems) console.error("  " + p);
            return 2;
        }
        for (const c of r.changes) console.log(`${c.status}\t${c.path}`);
        return 0;
    }
    if (mode === "--guard-main") {
        const out = mainOutsiders(zList(readStdin()));
        if (out.length > 0) {
            console.error(`guard: the page commit would change ${out.length} file(s) outside the pages: ${out.join(", ")}`);
            return 3;
        }
        return 0;
    }
    if (mode === "--deploy-pages") {
        const [siteDir, pubDir] = argv.slice(1);
        if (!siteDir || !pubDir) { console.error("usage: --deploy-pages SITE PUB"); return 1; }
        try {
            const r = deployPages(ROOT, siteDir, pubDir);
            console.log(`Pages: ${r.copied.length} copied${r.removed.length ? `, removed ${r.removed.join(", ")}` : ""}.`);
            return 0;
        } catch (error) {
            if (error instanceof DeployHeld) {
                console.log(`::error title=Pages not deployed::${error.message}.`);
                return 4;
            }
            console.error(`deploy: ${error.message}`);
            return 1;
        }
    }
    if (mode === "--guard-pub") {
        const pubDir = argv[1];
        if (!pubDir) { console.error("usage: --guard-pub PUB"); return 1; }
        const live = new Set(sourceSlugs(ROOT));
        // A removed page counts only if the live copy carried the build mark.
        const wasGenerated = slug => {
            try {
                return execFileSync("git", ["-C", pubDir, "show", `HEAD:${slug}/index.html`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes(GENERATED_MARK);
            } catch { return false; }
        };
        const out = pubOutsiders(zList(readStdin()), slug => live.has(slug) || wasGenerated(slug));
        if (out.length > 0) {
            const home = out.includes("index.html") ? " (this includes the home page and its download links)" : "";
            console.error(`guard: the deploy would change ${out.length} live file(s) outside the generated pages${home}: ${out.join(", ")}`);
            return 3;
        }
        return 0;
    }
    console.error("usage: siteAutodeploy.mjs --branch-changes TIP | --guard-main | --deploy-pages SITE PUB | --guard-pub PUB");
    return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
