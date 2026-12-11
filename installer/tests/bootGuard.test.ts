/**
 * The boot guard (scripts/bootGuard.mjs): a Discord page left blank with
 * Subline in it is reloaded once WITH Subline, then once WITHOUT it; Subline is
 * held off only when Discord then draws, and a blank without Subline too turns
 * Subline back on (not Subline's fault). Run here as the browser runs
 * it: the exact text the build puts into dist/Vencord.js, in a sandbox, with a
 * page that is blank, drawn, hidden or offline.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { BOOT_GUARD_KEY, BOOT_HELD_EVENT, BOOT_OFF_COPY, BOOT_OFF_HOLD_MS, guardDesktopBoot, BOOT_HOLD_MS, BOOT_PAUSED_COPY, BOOT_RETRY_GAP_MS, BOOT_STEP_TTL_MS, BOOT_WAIT_MS, bootGuardCall, guardBoot } from "../scripts/bootGuard.mjs";
import { guardSecondVencord } from "../scripts/vencordRewrites.mjs";

const V = "0.2.12";
const ID = "0123456789abcdef";
const BUNDLE = "// Vencord 718c867\n"
    + "\"use strict\";var Vencord=(()=>{globalThis.started=(globalThis.started||0)+1;return{ours:true};})();\n"
    + "//# sourceURL=file:///VencordWeb\n/*! For license information please see Vencord.js.LEGAL.txt */\n";

/** One wall clock for every tab: a later tab never starts before an earlier one ended. */
let wall = Date.UTC(2026, 10, 11, 12, 0);

interface PageOpts { drawn?: boolean; hidden?: boolean; offline?: boolean; scripts?: string[]; store?: Record<string, string> | null; frame?: boolean; opener?: "discord" | "other"; writes?: "throw" | "drop"; }

/** A Discord tab: its own clock, timers, storage and #app-mount. */
function tab(o: PageOpts = {}) {
    let clock = wall + 1_000;
    const tock = (t: number) => { clock = t; wall = Math.max(wall, t); };
    const timers: { at: number; fn: () => void }[] = [];
    const store = o.store === undefined ? {} : o.store;
    const state = { drawn: !!o.drawn, hidden: !!o.hidden, offline: !!o.offline, reloads: 0, errors: [] as string[], notices: [] as string[], events: [] as string[] };
    const loadListeners: (() => void)[] = [];
    const domListeners: (() => void)[] = [];
    const sized = { getBoundingClientRect: () => ({ width: 300, height: 200 }) };
    const document: any = {
        readyState: "loading",
        get visibilityState() { return state.hidden ? "hidden" : "visible"; },
        body: { appendChild: (d: any) => state.notices.push(d.textContent) },
        getElementById: (id: string) => (id === "app-mount" ? { getElementsByTagName: () => (state.drawn ? [sized] : []) } : null),
        getElementsByTagName: () => (o.scripts ?? ["https://discord.com/assets/web.aaa111.js", "https://discord.com/assets/sentry.bbb.js"]).map(src => ({ src })),
        createElement: () => ({ setAttribute() { }, style: {}, textContent: "", addEventListener() { }, remove() { } }),
        addEventListener: (type: string, cb: () => void) => { if (type === "DOMContentLoaded") domListeners.push(cb); }
    };
    const win: any = {
        document,
        navigator: { get onLine() { return !state.offline; } },
        console: { error: (m: string) => state.errors.push(String(m)) },
        location: { host: "discord.com", reload: () => { state.reloads++; } },
        setTimeout: (fn: () => void, ms: number) => { timers.push({ at: clock + ms, fn }); return timers.length; },
        addEventListener: (type: string, cb: () => void) => { if (type === "load") loadListeners.push(cb); },
        dispatchEvent: (e: { type: string }) => { state.events.push(e.type); return true; },
        Event: class { type: string; constructor(type: string) { this.type = type; } },
        Date: { now: () => clock }
    };
    if (store === null) Object.defineProperty(win, "localStorage", { get() { throw new Error("blocked"); } });
    else win.localStorage = {
        getItem: (k: string) => (k in store ? store[k]! : null),
        // "throw": a full or read-only storage; "drop": one that takes the write and keeps nothing.
        setItem: (k: string, v: string) => { if (o.writes === "throw") throw new Error("QuotaExceededError"); if (o.writes !== "drop") store[k] = String(v); }
    };
    win.window = win;
    win.globalThis = win;
    win.top = o.frame ? {} : win;
    // A popout's opener is Discord's own window; another site's opener throws on .location (cross-origin).
    win.opener = o.opener === "discord" ? { location: { host: "discord.com" } } : o.opener === "other" ? { get location(): never { throw new Error("cross-origin"); } } : null;
    // win.Date is the sandbox's Date: the guard reads this tab's clock.
    const ctx = vm.createContext(win);
    return {
        state, store: store as Record<string, string>, win,
        run: (code: string) => vm.runInContext(code, ctx),
        load() {
            document.readyState = "complete";
            for (const cb of domListeners.splice(0)) cb();
            for (const cb of loadListeners.splice(0)) cb();
        },
        /** Let `ms` pass, running the timers that fall due. */
        pass(ms: number) {
            const end = clock + ms;
            for (; ;) {
                timers.sort((a, b) => a.at - b.at);
                const t = timers[0];
                if (!t || t.at > end) break;
                timers.shift();
                tock(t.at);
                t.fn();
            }
            tock(end);
        },
        setClock: (t: number) => tock(t),
        now: () => clock
    };
}

