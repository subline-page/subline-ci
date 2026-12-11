/**
 * The hero demo (design/site/hero/demo.js), run against a small fake page:
 * a whole loop must play without an error, and must end where the page's own
 * HTML starts (every line ✦, nothing off), so a visitor with scripts off and a
 * visitor at the end of a loop see the same thing.
 * No browser is launched.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEMO_JS = readFileSync(join(ROOT, "design", "site", "hero", "demo.js"), "utf8");
const HERO = readFileSync(join(ROOT, "design", "site", "hero", "index.html"), "utf8");
const PAGE = readFileSync(join(ROOT, "site", "index.html"), "utf8");

class El {
    children: El[] = [];
    parent: El | null = null;
    hidden = false;
    attrs: Record<string, string> = {};
    style: Record<string, string> = {};
    classes = new Set<string>();
    private text = "";
    innerHTML = "";
    clientWidth = 600;
    clientHeight = 500;
    offsetWidth = 1;
    constructor(public tag: string, cls = "", attrs: Record<string, string> = {}, text = "") {
        for (const c of cls.split(" ").filter(Boolean)) this.classes.add(c);
        this.attrs = { ...attrs };
        this.text = text;
    }
    get className() { return [...this.classes].join(" "); }
    set className(v: string) { this.classes = new Set(v.split(" ").filter(Boolean)); }
    get classList() {
        return { add: (c: string) => this.classes.add(c), remove: (c: string) => this.classes.delete(c), contains: (c: string) => this.classes.has(c) };
    }
    get textContent(): string { return this.text + this.children.map(c => c.textContent).join(""); }
    set textContent(v: string) { this.text = v; this.children = []; }
    get firstChild(): El | null { return this.children[0] ?? null; }
    removeChild(c: El) { this.children = this.children.filter(x => x !== c); c.parent = null; }
    appendChild(c: El) { c.parent = this; this.children.push(c); return c; }
    add(...cs: El[]) { for (const c of cs) this.appendChild(c); return this; }
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    removeAttribute(k: string) { delete this.attrs[k]; }
    hasAttribute(k: string) { return k in this.attrs; }
    getBoundingClientRect() { return { left: 10, top: 10, width: 40, height: 20 }; }
    closest(sel: string): El | null {
        for (let n: El | null = this; n; n = n.parent) if (n.matches(sel)) return n;
        return null;
    }
    matches(sel: string): boolean {
        const tagHidden = /^(\w+)\[hidden\]$/.exec(sel);
        if (tagHidden) return this.tag === tagHidden[1] && this.hidden;
        if (sel.startsWith(".")) return this.classes.has(sel.slice(1));
        const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(sel);
        if (attr) { const k = attr[1]!; return attr[2] === undefined ? k in this.attrs : this.attrs[k] === attr[2]; }
        throw new Error("unsupported selector " + sel);
    }
    querySelectorAll(sel: string): El[] {
        const out: El[] = [];
        const walk = (n: El) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
        walk(this);
        return out;
    }
    querySelector(sel: string): El | null { return this.querySelectorAll(sel)[0] ?? null; }
}

/** The hero's demo, as the fake page: same names, same parts. */
function page() {
    const body = new El("body");
    const section = new El("section", "", { id: "hero" });
    const root = new El("div", "dc", { "data-demo": "" });
    const sl = (t: string) => new El("div", "sl", {}, "").add(new El("span", "g", {}, "✦"), new El("span", "t", {}, t));
    const msg = (name: string, line: string | null) => {
        const m = new El("div", "dm", { "data-m": name }).add(new El("div", "av"));
        const inner = new El("div").add(new El("div", "tx", {}, name));
        if (line) inner.add(sl(line));
        return m.add(inner);
    };
    const names = ["luna", "kenji", "you", "rafa", "dev"];
    const feed = new El("div", "dc-feed", { "data-demo-feed": "" }).add(...names.map(n => msg(n, n === "you" ? null : n)));
    const tip = new El("span", "tip", { "data-demo-tip": "" });
    tip.hidden = true;
    const zap = new El("span", "bi", { "data-demo-zap": "" }).add(tip);
    const globe = new El("span", "bi", { "data-demo-globe": "" });
    const bar = new El("div", "bar", { "data-demo-bar": "" }).add(zap, globe);
    bar.hidden = true;
    const bio = new El("span", "bt", { "data-demo-bio": "" }, "anyone awake?");
    const pop = new El("div", "dc-pop", { "data-demo-pop": "" }).add(bio);
    pop.hidden = true;
    const cursor = new El("svg", "dc-cursor", { "data-demo-cursor": "" });
    root.add(new El("div", "dc-head"), feed, bar, pop, cursor);
    const cap = new El("p", "dc-cap", { "data-demo-cap": "" });
    section.add(root, cap);
    body.add(section);
    const listeners: Record<string, () => void> = {};
    const doc = {
        hidden: false,
        querySelector: (sel: string) => body.querySelector(sel),
        createElement: (tag: string) => new El(tag),
        addEventListener: (ev: string, fn: () => void) => { listeners[ev] = fn; }
    };
    const timers: { at: number; fn: () => void; id: number }[] = [];
    let now = 0, ids = 0;
    const win = {
        matchMedia: () => ({ matches: false }),
        setTimeout: (fn: () => void, ms: number) => { timers.push({ at: now + ms, fn, id: ++ids }); return ids; },
        clearTimeout: (id: number) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); }
    };
    const run = (untilMs: number) => {
        while (timers.length) {
            timers.sort((a, b) => a.at - b.at);
            if (timers[0]!.at > untilMs) break;
            const t = timers.shift()!;
            now = t.at;
            t.fn();
        }
        now = untilMs;
    };
    return { root, section, cap, pop, bio, bar, tip, doc, win, run, listeners, get now() { return now; }, timers };
}

