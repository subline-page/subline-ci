/**
 * The browser add-on's web transport: the plugin's calls leave Discord's page
 * (pageBridge.js), pass the content script (content.js) and run in the
 * add-on's background (router.ts), which reaches two hosts and no others.
 *
 * The two page-side files are plain scripts, run here in a sandbox with a
 * fake window and a fake runtime, exactly as they are shipped. The built
 * background is exercised too when `pnpm build:web` has been run.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
    addonAppHeader,
    addonOsLabel,
    ALLOWED_ORIGINS,
    BRIDGE_METHODS,
    BROWSER_ENGINES,
    CALL_TAG,
    cleanArgs,
    ENGINE_UNAVAILABLE,
    guardFetch,
    isAllowedUrl,
    isFromDiscord,
    type NativeFunctions,
    route,
    TECHNICAL_DATA,
    technicalDataAllowed
} from "../packaging/browser/router";
import { ADDON_VERSION, NETWORK_HOSTS } from "../scripts/webManifest.mjs";

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const BROWSER_DIR = join(INSTALLER_DIR, "packaging", "browser");
const PAGE_BRIDGE = readFileSync(join(BROWSER_DIR, "pageBridge.js"), "utf8");
const CONTENT = readFileSync(join(BROWSER_DIR, "content.js"), "utf8");
const TRANSPORT_TS = readFileSync(join(INSTALLER_DIR, "..", "src", "userplugins", "vcTranslate", "transport.ts"), "utf8");

const OWN_ID = "subline-addon-id";
const DISCORD = { id: OWN_ID, url: "https://discord.com/channels/@me" };

/** A native.ts stand-in that records each call and answers with a fixed shape. */
function fakeNative() {
    const calls: { method: string; args: unknown[] }[] = [];
    const answer = (method: string) => async (_event: undefined, ...args: unknown[]) => {
        calls.push({ method, args });
        if (method === "relayPatchHealth") return true;
        if (method === "translateBatch") return { ok: true, results: [{ id: "1", text: "hi" }] };
        if (method === "relayCheckout") return { ok: true, url: "https://checkout.example/x" };
        if (method === "relayRedeem") return { ok: true, code: "SUB-CODE" };
        if (method === "relaySendFeedback") return { ok: true };
        if (method === "relayEvent") return true;
        return { ok: true, plan: "automatic", used: 0, cap: 0, automatic: true, ai: false, linked: true };
    };
    const native = Object.fromEntries(BRIDGE_METHODS.map(m => [m, vi.fn(answer(m))])) as unknown as NativeFunctions;
    return { native, calls };
}

describe("router: who may call", () => {
    it("takes only this add-on's content script on Discord's site", () => {
        expect(isFromDiscord(DISCORD, OWN_ID)).toBe(true);
        expect(isFromDiscord({ id: OWN_ID, url: "https://ptb.discord.com/app" }, OWN_ID)).toBe(true);
        expect(isFromDiscord({ id: "another-addon", url: DISCORD.url }, OWN_ID)).toBe(false);
        expect(isFromDiscord({ id: OWN_ID, url: "https://evil.example/discord.com" }, OWN_ID)).toBe(false);
        expect(isFromDiscord({ id: OWN_ID, url: "https://notdiscord.com/app" }, OWN_ID)).toBe(false);
        expect(isFromDiscord({ id: OWN_ID, url: "http://discord.com/app" }, OWN_ID)).toBe(false);
        expect(isFromDiscord({ id: OWN_ID }, OWN_ID)).toBe(false);
    });

    it("refuses another sender before anything runs", async () => {
        const { native, calls } = fakeNative();
        const reply = await route(native, { tag: CALL_TAG, method: "relayStatus", args: ["c"] }, { id: OWN_ID, url: "https://evil.example/" }, OWN_ID);
        expect(reply).toEqual({ ok: false, refused: "sender" });
        expect(calls).toEqual([]);
    });
});