const guard = (t: ReturnType<typeof tab>, version = V) => t.run(`${bootGuardCall(version, ID)} sublineBoot;`) as { skip: boolean; probe: boolean; off: boolean };
const stored = (t: ReturnType<typeof tab>) => JSON.parse(t.store[BOOT_GUARD_KEY] ?? "null");

/** One load of a page that stays blank, for the guard's whole wait. */
function blankLoad(store: Record<string, string>, o: PageOpts = {}) {
    const t = tab({ ...o, store });
    const g = guard(t);
    t.load();
    t.pass(BOOT_WAIT_MS + 1_000);
    return { t, g };
}

/** The path to a hold: blank, blank again with Subline, then Discord draws without it. */
function heldPath(o: PageOpts = {}) {
    const a = blankLoad({}, o);
    const b = blankLoad(a.t.store, o);
    const c = tab({ ...o, store: b.t.store, drawn: true });
    const g = guard(c);
    c.load();
    return { a, b, c, g };
}

/**
 * Loads one tab after another while the guard keeps reloading, as the browser
 * would, with the page drawn or not by what this load runs (Subline or not).
 * Returns every reload counted, and the tabs.
 */
function reloadChain(drawn: (skip: boolean) => boolean, store: Record<string, string> = {}, o: PageOpts = {}, max = 12) {
    const tabs: ReturnType<typeof tab>[] = [];
    let reloads = 0;
    for (let i = 0; i < max; i++) {
        const t = tab({ ...o, store });
        const g = guard(t);
        t.state.drawn = drawn(g.skip);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        tabs.push(t);
        reloads += t.state.reloads;
        if (t.state.reloads === 0) break;
        store = t.store;
    }
    return { reloads, tabs, last: tabs[tabs.length - 1]! };
}

describe("the boot guard: a blank page", () => {
    it("is reloaded once WITH Subline after 20 visible seconds (step 1), the step stored first; nothing is held", () => {
        const t = tab();
        expect(guard(t).skip).toBe(false);
        t.load();
        t.pass(BOOT_WAIT_MS - 1_000);
        expect(t.state.reloads).toBe(0);
        t.pass(2_000);
        expect(t.state.reloads).toBe(1);
        expect(stored(t).step).toMatchObject({ v: V, n: 1 });
        expect(typeof stored(t).step.build).toBe("string");
        expect(stored(t).bad).toBeUndefined();
        expect(stored(t).report).toBeUndefined();
        expect(t.state.errors[0]).toContain("Reloading once with Subline");
        // The reloaded page runs Subline.
        expect(guard(tab({ store: t.store })).skip).toBe(false);
    });

    it("a window Discord popped out (a call, a chat) is never watched, so it can never store a trip", () => {
        const t = tab({ opener: "discord" });
        expect(guard(t).skip).toBe(false);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
        expect(t.store[BOOT_GUARD_KEY]).toBeUndefined();
    });

    it("a page that draws keeps no step and no trip", () => {
        const t = tab({ drawn: true, store: {} });
        guard(t);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.store[BOOT_GUARD_KEY]).toBeUndefined();
    });

    it("a tab another site opened is still watched", () => {
        const t = tab({ opener: "other" });
        guard(t);
        t.load();
        t.pass(BOOT_WAIT_MS + 1_000);
        expect(t.state.reloads).toBe(1);
    });

    it("a page that draws anything is left alone", () => {
        const t = tab({ drawn: true });
        guard(t);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
        expect(t.store[BOOT_GUARD_KEY]).toBeUndefined();
    });

    it("the page drawing late, inside the time, is left alone", () => {
        const t = tab();
        guard(t);
        t.load();
        t.pass(BOOT_WAIT_MS - 5_000);
        t.state.drawn = true;
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
    });

    it("the clock waits for the page's load event (a slow network never trips it)", () => {
        const t = tab();
        guard(t);
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
    });

    it("a background tab, or no network, does not count", () => {
        const hidden = tab({ hidden: true });
        guard(hidden);
        hidden.load();
        hidden.pass(10 * BOOT_WAIT_MS);
        expect(hidden.state.reloads).toBe(0);
        hidden.state.hidden = false;
        hidden.pass(BOOT_WAIT_MS + 1_000);
        expect(hidden.state.reloads).toBe(1);

        const offline = tab({ offline: true });
        guard(offline);
        offline.load();
        offline.pass(10 * BOOT_WAIT_MS);
        expect(offline.state.reloads).toBe(0);
    });

    it("a frame never watches or reloads (the top page does)", () => {
        const t = tab({ frame: true });
        expect(guard(t).skip).toBe(false);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
    });

    it("blocked storage: never skips, never watches (a trip could not be remembered)", () => {
        const t = tab({ store: null });
        expect(guard(t).skip).toBe(false);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
    });
});