const play = (p: ReturnType<typeof page>) => new Function("document", "window", DEMO_JS.replace(/sublineDemo\(document, window\);\s*$/, "return sublineDemo;"))(p.doc, p.win)(p.doc, p.win);
const loopMs = DEMO_JS.match(/\[\s*(\d+),/g)!.map(s => Number(/\d+/.exec(s)![0])).reduce((a, b) => a + b, 0);

describe("the hero demo", () => {
    // 0.2.9 is AI only (spec decision 1): every line the demo draws is ✦,
    // from the first one. No ≈ line, no preview and no "Add AI" link.
    it("plays a whole loop, twice, with no error, every line ✦, and comes back to the start", () => {
        const p = page();
        play(p);
        let sawRafa = false, sawDev = false, sawOff = false, sawPop = false, sawBio = false;
        const tips = new Set<string>();
        const lines = new Set<string>();
        for (let t = 0; t <= loopMs * 2 + 1000; t += 50) {
            p.run(t);
            for (const n of p.root.querySelectorAll(".sl")) if (!n.hidden) lines.add(n.textContent);
            const rafa = p.root.querySelector('[data-m="rafa"]')!.querySelector(".sl")!;
            if (!rafa.hidden && rafa.textContent === "✦ pt · bro I'm dying lol") sawRafa = true;
            const dev = p.root.querySelector('[data-m="dev"]')!.querySelector(".sl")!;
            if (!dev.hidden && dev.textContent.startsWith("✦ hi · ")) sawDev = true;
            if (!p.tip.hidden) tips.add(p.tip.textContent);
            if (p.root.hasAttribute("data-off")) sawOff = true;
            if (!p.pop.hidden) sawPop = true;
            if (p.bio.textContent.startsWith("¿alguien despierto?")) sawBio = true;
        }
        expect([sawRafa, sawDev, sawOff, sawPop, sawBio]).toEqual([true, true, true, true, true]);
        for (const line of lines) {
            expect(line.startsWith("✦ "), line).toBe(true);
            expect(line, line).not.toMatch(/≈|Add AI|translating/);
        }
        // The real client's labels (index.tsx, the globe button).
        expect([...tips].sort()).toEqual(["Disable auto-translate here", "Enable auto-translate here"]);
        expect(p.timers.length).toBe(1); // exactly one timer: the loop never forks
    });

    it("captions name no ≈, Google, Automatic, preview or price", () => {
        const p = page();
        play(p);
        const caps = new Set<string>();
        for (let t = 0; t <= loopMs + 1000; t += 50) { p.run(t); caps.add(p.cap.innerHTML); }
        expect(caps.size).toBeGreaterThan(4);
        for (const cap of caps) expect(cap, cap).not.toMatch(/≈|Google|Automatic|[Pp]review|Add AI|\$|\b(free|trial)\b/);
    });

    it("ends each loop where the page's HTML starts: every line ✦, the channel on, the popup closed", () => {
        const p = page();
        play(p);
        // The last step before the loop restarts: the end state.
        p.run(loopMs - 1);
        for (const name of ["luna", "kenji", "rafa", "dev"]) {
            const m = p.root.querySelector(`[data-m="${name}"]`)!;
            expect(m.hidden, name).toBe(false);
            const line = m.querySelector(".sl")!;
            expect(line.hidden, name).toBe(false);
            expect(line.textContent.startsWith("✦"), name).toBe(true);
        }
        expect(p.root.querySelector('[data-m="you"]')!.querySelector(".sl")).toBeNull();
        expect(p.root.hasAttribute("data-off")).toBe(false);
        expect(p.pop.hidden).toBe(true);
        expect(p.bar.hidden).toBe(true);
    });

    it("stops while the tab is hidden and starts over when it comes back", () => {
        const p = page();
        play(p);
        p.run(3000);
        p.doc.hidden = true;
        p.listeners.visibilitychange!();
        expect(p.timers.length).toBe(0);
        p.doc.hidden = false;
        p.listeners.visibilitychange!();
        expect(p.timers.length).toBe(1);
    });

    it("does nothing under the thanks view, which hides the home page", () => {
        const p = page();
        p.section.hidden = true;
        play(p);
        expect(p.timers.length).toBe(0);
    });

    it("does nothing when the visitor asks for reduced motion: the still end state stays", () => {
        const p = page();
        p.win.matchMedia = () => ({ matches: true });
        play(p);
        expect(p.timers.length).toBe(0);
    });
});

describe("the hero demo's people and words", () => {
    it("uses invented people only, never a real tester, friend or the owner", () => {
        // Links (the repo address) are not people.
        const text = (HERO + DEMO_JS).replace(/https?:\/\/[^\s"']+/g, "").toLowerCase();
        for (const real of ["negronugget", "surfer", "sexynanarohro", "simsekzekqueen", "whoiscaritochan", "jezni", "andiondisc", "daaru"]) {
            expect(text, real).not.toContain(real);
        }
    });

    it("names no ≈ line and no Google, in the demo's code or the hero (0.2.9: AI only)", () => {
        expect(DEMO_JS).not.toMatch(/≈|Google|Automatic|Add AI|Preview/);
        expect(HERO).not.toMatch(/≈|Google|\$4\.99/);
    });

    // 2026-10-26: the feed opened on an empty band, because reset() hides
    // every .dm. The channel now has a past: rows the player never touches
    // (.dh, no data-m), enough to fill the feed before today's messages come in.
    it("opens on a full channel: earlier messages the player never hides sit above today's", () => {
        const feed = HERO.slice(HERO.indexOf("data-demo-feed>"), HERO.indexOf('<div class="dc-day">Today</div>'));
        const rows = feed.match(/<div class="dh">/g) ?? [];
        expect(rows.length).toBeGreaterThanOrEqual(5);
        expect(feed).not.toMatch(/data-m=|class="dm|class="sl/);
        expect((feed.match(/<div class="sh">/g) ?? []).length).toBe(rows.length);
        for (const line of feed.match(/<div class="sh">[\s\S]*?<\/div>/g) ?? []) expect(line).toContain("✦ ");
        // The player only ever selects .dm and .sl, so it never touches them.
        expect(DEMO_JS).not.toMatch(/\.dh\b|\.sh\b/);
        expect(DEMO_JS).toContain('root.querySelectorAll(".dm")');
        expect(DEMO_JS).toContain('root.querySelectorAll(".sl")');
    });

    it("ships inlined in the page, and the page makes no request for it", () => {
        expect(PAGE).toContain("function sublineDemo(doc, win)");
        expect(PAGE).not.toMatch(/<script src=/);
    });
});