describe("router: what may be called", () => {
    it("refuses an unknown method, and never touches native for it", async () => {
        const { native, calls } = fakeNative();
        for (const method of ["reportStatus", "readStagedBuildId", "readStagedUpdate", "readAppSignals", "constructor", "__proto__", "toString", 7]) {
            const reply = await route(native, { tag: CALL_TAG, method, args: [] }, DISCORD, OWN_ID);
            expect(reply).toEqual({ ok: false, refused: "unknown method" });
        }
        expect(calls).toEqual([]);
    });

    it("refuses a message without the tag", async () => {
        const { native } = fakeNative();
        expect(await route(native, { method: "relayStatus", args: ["c"] }, DISCORD, OWN_ID)).toEqual({ ok: false, refused: "message" });
        expect(await route(native, null, DISCORD, OWN_ID)).toEqual({ ok: false, refused: "message" });
    });

    it("refuses arguments that do not fit the method", async () => {
        const { native, calls } = fakeNative();
        const bad: [string, unknown][] = [
            ["relayStatus", "not an array"],
            ["relayStatus", [7]],
            ["relayLink", ["cred", "install"]],
            // 0.2.8: a link names the account (expect): three strings are not enough.
            ["relayLink", ["cred", "install", "code"]],
            ["relayLinkPoll", ["cred", "install", "state"]],
            ["relayLinkPoll", ["cred", "install", "state", "expect", 123456]],
            ["relayMoveStart", ["cred"]],
            ["relayMoveFinish", ["cred", "install", "ticket", "code"]],
            ["relayRedeem", ["install", "promo", "extra"]],
            ["translateBatch", ["relay", "key", "{}", "model", "yes"]],
            ["relayStatus", ["code", "install", ["prior"]]],
            ["relayPatchHealth", ["install", "x".repeat(2_000_001)]],
            // A funnel step: exactly three strings, the name included.
            ["relayEvent", ["cred", "install"]],
            ["relayEvent", ["cred", "install", null]],
            ["relayEvent", ["cred", "install", { e: "heard_reddit" }]],
            ["relayEvent", ["cred", "install", "heard_reddit", "extra"]]
        ];
        for (const [method, args] of bad) {
            expect(await route(native, { tag: CALL_TAG, method, args }, DISCORD, OWN_ID), method).toEqual({ ok: false, refused: "arguments" });
        }
        expect(calls).toEqual([]);
    });

    it("hands the arguments on as the desktop IPC would: null optionals left out, options rebuilt", async () => {
        expect(cleanArgs("relayStatus", ["code", null, { prior: true, check: "yes", extra: 1 }]))
            .toEqual(["code", undefined, { prior: true, check: false }]);
        expect(cleanArgs("relayStatus", ["code", "install", null])).toEqual(["code", "install"]);
        expect(cleanArgs("translateBatch", ["relay", "k", "{}", null, true, "inst"])).toEqual(["relay", "k", "{}", undefined, true, "inst"]);
        expect(cleanArgs("relayCheckout", ["code", "automatic"])).toEqual(["code", "automatic"]);
    });

    it("runs each bridge method and answers the native shape", async () => {
        const { native, calls } = fakeNative();
        const args: Record<string, unknown[]> = {
            translateBatch: ["relay", "SUB-CODE", "{\"items\":[]}", null, false, "free_" + "a".repeat(32)],
            relayStatus: ["SUB-CODE", "free_" + "a".repeat(32), { prior: false, check: true }],
            relayLink: ["SUB-CODE", "free_" + "a".repeat(32), "oauthcode", "111111111111111111"],
            relayLinkPoll: ["SUB-CODE", "free_" + "a".repeat(32), "s".repeat(43), "111111111111111111", null, "t".repeat(43)],
            relayMoveStart: ["SUB-CODE", "free_" + "a".repeat(32)],
            relayMoveFinish: ["SUB-CODE", "free_" + "a".repeat(32), "t".repeat(43), "oauthcode", "111111111111111111"],
            relayCheckout: ["SUB-CODE", "automatic", "free_" + "a".repeat(32)],
            relayRedeem: ["free_" + "a".repeat(32), "PROMO"],
            relayPatchHealth: ["free_" + "a".repeat(32), "{}"],
            relaySendFeedback: ["free_" + "a".repeat(32), "{}"],
            relayChannels: ["SUB-CODE", "free_" + "a".repeat(32), "{\"changes\":[]}"],
            relayPrefs: ["SUB-CODE", "free_" + "a".repeat(32), "{\"prefs\":{}}"],
            relayEvent: ["SUB-CODE", "free_" + "a".repeat(32), "heard_reddit"],
            relaySwitch: ["addon/0.2.12"],
            relaySummary: ["SUB-CODE", "free_" + "a".repeat(32), "{\"lang\":\"en\",\"messages\":[]}"]
        };
        for (const method of BRIDGE_METHODS) {
            const reply = await route(native, { tag: CALL_TAG, method, args: args[method] }, DISCORD, OWN_ID);
            expect(reply.ok, method).toBe(true);
        }
        expect(calls.map(c => c.method)).toEqual([...BRIDGE_METHODS]);
        expect(calls[0]!.args).toEqual(["relay", "SUB-CODE", "{\"items\":[]}", undefined, false, "free_" + "a".repeat(32)]);
        expect(calls[2]!.args).toEqual(["SUB-CODE", "free_" + "a".repeat(32), "oauthcode", "111111111111111111"]);
        // A null pairing code (JSON's undefined) is handed on as left out; the ticket stays.
        expect(calls[3]!.args).toEqual(["SUB-CODE", "free_" + "a".repeat(32), "s".repeat(43), "111111111111111111", undefined, "t".repeat(43)]);
        expect(calls[5]!.args).toEqual(["SUB-CODE", "free_" + "a".repeat(32), "t".repeat(43), "oauthcode", "111111111111111111"]);
    });

    it("answers any engine but the relay with an engine failure, and does not run it (0.2.9: AI only)", async () => {
        const { native, calls } = fakeNative();
        for (const engine of ["google", "judge", "claude", "gemini", "groq", "other"]) {
            const reply = await route(native, { tag: CALL_TAG, method: "translateBatch", args: [engine, "key", "{}"] }, DISCORD, OWN_ID);
            expect(reply).toEqual({ ok: true, value: ENGINE_UNAVAILABLE });
        }
        expect(calls).toEqual([]);
        expect(BROWSER_ENGINES).toEqual(["relay"]);
        const reply = await route(native, { tag: CALL_TAG, method: "translateBatch", args: ["relay", "SUB-CODE", "{}"] }, DISCORD, OWN_ID);
        expect(reply).toEqual({ ok: true, value: { ok: true, results: [{ id: "1", text: "hi" }] } });
        expect(calls.map(c => c.args[0])).toEqual(["relay"]);
    });

    it("turns a native function that throws into a refusal, never a rejection", async () => {
        const { native } = fakeNative();
        (native as any).relayStatus = async () => { throw new Error("boom"); };
        const spy = vi.spyOn(console, "error").mockImplementation(() => { });
        expect(await route(native, { tag: CALL_TAG, method: "relayStatus", args: ["c"] }, DISCORD, OWN_ID)).toEqual({ ok: false, refused: "failed" });
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe("router: a patch health report needs the user's consent where the manifest asks for it (Firefox)", () => {
    const report = { tag: CALL_TAG, method: "relayPatchHealth", args: ["free_" + "a".repeat(32), "{}"] };

    it("not allowed: not sent, answered false; other calls run as before", async () => {
        const { native, calls } = fakeNative();
        const consent = { technical: vi.fn(async () => false) };
        expect(await route(native, report, DISCORD, OWN_ID, consent)).toEqual({ ok: true, value: false });
        expect(calls).toEqual([]);
        expect(await route(native, { tag: CALL_TAG, method: "relayStatus", args: ["c"] }, DISCORD, OWN_ID, consent)).toMatchObject({ ok: true });
        expect(consent.technical).toHaveBeenCalledTimes(1);
    });

    it("allowed: sent", async () => {
        const { native, calls } = fakeNative();
        expect(await route(native, report, DISCORD, OWN_ID, { technical: async () => true })).toEqual({ ok: true, value: true });
        expect(calls.map(c => c.method)).toEqual(["relayPatchHealth"]);
    });

    it("no consent asked (Chromium): sent", async () => {
        const { native } = fakeNative();
        expect(await route(native, report, DISCORD, OWN_ID)).toEqual({ ok: true, value: true });
    });

    it("a funnel step or a heard-from answer is interaction data: not allowed, nothing is sent; allowed or Chromium, sent", async () => {
        const event = (e: string) => ({ tag: CALL_TAG, method: "relayEvent", args: ["free_" + "a".repeat(32), "i".repeat(32), e] });
        const { native, calls } = fakeNative();
        const no = { technical: vi.fn(async () => false) };
        for (const e of ["link_prompt", "heard_reddit"]) expect(await route(native, event(e), DISCORD, OWN_ID, no)).toEqual({ ok: true, value: false });
        expect(calls).toEqual([]);
        expect(no.technical).toHaveBeenCalledTimes(2);
        await route(native, event("heard_reddit"), DISCORD, OWN_ID, { technical: async () => true });
        await route(native, event("link_done"), DISCORD, OWN_ID);
        expect(calls.map(c => c.method)).toEqual(["relayEvent", "relayEvent"]);
    });

    it("reads Firefox's built-in data consent, and says no when it cannot tell", async () => {
        expect(await technicalDataAllowed({ getAll: async () => ({ permissions: [], data_collection: [TECHNICAL_DATA] }) })).toBe(true);
        expect(await technicalDataAllowed({ getAll: async () => ({ permissions: [], data_collection: [] }) })).toBe(false);
        // A Firefox older than the built-in consent: no data_collection key.
        expect(await technicalDataAllowed({ getAll: async () => ({ permissions: [] }) })).toBe(false);
        expect(await technicalDataAllowed({ getAll: async () => { throw new Error("no"); } })).toBe(false);
        expect(await technicalDataAllowed(undefined)).toBe(false);
    });
});

describe("router: only the relay is reachable", () => {
    it("names the same host as the manifests", () => {
        expect([...ALLOWED_ORIGINS].map(o => `${o}/*`)).toEqual(NETWORK_HOSTS);
    });

    it("fetches the relay, and nothing else (0.2.9: not Google's translate host either)", async () => {
        const inner = vi.fn(async () => new Response("{}"));
        const guarded = guardFetch(inner as unknown as typeof fetch);
        await guarded("https://relay.subline.page/v1/status", { method: "POST" });
        await guarded(new URL("https://relay.subline.page/v2/translate"));
        expect(inner).toHaveBeenCalledTimes(2);
        // Redirects are not followed off the host.
        expect((inner.mock.calls[0] as unknown[])[1]).toEqual({ method: "POST", redirect: "error" });

        for (const url of [
            "https://relay.subline.page.evil.example/v1/status",
            "http://relay.subline.page/v1/status",
            "https://api.anthropic.com/v1/messages",
            "https://generativelanguage.googleapis.com/x",
            "https://api.groq.com/x",
            "https://discord.com/api/v10/users/@me",
            "https://translate.googleapis.com/translate_a/single",
            "https://translate-pa.googleapis.com/v1/translate?q=x",
            "not a url"
        ]) {
            await expect(guarded(url), url).rejects.toThrow(/not allowed/);
        }
        expect(inner).toHaveBeenCalledTimes(2);
        expect(isAllowedUrl({ url: "https://relay.subline.page/x" })).toBe(true);
        expect(isAllowedUrl(42)).toBe(false);
    });
});

/* ------------------------------------------------------------------------- */
/* The page side, run as shipped                                             */
/* ------------------------------------------------------------------------- */

interface FakeWorld {
    window: any;
    /** Every timeout armed so far, to fire by hand (a cleared one does nothing). */
    timers: (() => void)[];
    sent: unknown[];
    flush(): Promise<void>;
    /** Let `ms` pass on a fake clock: intervals and timeouts run when due, messages in between. */
    advance(ms: number): Promise<void>;
    /** Turn the runtime into an orphaned one (the add-on was updated under the page). */
    orphan(): void;
}

/**
 * One Discord frame: a window both scripts share (as the page world and the
 * isolated world share the DOM and its message events), a runtime that hands
 * each message to `background`, JSON in between as in Chromium.
 */
function world(background: (message: unknown) => Promise<unknown> | unknown, options: { runtimeThrows?: boolean } = {}): FakeWorld {
    const listeners: ((event: unknown) => void)[] = [];
    const queue: (() => void)[] = [];
    const timers: (() => void)[] = [];
    const sent: unknown[] = [];
    let clock = 0;
    let orphaned = options.runtimeThrows === true;
    const timeouts = new Map<number, { fn: () => void; at: number }>();
    const intervals = new Map<number, { fn: () => void; every: number; next: number }>();
    let handles = 0;
    const window: any = {
        location: { origin: "https://discord.com" },
        addEventListener: (type: string, fn: (event: unknown) => void) => { if (type === "message") listeners.push(fn); },
        postMessage: (data: unknown, origin?: string) => {
            if (origin !== undefined && origin !== "https://discord.com" && origin !== "/") throw new Error("bad origin " + origin);
            const copy = structuredClone(data);
            queue.push(() => { for (const l of [...listeners]) l({ source: window, data: copy }); });
        }
    };
    const chrome = {
        runtime: {
            id: OWN_ID,
            getManifest: () => ({ version: "0.2.6" }),
            getURL: (p: string) => `chrome-extension://${OWN_ID}/${p}`,
            sendMessage: (message: unknown) => {
                if (orphaned) throw new Error("Extension context invalidated.");
                sent.push(message);
                return Promise.resolve(background(JSON.parse(JSON.stringify(message)))).then(r => r === undefined ? undefined : JSON.parse(JSON.stringify(r)));
            }
        }
    };
    const context = vm.createContext({
        window,
        document: { addEventListener: () => { } },
        chrome,
        console: { warn: () => { }, error: () => { }, log: () => { } },
        crypto: globalThis.crypto,
        setTimeout: (fn: () => void, ms = 0) => {
            const h = ++handles;
            timeouts.set(h, { fn, at: clock + ms });
            timers.push(() => { const t = timeouts.get(h); if (t) { timeouts.delete(h); t.fn(); } });
            return h;
        },
        clearTimeout: (h: number) => { timeouts.delete(h); },
        setInterval: (fn: () => void, ms: number) => { const h = ++handles; intervals.set(h, { fn, every: ms, next: clock + ms }); return h; },
        clearInterval: (h: number) => { intervals.delete(h); }
    });
    vm.runInContext(CONTENT, context);
    vm.runInContext(PAGE_BRIDGE, context);
    return {
        window,
        timers,
        sent,
        async flush() {
            for (let i = 0; i < 20; i++) {
                while (queue.length > 0) queue.shift()!();
                await new Promise(r => setImmediate(r));
            }
        },
        async advance(ms: number) {
            const end = clock + ms;
            while (clock < end) {
                clock = Math.min(end, clock + 1_000);
                for (const iv of [...intervals.values()]) {
                    while (iv.next <= clock) { iv.next += iv.every; iv.fn(); }
                }
                await this.flush();
                for (const [h, t] of [...timeouts]) {
                    if (t.at <= clock && timeouts.has(h)) { timeouts.delete(h); t.fn(); }
                }
                await this.flush();
            }
        },
        orphan() { orphaned = true; }
    };
}

async function callThrough(w: FakeWorld, method: string, ...args: unknown[]): Promise<unknown> {
    let result: unknown = "pending";
    w.window.__sublineWebTransport[method](...args).then((r: unknown) => { result = r; });
    await w.flush();
    return result;
}

describe("the page bridge and content script, end to end", () => {
    it("sets the global transport.ts reads, with exactly the bridge methods, frozen", () => {
        const w = world(() => undefined);
        expect(TRANSPORT_TS).toContain('export const WEB_TRANSPORT_GLOBAL = "__sublineWebTransport";');
        const t = w.window.__sublineWebTransport;
        expect(Object.keys(t).sort()).toEqual([...BRIDGE_METHODS].sort());
        expect(Object.isFrozen(t)).toBe(true);
        // Every method transport.ts's contract names is here.
        for (const m of BRIDGE_METHODS) expect(TRANSPORT_TS).toContain(`${m}(`);
    });

    it("carries a call to the router and the native answer back, unchanged", async () => {
        const { native, calls } = fakeNative();
        const w = world(message => route(native, message, DISCORD, OWN_ID));
        const install = "free_" + "b".repeat(32);

        const status = await callThrough(w, "relayStatus", "SUB-CODE", install, { prior: true });
        expect(status).toEqual({ ok: true, plan: "automatic", used: 0, cap: 0, automatic: true, ai: false, linked: true });
        expect(calls[0]).toEqual({ method: "relayStatus", args: ["SUB-CODE", install, { prior: true, check: false }] });
        // The message the background gets: the tag, the method, the arguments. Nothing else.
        expect(w.sent[0]).toEqual({ tag: CALL_TAG, method: "relayStatus", args: ["SUB-CODE", install, { prior: true }] });

        expect(await callThrough(w, "translateBatch", "relay", "SUB-CODE", "{}", undefined, false, install))
            .toEqual({ ok: true, results: [{ id: "1", text: "hi" }] });
        expect(calls[1]!.args).toEqual(["relay", "SUB-CODE", "{}", undefined, false, install]);
        expect(await callThrough(w, "relayPatchHealth", install, "{}")).toBe(true);
        expect(await callThrough(w, "relayLink", "SUB-CODE", install, "oauth", "111111111111111111")).toMatchObject({ ok: true, linked: true });
        expect(calls[3]).toEqual({ method: "relayLink", args: ["SUB-CODE", install, "oauth", "111111111111111111"] });
    });

    it("carries a funnel step (relayEvent) through, as the desktop does (heard-from answers from the add-on)", async () => {
        const { native, calls } = fakeNative();
        const w = world(message => route(native, message, DISCORD, OWN_ID));
        const install = "free_" + "c".repeat(32);
        expect(await callThrough(w, "relayEvent", "SUB-CODE", install, "heard_store")).toBe(true);
        expect(calls).toEqual([{ method: "relayEvent", args: ["SUB-CODE", install, "heard_store"] }]);
        expect(w.sent[0]).toEqual({ tag: CALL_TAG, method: "relayEvent", args: ["SUB-CODE", install, "heard_store"] });
    });

    it("resolves the method's failure, never rejects, when the background refuses", async () => {
        const w = world(() => ({ ok: false, refused: "sender" }));
        // A funnel step's failure is a plain false, as transport.ts expects.
        expect(await callThrough(w, "relayEvent", "c", "i", "heard_other")).toBe(false);
        expect(await callThrough(w, "relayStatus", "c")).toEqual({ ok: false, error: "unavailable" });
        expect(await callThrough(w, "relayPatchHealth", "i", "{}")).toBe(false);
        expect(await callThrough(w, "relaySendFeedback", "i", "{}")).toEqual({ ok: false, error: "unavailable" });
        expect(await callThrough(w, "translateBatch", "relay", "c", "{}")).toEqual({ ok: false, error: "unavailable" });
    });

    it("resolves the failure when the add-on is gone (updated under the page)", async () => {
        const w = world(() => undefined, { runtimeThrows: true });
        expect(await callThrough(w, "relayLink", "c", "i", "code")).toEqual({ ok: false, error: "unavailable" });
    });

    // These two step a fake clock through minutes, one second at a time. Alone
    // they take about a second; under the release run's full parallel load they
    // went past vitest's 5 s default (2026-10-13). The logic is not slow.
    const LONG_CLOCK_MS = 30_000;

    it("waits as long as the add-on is still working on a call (a slow catch-up), as the desktop does", async () => {
        let finish: (r: unknown) => void = () => { };
        const w = world(() => new Promise(r => { finish = r; }));
        let result: unknown = "pending";
        w.window.__sublineWebTransport.translateBatch("relay", "", "{}").then((r: unknown) => { result = r; });
        await w.flush();
        // Ten minutes: far past any fixed limit; the content script says it is still at it.
        await w.advance(10 * 60_000);
        expect(result).toBe("pending");
        finish({ ok: true, value: { ok: true, results: [{ id: "1", text: "hi" }] } });
        await w.flush();
        expect(result).toEqual({ ok: true, results: [{ id: "1", text: "hi" }] });
    }, LONG_CLOCK_MS);

    it("gives up only when nobody is working on the call any more (the content script is gone)", async () => {
        const w = world(() => new Promise(() => { }));
        let result: unknown = "pending";
        w.window.__sublineWebTransport.relayStatus("c").then((r: unknown) => { result = r; });
        await w.flush();
        // The content script disappears (Firefox unloads it on an update): no more word from it.
        w.window.postMessage = () => { };
        await w.advance(5 * 60_000);
        expect(result).toEqual({ ok: false, error: "unavailable" });
    }, LONG_CLOCK_MS);

    it("tells the page once when the add-on was updated under it, so the plugin can ask for a reload", async () => {
        const { native } = fakeNative();
        const w = world(message => route(native, message, DISCORD, OWN_ID));
        const t = w.window.__sublineWebTransport;
        const gone = vi.fn();
        t.onAddonGone(gone);
        expect(await callThrough(w, "relayStatus", "c")).toMatchObject({ ok: true });
        expect(gone).not.toHaveBeenCalled();
        w.orphan();
        expect(await callThrough(w, "translateBatch", "relay", "", "{}")).toEqual({ ok: false, error: "unavailable" });
        expect(await callThrough(w, "relayStatus", "c")).toEqual({ ok: false, error: "unavailable" });
        expect(gone).toHaveBeenCalledTimes(1);
        // A listener added afterwards hears it at once.
        const late = vi.fn();
        t.onAddonGone(late);
        expect(late).toHaveBeenCalledTimes(1);
    });

    it("a background refusal is not an update: nobody is told to reload", async () => {
        const w = world(() => ({ ok: false, refused: "sender" }));
        const gone = vi.fn();
        w.window.__sublineWebTransport.onAddonGone(gone);
        await callThrough(w, "relayStatus", "c");
        expect(gone).not.toHaveBeenCalled();
    });

    it("resolves the failure when the background never answers", async () => {
        const w = world(() => new Promise(() => { }));
        let result: unknown = "pending";
        w.window.__sublineWebTransport.relayCheckout("c", "automatic").then((r: unknown) => { result = r; });
        await w.flush();
        expect(result).toBe("pending");
        for (const t of w.timers) t();
        await w.flush();
        expect(result).toEqual({ ok: false, error: "unavailable" });
    });

    it("the content script refuses an unknown method itself, without the background", async () => {
        const w = world(() => { throw new Error("must not be reached"); });
        const replies: unknown[] = [];
        w.window.addEventListener("message", (e: { data: any }) => { if (e.data?.type === "subline:page-reply") replies.push(e.data); });
        w.window.postMessage({ type: "subline:page-call", id: "x1", method: "readAppSignals", args: [] }, "https://discord.com");
        await w.flush();
        expect(w.sent).toEqual([]);
        expect(replies).toEqual([{ type: "subline:page-reply", id: "x1", reply: { ok: false, refused: "unknown method" } }]);
    });

    it("both scripts name the same methods as the router", () => {
        for (const source of [PAGE_BRIDGE, CONTENT]) {
            const list = /const METHODS = \[([^\]]*)\]/.exec(source)![1]!.match(/"([a-zA-Z]+)"/g)!.map(s => s.slice(1, -1));
            expect(list).toEqual([...BRIDGE_METHODS]);
        }
        expect(CONTENT).toContain(`const BACKGROUND_TAG = "${CALL_TAG}";`);
    });
});

/* ------------------------------------------------------------------------- */
/* The add-on names itself on relay requests (x-subline-app, 0.2.8)          */
/* ------------------------------------------------------------------------- */

describe("the add-on's x-subline-app", () => {
    const BACKGROUND_TS = readFileSync(join(BROWSER_DIR, "background.ts"), "utf8");

    it("is addon/<the manifest's version>", () => {
        expect(addonAppHeader("0.2.8")).toBe("addon/0.2.8");
        expect(addonAppHeader(ADDON_VERSION)).toBe(`addon/${ADDON_VERSION}`);
        expect(addonAppHeader("1.2.3.4")).toBe("addon/1.2.3.4");
    });

    it("is null for a version the relay would not accept, so nothing odd is sent", () => {
        for (const bad of [undefined, null, 3, "", "1", "0.2.8-beta", "v0.2.8", "0.2.8 ", "addon/0.2.8", "12345.0", "1.2.3.4.5", {}]) {
            expect(addonAppHeader(bad), JSON.stringify(bad)).toBeNull();
        }
    });

    it("the OS (0.2.15): one of four words from runtime.getPlatformInfo, as the desktop sends", () => {
        expect(addonOsLabel("mac")).toBe("mac");
        expect(addonOsLabel("win")).toBe("win");
        expect(addonOsLabel("linux")).toBe("linux");
        for (const other of ["cros", "android", "openbsd", "fuchsia", "", undefined, null, 3, {}, "Mac"]) expect(addonOsLabel(other), JSON.stringify(other)).toBe("other");
        expect(BACKGROUND_TS).toMatch(/setRelayOsSource\(\(\) => os\)/);
        expect(BACKGROUND_TS).toMatch(/api\.runtime\.getPlatformInfo/);
    });

    it("is set once by the background, from its own manifest, through the plugin's setRelayAppSource", () => {
        expect(BACKGROUND_TS).toContain('import { setRelayAppSource } from "../../../src/userplugins/vcTranslate/engines/relay";');
        expect(BACKGROUND_TS).toMatch(/addonAppHeader\(api\.runtime\.getManifest\(\)\??\.version\)/);
        expect(BACKGROUND_TS).toMatch(/setRelayAppSource\(\(\) => appHeader\)/);
    });
});

/* ------------------------------------------------------------------------- */
/* The built background, when there is one                                   */
/* ------------------------------------------------------------------------- */

const BUILT_BACKGROUND = join(INSTALLER_DIR, "build", "web", "chromium", "background.js");

describe.skipIf(!existsSync(BUILT_BACKGROUND))("the built background", () => {
    function boot(manifest: Record<string, unknown> = { manifest_version: 3 }) {
        const requests: { url: string; init: any }[] = [];
        let listener: ((message: unknown, sender: unknown, send: (r: unknown) => void) => boolean) | null = null;
        const realFetch = vi.fn(async (url: string, init: any) => {
            requests.push({ url, init });
            return new Response(JSON.stringify({ ok: true, plan: "automatic", used: 0, cap: 0, automatic: true, ai: false, linked: true }), {
                status: 200, headers: { "content-type": "application/json" }
            });
        });
        const chrome = {
            runtime: {
                id: OWN_ID,
                getManifest: () => manifest,
                onMessage: { addListener: (fn: typeof listener) => { listener = fn; } }
            }
        };
        const context: any = vm.createContext({
            chrome, console: { warn: () => { }, error: () => { }, log: () => { }, info: () => { }, debug: () => { } },
            fetch: realFetch, Response, Headers, URL, URLSearchParams, AbortSignal, TextEncoder, TextDecoder,
            setTimeout, clearTimeout, crypto: globalThis.crypto
        });
        context.globalThis = context;
        vm.runInContext(readFileSync(BUILT_BACKGROUND, "utf8"), context);
        const send = (message: unknown, sender: unknown = DISCORD) => new Promise(resolve => {
            const kept = listener!(message, sender, resolve);
            if (!kept) resolve("not handled");
        });
        return { requests, send, context };
    }

    it("runs the plugin's own relayStatus: the relay URL, API 3 headers, the native shape", async () => {
        const { requests, send } = boot();
        const install = "free_" + "c".repeat(32);
        const reply: any = await send({ tag: CALL_TAG, method: "relayStatus", args: ["", install, null] });
        expect(reply.ok).toBe(true);
        expect(reply.value).toMatchObject({ ok: true, plan: "automatic", linked: true });
        expect(requests).toHaveLength(1);
        expect(requests[0]!.url.startsWith("https://relay.subline.page/v1/status")).toBe(true);
        const headers = new Headers(requests[0]!.init.headers);
        expect(headers.get("x-subline-api")).toBe("3");
        expect(headers.get("x-subline-install")).toBe(install);
        expect(requests[0]!.init.redirect).toBe("error");
    });

    it("names the add-on on relay requests (x-subline-app: addon/<version>), and nothing when its manifest has no usable version", async () => {
        const install = "free_" + "c".repeat(32);
        const named = boot({ manifest_version: 3, version: ADDON_VERSION });
        await named.send({ tag: CALL_TAG, method: "relayStatus", args: ["", install, null] });
        expect(new Headers(named.requests[0]!.init.headers).get("x-subline-app")).toBe(`addon/${ADDON_VERSION}`);
        const bare = boot();
        await bare.send({ tag: CALL_TAG, method: "relayStatus", args: ["", install, null] });
        expect(new Headers(bare.requests[0]!.init.headers).get("x-subline-app")).toBeNull();
    });

    it("refuses an unknown method and a stranger, and ignores other messages", async () => {
        const { requests, send } = boot();
        expect(await send({ tag: CALL_TAG, method: "readAppSignals", args: [] })).toEqual({ ok: false, refused: "unknown method" });
        expect(await send({ tag: CALL_TAG, method: "relayStatus", args: ["c"] }, { id: "other", url: DISCORD.url })).toEqual({ ok: false, refused: "sender" });
        expect(await send({ type: "something else" })).toBe("not handled");
        expect(requests).toEqual([]);
    });

    it("can fetch no host but the two", async () => {
        const { context } = boot();
        await expect(context.fetch("https://api.anthropic.com/v1/messages")).rejects.toThrow(/not allowed/);
        await expect(context.fetch("https://example.com/")).rejects.toThrow(/not allowed/);
    });

    it("ships none of the key engines' hosts", () => {
        const source = readFileSync(BUILT_BACKGROUND, "utf8");
        for (const host of ["api.anthropic.com", "generativelanguage.googleapis.com", "api.groq.com"]) expect(source).not.toContain(host);
    });

    it("ships none of the desktop helper ask (helperKick.ts): no child_process, no release feed", () => {
        const source = readFileSync(BUILT_BACKGROUND, "utf8");
        expect(source).not.toContain("child_process");
        expect(source).not.toContain("execFile");
        expect(source).not.toContain("subline-release.json");
        expect(source).toContain('askHelperForUpdate = async () => "no-helper"');
    });
});