describe("the boot guard: the evidence steps (owner rule 2026-11-14)", () => {
    it("step 1 drawing (a hiccup) clears the step: Subline stays on, nothing held, no more reloads", () => {
        const a = blankLoad({});
        const t = tab({ store: a.t.store, drawn: true });
        expect(guard(t).skip).toBe(false);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
        expect(stored(t).step).toBeUndefined();
        expect(stored(t).bad).toBeUndefined();
    });

    it("still blank with Subline: reloaded once WITHOUT Subline (step 2), stored first", () => {
        const a = blankLoad({});
        const b = blankLoad(a.t.store);
        expect(b.g.skip).toBe(false);
        expect(b.t.state.reloads).toBe(1);
        expect(stored(b.t).step).toMatchObject({ v: V, n: 2 });
        expect(stored(b.t).bad).toBeUndefined();
        expect(b.t.state.errors.join(" ")).toContain("Reloading once without Subline");
        expect(guard(tab({ store: b.t.store }))).toMatchObject({ skip: true, probe: true, off: false });
    });

    it("Discord draws without Subline (step 4): Subline is the cause, held as before, with the report", () => {
        const { c, g } = heldPath();
        expect(g).toMatchObject({ skip: true, probe: true });
        expect(c.state.reloads).toBe(0);
        expect(stored(c)).toMatchObject({ bad: { v: V, id: ID }, trips: 1, report: true });
        expect(stored(c).step).toBeUndefined();
        expect(c.state.events).toEqual([BOOT_HELD_EVENT]);
        const later = tab({ store: c.store });
        expect(guard(later)).toMatchObject({ skip: true, probe: false });
        later.load();
        later.pass(10 * BOOT_WAIT_MS);
        expect(later.state.reloads).toBe(0);
    });

    it("blank without Subline too (step 3): not Subline. Nothing held, no report, Subline runs from the next load", () => {
        const a = blankLoad({});
        const b = blankLoad(a.t.store);
        const c = blankLoad(b.t.store);
        expect(c.g).toMatchObject({ skip: true, probe: true });
        expect(c.t.state.reloads).toBe(0);
        const rec = stored(c.t);
        expect(rec.step).toBeUndefined();
        expect(rec.bad).toBeUndefined();
        expect(rec.report).toBeUndefined();
        expect(rec.notSubline).toMatchObject({ v: V, id: ID, count: 1 });
        expect(c.t.state.events).toEqual([]);
        expect(c.t.state.errors.join(" ")).toContain("not Subline");
        expect(guard(tab({ store: c.t.store }))).toMatchObject({ skip: false, probe: false });
    });

    it("after a not-Subline result: no new steps on the same Discord build inside the gap; a new build or the gap passing gets them", () => {
        const c = blankLoad(blankLoad(blankLoad({}).t.store).t.store);
        const at = stored(c.t).notSubline.at as number;
        const same = tab({ store: { ...c.t.store } });
        expect(guard(same).skip).toBe(false);
        same.load();
        same.pass(10 * BOOT_WAIT_MS);
        expect(same.state.reloads).toBe(0);
        expect(stored(same).step).toBeUndefined();

        const changed = tab({ store: { ...c.t.store }, scripts: ["https://discord.com/assets/web.new222.js"] });
        guard(changed);
        changed.load();
        changed.pass(BOOT_WAIT_MS + 1_000);
        expect(changed.state.reloads).toBe(1);
        expect(stored(changed).step).toMatchObject({ n: 1 });

        const later = tab({ store: { ...c.t.store } });
        later.setClock(at + BOOT_RETRY_GAP_MS + 1);
        guard(later);
        later.load();
        later.pass(BOOT_WAIT_MS + 1_000);
        expect(later.state.reloads).toBe(1);
    });

    it("never a loop: at most two reloads per blank start, whatever the page does next", () => {
        // Blank everywhere (Discord itself is down): two reloads, then not Subline; a manual reload adds none.
        const down = reloadChain(() => false);
        expect(down.reloads).toBe(2);
        expect(stored(down.last).notSubline).toMatchObject({ count: 1 });
        expect(reloadChain(() => false, down.last.store).reloads).toBe(0);
        // Blank only with Subline: two reloads, then held; every later load stays plain with no reload.
        const ours = reloadChain(skip => skip);
        expect(ours.reloads).toBe(2);
        expect(stored(ours.last).bad).toMatchObject({ v: V });
        expect(reloadChain(skip => skip, ours.last.store).reloads).toBe(0);
        // Drawn: none.
        expect(reloadChain(() => true).reloads).toBe(0);
        // Blank with Subline, then drawing once reloaded (a hiccup): one reload, Subline on.
        let first = true;
        const hiccup = reloadChain(() => { const d = !first; first = false; return d; });
        expect(hiccup.reloads).toBe(1);
        expect(stored(hiccup.last).bad).toBeUndefined();
    });

    it("storage that takes no writes: the step cannot be stored, so nothing reloads (never a loop)", () => {
        for (const writes of ["throw", "drop"] as const) {
            const chain = reloadChain(() => false, {}, { writes });
            expect(chain.reloads).toBe(0);
            expect(chain.last.state.errors.join(" ")).toContain("could not store");
        }
        // Writes that fail only for step 2: one reload with Subline, then none.
        const a = blankLoad({});
        const b = blankLoad(a.t.store, { writes: "throw" });
        expect(b.t.state.reloads).toBe(0);
        expect(b.g.skip).toBe(false);
    });

    it("a stale step, one for another version, or one out of shape is ignored (Subline runs, no probe)", () => {
        const stepAt = (over: Record<string, unknown>) => ({ [BOOT_GUARD_KEY]: JSON.stringify({ step: { v: V, n: 2, at: wall, build: "x", ...over } }) });
        for (const store of [stepAt({ at: wall - BOOT_STEP_TTL_MS - 1 }), stepAt({ v: "0.2.11" }), stepAt({ n: 3 }), stepAt({ at: "x" }), stepAt({ at: wall + 3_600_000 })]) {
            const t = tab({ store });
            expect(guard(t)).toMatchObject({ skip: false, probe: false });
        }
        expect(guard(tab({ store: stepAt({}) }))).toMatchObject({ skip: true, probe: true });
    });

    it("frames and popped-out windows never probe or reload while a step is stored", () => {
        const b = blankLoad(blankLoad({}).t.store);
        for (const o of [{ frame: true }, { opener: "discord" as const }]) {
            const t = tab({ ...o, store: { ...b.t.store } });
            expect(guard(t)).toMatchObject({ skip: false, probe: false });
            t.load();
            t.pass(10 * BOOT_WAIT_MS);
            expect(t.state.reloads).toBe(0);
        }
    });

    it("keeps the step wait and the step lifetime sane", () => {
        expect(BOOT_STEP_TTL_MS).toBeGreaterThan(2 * BOOT_WAIT_MS);
        expect(BOOT_STEP_TTL_MS).toBeLessThan(BOOT_RETRY_GAP_MS);
    });
});

describe("the boot guard: after a trip", () => {
    const tripped = (over: Record<string, unknown> = {}) => {
        const { c } = heldPath();
        const rec = stored(c);
        return { store: { [BOOT_GUARD_KEY]: JSON.stringify({ ...rec, ...over }) }, at: rec.bad.at as number };
    };

    it("Subline gets one more try when Discord changed, at most once per gap", () => {
        const { store } = tripped();
        const t = tab({ store, scripts: ["https://discord.com/assets/web.new222.js"] });
        expect(guard(t).skip).toBe(true);
        t.load();
        expect(t.state.reloads).toBe(1);
        expect(stored(t).bad).toBeUndefined();
        expect(typeof stored(t).retryAt).toBe("number");
        // Blank again on the new build: the steps again (with, then without Subline), then held, with no retry inside the gap.
        const scripts = ["https://discord.com/assets/web.new222.js"];
        const again = tab({ store: t.store, scripts });
        again.setClock(stored(t).retryAt + 1_000);
        expect(guard(again).skip).toBe(false);
        again.load();
        again.pass(BOOT_WAIT_MS + 1_000);
        expect(again.state.reloads).toBe(1);
        const without = blankLoad(again.store, { scripts });
        expect(without.t.state.reloads).toBe(1);
        const drew = tab({ store: without.t.store, scripts, drawn: true });
        expect(guard(drew)).toMatchObject({ skip: true, probe: true });
        drew.load();
        expect(stored(drew).bad).toMatchObject({ v: V, id: ID });
        const third = tab({ store: drew.store, scripts: ["https://discord.com/assets/web.other333.js"] });
        third.setClock(drew.now() + 60_000);
        expect(guard(third).skip).toBe(true);
        third.load();
        expect(third.state.reloads).toBe(0);
    });

    it("the same Discord build stays plain; a new add-on version or a day later tries again", () => {
        const { store, at } = tripped();
        const same = tab({ store: { ...store } });
        same.setClock(at + 3_600_000);
        expect(guard(same).skip).toBe(true);
        same.load();
        expect(same.state.reloads).toBe(0);

        const newer = tab({ store: { ...store } });
        expect(guard(newer, "0.2.13").skip).toBe(false);

        const later = tab({ store: { ...store } });
        later.setClock(at + BOOT_HOLD_MS + 1);
        expect(guard(later).skip).toBe(false);
    });

    it("a stored value that is not ours (or broken) is ignored", () => {
        for (const raw of ["{", "null", "42", JSON.stringify({ bad: { v: V, at: "x" } }), JSON.stringify({ bad: { v: V, at: Date.UTC(2030, 0, 1) } })]) {
            const t = tab({ store: { [BOOT_GUARD_KEY]: raw } });
            expect(guard(t).skip).toBe(false);
        }
    });

    it("keeps the retry gap at least a few hours", () => {
        expect(BOOT_RETRY_GAP_MS).toBeGreaterThanOrEqual(3_600_000);
    });
});

describe("the built bundle", () => {
    const built = guardBoot(guardSecondVencord(BUNDLE), V, ID);

    it("starts Vencord when the guard says go", () => {
        const t = tab();
        t.run(built);
        expect(t.win.started).toBe(1);
    });

    const blankBuilt = (store: Record<string, string>) => {
        const t = tab({ store });
        t.run(built);
        t.load();
        t.pass(BOOT_WAIT_MS + 1_000);
        return t;
    };

    it("step 1 runs Vencord again; step 2 runs none and shows no notice until it knows", () => {
        const first = blankBuilt({});
        expect(first.win.started).toBe(1);
        expect(first.state.reloads).toBe(1);
        const second = blankBuilt(first.store);
        expect(second.win.started).toBe(1);
        expect(second.state.reloads).toBe(1);
        const probe = tab({ store: second.store });
        probe.run(built);
        expect(probe.win.started).toBeUndefined();
        probe.load();
        probe.pass(1_000);
        expect(probe.state.notices).toEqual([]);
    });

    it("Discord drawing without Subline: held, the notice on the page, the held event for the report; later loads too", () => {
        const second = blankBuilt(blankBuilt({}).store);
        const probe = tab({ store: second.store, drawn: true });
        probe.run(built);
        probe.load();
        expect(probe.win.started).toBeUndefined();
        expect(probe.state.notices).toEqual([BOOT_PAUSED_COPY]);
        expect(probe.state.events).toEqual([BOOT_HELD_EVENT]);
        expect(stored(probe)).toMatchObject({ bad: { v: V, id: ID }, trips: 1, report: true });
        expect(probe.state.reloads).toBe(0);
        const t = tab({ store: probe.store });
        t.run(built);
        expect(t.win.started).toBeUndefined();
        t.load();
        expect(t.state.notices).toEqual([BOOT_PAUSED_COPY]);
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
    });

    it("Discord blank without Subline too: no notice, no hold, and the next load runs Vencord", () => {
        const second = blankBuilt(blankBuilt({}).store);
        const probe = blankBuilt(second.store);
        expect(probe.win.started).toBeUndefined();
        expect(probe.state.notices).toEqual([]);
        expect(probe.state.events).toEqual([]);
        expect(probe.state.reloads).toBe(0);
        expect(stored(probe).bad).toBeUndefined();
        const next = tab({ store: probe.store, drawn: true });
        next.run(built);
        expect(next.win.started).toBe(1);
    });

    it("fails the build if Vencord's bundle start changed", () => {
        expect(() => guardBoot(BUNDLE, V, ID)).toThrow();
    });
});

describe("the trip report (content.js)", () => {
    const CONTENT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "packaging", "browser", "content.js"), "utf8");

    function contentWorld(rec: unknown, answer: unknown = { ok: true, value: true }, host = "discord.com", o: { top?: boolean; switchAnswer?: unknown; pending?: Promise<unknown> } = {}) {
        const store: Record<string, string> = rec === undefined ? {} : { [BOOT_GUARD_KEY]: JSON.stringify(rec) };
        const sent: any[] = [];
        const onLoad: (() => void)[] = [];
        const onHeld: (() => void)[] = [];
        const timers: (() => void)[] = [];
        const window: any = {
            location: { origin: `https://${host}`, hostname: host },
            localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
            addEventListener: (type: string, fn: () => void) => { if (type === "load") onLoad.push(fn); if (type === BOOT_HELD_EVENT) onHeld.push(fn); },
            postMessage: () => { }
        };
        if (o.top) window.top = window;
        const chrome = { runtime: { id: "x", getManifest: () => ({ version: V }), getURL: (p: string) => p, sendMessage: (m: any) => { sent.push(m); return m.method === "relayPatchHealth" && o.pending ? o.pending : Promise.resolve(m.method === "relaySwitch" ? o.switchAnswer : answer); } } };
        vm.runInContext(CONTENT, vm.createContext({
            window, chrome, crypto: globalThis.crypto, document: { addEventListener: () => { } },
            console: { warn() { }, error() { }, log() { } },
            setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; }, setInterval: () => 0, clearInterval: () => { }
        }));
        return {
            sent, store,
            async loadAndWait() { for (const f of onLoad.splice(0)) f(); for (const t of timers.splice(0)) t(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); },
            /** The guard's held event (step 4), and its timers run. */
            async held() { for (const f of onHeld) f(); for (const t of timers.splice(0)) t(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); },
            setRecord(v: unknown) { store[BOOT_GUARD_KEY] = JSON.stringify(v); }
        };
    }
    const trip = { bad: { v: V, id: ID, at: 1, build: "abc" }, trips: 1, report: true };

    it("tells the relay once, as a guard row it accepts, with an install id of its own", async () => {
        const w = contentWorld(trip, { ok: true, value: true }, "ptb.discord.com");
        await w.loadAndWait();
        expect(w.sent).toHaveLength(1);
        expect(w.sent[0].method).toBe("relayPatchHealth");
        const [install, json] = w.sent[0].args;
        expect(install).toMatch(/^free_[0-9a-f]{32}$/);
        expect(JSON.parse(json)).toEqual({ v: 1, plugin: V, build: ID, channel: "ptb", discordBuild: 0, failed: [{ plugin: "VcTranslate", find: "guard:bootGuard", state: "threw" }] });
        const after = JSON.parse(w.store[BOOT_GUARD_KEY]!);
        expect(after.report).toBe(false);
        expect(after.install).toBe(install);
        expect(after.bad).toEqual(trip.bad);
    });

    it("keeps the report for the next load when the relay did not take it", async () => {
        for (const answer of [{ ok: true, value: false }, { ok: false, refused: "add-on unavailable" }, null]) {
            const w = contentWorld(trip, answer);
            await w.loadAndWait();
            expect(w.sent).toHaveLength(1);
            expect(JSON.parse(w.store[BOOT_GUARD_KEY]!).report).toBe(true);
        }
    });

    it("a hold decided after the load's report (step 4) is told at once on the guard's event, once", async () => {
        const w = contentWorld({ step: { v: V, n: 2, at: 1 } });
        await w.loadAndWait();
        expect(w.sent.filter(m => m.method === "relayPatchHealth")).toHaveLength(0);
        w.setRecord(trip);
        await w.held();
        expect(w.sent.filter(m => m.method === "relayPatchHealth")).toHaveLength(1);
        expect(JSON.parse(w.store[BOOT_GUARD_KEY]!).report).toBe(false);
        await w.held();
        expect(w.sent.filter(m => m.method === "relayPatchHealth")).toHaveLength(1);
    });

    it("never sends twice while one report is on its way", async () => {
        let settle: (v: unknown) => void = () => { };
        const pending = new Promise(r => { settle = r; });
        const w = contentWorld(trip, undefined, "discord.com", { pending });
        await w.loadAndWait();
        await w.held();
        expect(w.sent.filter(m => m.method === "relayPatchHealth")).toHaveLength(1);
        settle({ ok: true, value: true });
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        expect(JSON.parse(w.store[BOOT_GUARD_KEY]!).report).toBe(false);
    });

    it("a not-Subline record is never reported", async () => {
        const w = contentWorld({ notSubline: { v: V, id: ID, at: 1, build: "abc", count: 1 } });
        await w.loadAndWait();
        await w.held();
        expect(w.sent.filter(m => m.method === "relayPatchHealth")).toHaveLength(0);
    });

    it("sends nothing without a trip to report, or with one out of shape", async () => {
        for (const rec of [undefined, { ...trip, report: false }, { report: true }, { ...trip, bad: { ...trip.bad, id: "nothex" } }]) {
            const w = contentWorld(rec);
            await w.loadAndWait();
            expect(w.sent).toEqual([]);
        }
    });
});

describe("the real-Discord guard check's sabotage (scripts/bootGuardCheck.mjs)", async () => {
    const { breakBundle, SABOTAGE } = await import("../../scripts/bootGuardCheck.mjs");
    const built = guardBoot(guardSecondVencord(BUNDLE), V, ID);

    it("goes into Vencord's own path only, once, after the guard's skip", () => {
        const broken = breakBundle(built);
        expect(broken.split(SABOTAGE)).toHaveLength(2);
        expect(broken.indexOf(SABOTAGE)).toBeGreaterThan(broken.indexOf("if(sublineBoot.skip)"));
        expect(broken.indexOf(SABOTAGE)).toBeGreaterThan(broken.indexOf("else{"));
        expect(broken.replace(SABOTAGE, "")).toBe(built);
    });

    it("refuses a bundle without Vencord's path start", () => {
        expect(() => breakBundle(BUNDLE)).toThrow(/not once/);
    });
});

describe("the desktop app (renderer.js)", () => {
    const RENDERER = "// Vencord c0fe7b1\n// Standalone: true\n"
        + "\"use strict\";var Vencord=(()=>{globalThis.started=(globalThis.started||0)+1;return{ours:true};})();\n"
        + "//# sourceURL=file:///VencordRenderer\n//# sourceMappingURL=vencord://renderer.js.map\n/*! For license information please see renderer.js.LEGAL.txt */\n";
    const built = guardDesktopBoot(RENDERER, V, ID);
    const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

    function desktop(store: Record<string, string>, answer: () => unknown = () => Promise.resolve(true), host = "discord.com", helpers = true, drawn = true) {
        const t = tab({ store, drawn });
        const sent: [string, string][] = [];
        if (helpers) t.win.VencordNative = { pluginHelpers: { VcTranslate: { relayPatchHealth: (i: string, j: string) => { sent.push([i, j]); return answer(); } } } };
        t.win.crypto = { getRandomValues: (a: Uint8Array) => { for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) & 255; return a; } };
        t.win.location.hostname = host;
        return { t, sent };
    }

    it("starts Vencord when the guard says go", () => {
        const t = tab();
        t.run(built);
        expect(t.win.started).toBe(1);
    });

    it("the desktop trip is off: a blank window is never watched, reloaded or skipped", async () => {
        const t = tab();
        t.run(built);
        expect(t.win.started).toBe(1);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        await flush();
        expect(t.state.reloads).toBe(0);
        expect(t.store[BOOT_GUARD_KEY]).toBeUndefined();
        // The next start runs Vencord again: nothing was stored, nothing is skipped.
        const next = tab({ store: t.store });
        next.run(built);
        expect(next.win.started).toBe(1);
    });

    it("a trip stored before (an add-on's, or an earlier desktop build's) never skips Subline on desktop, and nothing is sent", async () => {
        const held = { [BOOT_GUARD_KEY]: JSON.stringify({ bad: { v: V, id: ID, at: wall, build: "abc" }, trips: 1, report: true }) };
        const { t, sent } = desktop(held, undefined, "canary.discord.com");
        t.run(built);
        expect(t.win.started).toBe(1);
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        await flush();
        expect(t.state.notices).toEqual([]);
        expect(t.state.reloads).toBe(0);
        expect(sent).toHaveLength(0);
    });

    it("the add-on keeps its trip: the same guard in the add-on's bundle reloads a blank page once with Subline, then once without", () => {
        const addon = guardBoot(guardSecondVencord(BUNDLE), V, ID);
        let store: Record<string, string> = {};
        for (let i = 0; i < 2; i++) {
            const t = tab({ store });
            t.run(addon);
            expect(t.win.started).toBe(1);
            t.load();
            t.pass(BOOT_WAIT_MS + 1_000);
            expect(t.state.reloads).toBe(1);
            store = t.store;
        }
        const next = tab({ store });
        next.run(addon);
        expect(next.win.started).toBeUndefined();
    });

    it("bootGuardCall marks only the desktop call (trip: false); the add-on's call has no such mark", () => {
        expect(bootGuardCall(V, ID, { trip: false })).toContain("\"trip\":false");
        expect(bootGuardCall(V, ID)).not.toContain("\"trip\":false");
        expect(built).toContain("\"trip\":false");
    });

    it("fails the build if Vencord's renderer start or end changed", () => {
        expect(() => guardDesktopBoot(BUNDLE, V, ID)).toThrow();
        expect(() => guardDesktopBoot(RENDERER.replace("VencordRenderer", "VencordX"), V, ID)).toThrow();
    });
});

describe("the sabotage also fits the desktop renderer.js", async () => {
    const { breakBundle, SABOTAGE } = await import("../../scripts/bootGuardCheck.mjs");
    it("goes into Vencord's path after the desktop guard's skip, once", () => {
        const renderer = "\"use strict\";var Vencord=(()=>{return 1})();\n//# sourceURL=file:///VencordRenderer\n";
        const built = guardDesktopBoot(renderer, V, ID);
        const broken = breakBundle(built);
        expect(broken.split(SABOTAGE)).toHaveLength(2);
        expect(broken.indexOf(SABOTAGE)).toBeGreaterThan(broken.indexOf("if(sublineBoot.skip)"));
        expect(broken.replace(SABOTAGE, "")).toBe(built);
    });
});

describe("the version switch (relay versionSwitch.ts)", () => {
    const offFor = (v: string, at: number) => ({ [BOOT_GUARD_KEY]: JSON.stringify({ off: { v, at } }) });

    it("a stored off for THIS version skips Subline before Vencord, with its own notice, and never watches", () => {
        const t = tab({ store: offFor(V, wall) });
        expect(guard(t)).toMatchObject({ skip: true, off: true });
        t.load();
        t.pass(10 * BOOT_WAIT_MS);
        expect(t.state.reloads).toBe(0);
        const b = tab({ store: offFor(V, wall) });
        b.run(guardBoot(guardSecondVencord(BUNDLE), V, ID));
        expect(b.win.started).toBeUndefined();
        b.load();
        expect(b.state.notices).toEqual([BOOT_OFF_COPY]);
    });

    it("an off for another version, an expired one, or a broken one changes nothing", () => {
        for (const store of [offFor("0.2.11", wall), offFor(V, wall - BOOT_OFF_HOLD_MS - 1), offFor(V, wall + 3_600_000), { [BOOT_GUARD_KEY]: JSON.stringify({ off: "yes" }) }]) {
            const t = tab({ store });
            expect(guard(t).skip).toBe(false);
        }
    });

    describe("desktop: renderer.js asks and stores the answer", () => {
        const RENDERER = "\"use strict\";var Vencord=(()=>{globalThis.started=(globalThis.started||0)+1;return{}})();\n//# sourceURL=file:///VencordRenderer\n";
        const built = guardDesktopBoot(RENDERER, V, ID);
        const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
        function desk(store: Record<string, string>, answer: unknown) {
            const t = tab({ store });
            const asked: string[] = [];
            t.win.VencordNative = { pluginHelpers: { VcTranslate: { relaySwitch: (a: string) => { asked.push(a); return Promise.resolve(answer); }, relayPatchHealth: () => Promise.resolve(true) } } };
            return { t, asked };
        }

        it("off: stored for the next start; this start keeps running", async () => {
            const { t, asked } = desk({}, true);
            t.run(built);
            expect(t.win.started).toBe(1);
            t.load();
            t.pass(3_000);
            await flush();
            expect(asked).toEqual([V]);
            expect(stored(t).off).toMatchObject({ v: V });
            const next = tab({ store: t.store });
            next.run(built);
            expect(next.win.started).toBeUndefined();
            expect(next.state.notices).toEqual([BOOT_OFF_COPY]);
        });

        it("on again: asked while skipped too, the stored off is removed, and the next start runs Subline", async () => {
            const { t, asked } = desk(offFor(V, wall), false);
            t.run(built);
            expect(t.win.started).toBeUndefined();
            t.load();
            t.pass(3_000);
            await flush();
            expect(asked).toEqual([V]);
            expect(stored(t).off).toBeUndefined();
            const next = tab({ store: t.store });
            next.run(built);
            expect(next.win.started).toBe(1);
        });

        it("unknown (null) keeps what is stored; no helpers changes nothing and throws nothing", async () => {
            const { t } = desk(offFor(V, wall), null);
            t.run(built);
            t.load();
            t.pass(3_000);
            await flush();
            expect(stored(t).off).toMatchObject({ v: V });
            const bare = tab();
            expect(() => bare.run(built)).not.toThrow();
            bare.load();
            bare.pass(3_000);
            expect(bare.store[BOOT_GUARD_KEY]).toBeUndefined();
        });
    });
});

describe("the version switch in content.js (the add-on)", () => {
    const CONTENT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "packaging", "browser", "content.js"), "utf8");
    function world(rec: unknown, answer: unknown, top = true) {
        const store: Record<string, string> = rec === undefined ? {} : { [BOOT_GUARD_KEY]: JSON.stringify(rec) };
        const sent: any[] = [];
        const onLoad: (() => void)[] = [];
        const timers: (() => void)[] = [];
        const window: any = {
            location: { origin: "https://discord.com", hostname: "discord.com" },
            localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
            addEventListener: (type: string, fn: () => void) => { if (type === "load") onLoad.push(fn); },
            postMessage: () => { }
        };
        window.top = top ? window : {};
        const chrome = { runtime: { id: "x", getManifest: () => ({ version: V }), getURL: (p: string) => p, sendMessage: (m: any) => { sent.push(m); return Promise.resolve(m.method === "relaySwitch" ? answer : { ok: true, value: true }); } } };
        vm.runInContext(CONTENT, vm.createContext({
            window, chrome, crypto: globalThis.crypto, document: { addEventListener: () => { } },
            console: { warn() { }, error() { }, log() { } },
            setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; }, setInterval: () => 0, clearInterval: () => { }
        }));
        return {
            sent, store,
            async start() { for (const f of onLoad.splice(0)) f(); for (const t of timers.splice(0)) t(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); }
        };
    }
    const rec = (w: { store: Record<string, string> }) => JSON.parse(w.store[BOOT_GUARD_KEY] ?? "null");

    it("asks once with addon/<version> and stores an off for the guard", async () => {
        const w = world(undefined, { ok: true, value: true });
        await w.start();
        expect(w.sent.filter(m => m.method === "relaySwitch").map(m => m.args)).toEqual([["addon/" + V]]);
        expect(rec(w).off).toMatchObject({ v: V });
        expect(typeof rec(w).off.at).toBe("number");
    });

    it("on again removes the off and keeps the rest of the record", async () => {
        const w = world({ off: { v: V, at: 1 }, trips: 2 }, { ok: true, value: false });
        await w.start();
        expect(rec(w)).toEqual({ trips: 2 });
    });

    it("an unknown answer or a refusal keeps what is stored; a frame never asks", async () => {
        for (const a of [{ ok: true, value: null }, { ok: false, refused: "unknown method" }, undefined]) {
            const w = world({ off: { v: V, at: 1 } }, a);
            await w.start();
            expect(rec(w)).toEqual({ off: { v: V, at: 1 } });
        }
        const f = world(undefined, { ok: true, value: true }, false);
        await f.start();
        expect(f.sent.filter(m => m.method === "relaySwitch")).toEqual([]);
    });
});
