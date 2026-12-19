import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChannelSyncEntry, RelayChannelsResult } from "../engines/relay";

// ===========================================================================
//  The 🌐 choices follow the Discord account (2026-10-16): channels.ts (the
//  lists, per account, with times) and channelSync.ts (keeping a linked
//  account's lists in step with the relay). Each "device" below is its own
//  copy of the plugin's modules and its own DataStore, as the desktop app and
//  the browser add-on are; the relay stand-in keeps the relay's rules
//  (relay/src/channels.ts): last write wins, off > on > default at the same
//  time, 10 minutes of future at most, the salt checked.
// ===========================================================================

const A = "a0000000000000001";
const B = "a0000000000000002";
const T0 = Date.parse("2026-10-20T10:00:00Z");

type Device = Awaited<ReturnType<typeof device>>;
async function device() {
    vi.resetModules();
    const ch = await import("../channels");
    const sync = await import("../channelSync");
    const ds = await import("./stubs/api-datastore");
    ds.__reset();
    return { ch, sync, ds };
}

const RANK = { default: 0, on: 1, off: 2 } as const;
const wins = (a: ChannelSyncEntry, b: ChannelSyncEntry) => a.at > b.at || (a.at === b.at && RANK[a.s] > RANK[b.s]);

/** The relay, for one or more Discord accounts. */
function fakeRelay() {
    const lists = new Map<string, { salt: string; ch: Record<string, ChannelSyncEntry>; }>();
    const state = { linked: new Set<string>([A, B]), mode: "up" as "up" | "down" | "timeout" | "500", clockAhead: 0, gets: 0, posts: 0, writes: 0 };
    let saltN = 0;
    const relayNow = () => Date.now() + state.clockAhead;
    const call = (acct: string) => async (json?: string): Promise<RelayChannelsResult> => {
        if (state.mode === "down" || state.mode === "timeout") return { ok: false, error: "network" };
        if (state.mode === "500") return { ok: false, error: "unavailable", status: 503 };
        if (!state.linked.has(acct)) return { ok: false, error: "not_linked", status: 409 };
        const now = relayNow();
        let rec = lists.get(acct);
        if (json === undefined) {
            state.gets++;
            if (!rec) { rec = { salt: (++saltN).toString(16).padStart(16, "0"), ch: {} }; lists.set(acct, rec); state.writes++; }
            return { ok: true, salt: rec.salt, ch: structuredClone(rec.ch), now };
        }
        state.posts++;
        const body = JSON.parse(json);
        if (!Array.isArray(body.changes) || body.changes.length > 50) return { ok: false, error: "rejected", status: 400 };
        for (const c of body.changes) {
            if (!/^[0-9a-f]{16}$/.test(c.h) || !["on", "off", "default"].includes(c.s) || !Number.isFinite(c.at) || c.at < 0 || c.at > now + 600_000) {
                return { ok: false, error: "rejected", status: 400 };
            }
        }
        if (!rec || body.salt !== rec.salt) return { ok: false, error: "salt_changed", status: 409 };
        let changed = false;
        for (const c of body.changes) {
            const e = { s: c.s, at: c.at };
            if (!rec.ch[c.h] || wins(e, rec.ch[c.h]!)) { rec.ch[c.h] = e; changed = true; }
        }
        if (changed) state.writes++;
        return { ok: true, salt: rec.salt, now };
    };
    return { lists, state, call };
}

function deps(relay: ReturnType<typeof fakeRelay>, acct: string, extra: { candidates?: string[]; applied?: string[][]; } = {}) {
    return {
        call: relay.call(acct),
        candidates: () => extra.candidates ?? [],
        applied: (ids: string[]) => { extra.applied?.push(ids); },
        log: () => { }
    };
}

/**
 * Hashes in flight. crypto.subtle.digest is the one piece of real asynchronous
 * work here (Node's thread pool); everything else is promises. A fixed number
 * of turns was not enough on a loaded machine: the hash had not come back,
 * the push had not happened, and a correct test failed (the full parallel run
 * on Linux, 2026-12-19). settle() now also waits until no hash is in flight.
 */
let digests = 0;
const realDigest = crypto.subtle.digest.bind(crypto.subtle);

/** Let the queued DataStore work, the hashes and the fake relay settle. */
async function settle(ms = 0) {
    for (let i = 0; i < 30; i++) await Promise.resolve();
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    // Each turn drains every microtask, so a hash started by finished work is counted before the next look.
    for (let i = 0; (i < 200 || digests > 0) && i < 200_000; i++) await new Promise(r => setImmediate(r));
}

/**
 * settle(), then keep letting the work run until `done()` holds (at most
 * ~20 000 turns). A fixed number of turns was too few on a slow CI runner:
 * the hashing and the DataStore writes took longer there, and a good fix was
 * refused (drill 2026-12-11, run 48811790497).
 */
async function settleUntil(done: () => boolean, ms = 0) {
    await settle(ms);
    for (let i = 0; i < 20_000 && !done(); i++) await new Promise(r => setImmediate(r));
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0);
    digests = 0;
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...a: Parameters<SubtleCrypto["digest"]>) => {
        digests++;
        try { return await realDigest(...a); } finally { digests--; }
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("channels.ts: per account, with times", () => {
    it("two Discord accounts on one computer never share choices", async () => {
        const d = await device();
        await d.ch.useChannelAccount(A);
        await d.ch.toggleChannel("dm1");
        expect(d.ch.isChannelEnabled("dm1")).toBe(true);
        await d.ch.useChannelAccount(B);
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
        await d.ch.toggleChannelOptOut("g1");
        await d.ch.useChannelAccount(A);
        expect(d.ch.isChannelEnabled("dm1")).toBe(true);
        expect(d.ch.isChannelDisabled("g1")).toBe(false);
    });

    it("the lists from before go to the account signed in first, and only to it", async () => {
        const d = await device();
        await d.ds.set(d.ch.LEGACY_ENABLED_KEY, ["dm1", 7, ""]);
        await d.ds.set(d.ch.LEGACY_DISABLED_KEY, ["g1", "dm1"]);
        await d.ch.useChannelAccount(A);
        expect(d.ch.isChannelEnabled("dm1")).toBe(true);
        // A channel in both old lists is on (the opt-in wins, as a click would leave it).
        expect(d.ch.isChannelDisabled("dm1")).toBe(false);
        expect(d.ch.isChannelDisabled("g1")).toBe(true);
        expect(await d.ds.get(d.ch.LEGACY_ENABLED_KEY)).toBeUndefined();
        expect(await d.ds.get(d.ch.LEGACY_DISABLED_KEY)).toBeUndefined();
        // Moved, stamped and waiting to be shared.
        expect(d.ch.channelSnapshot(A)!.dirty.sort()).toEqual(["dm1", "g1"]);
        await d.ch.useChannelAccount(B);
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
        expect(d.ch.isChannelDisabled("g1")).toBe(false);
    });

    it("a failed write keeps the lists from before for the next start", async () => {
        const d = await device();
        await d.ds.set(d.ch.LEGACY_ENABLED_KEY, ["dm1"]);
        d.ds.__failSet(k => k.startsWith("VcTranslate_channels:"));
        await d.ch.useChannelAccount(A);
        expect(d.ch.isChannelEnabled("dm1")).toBe(true);
        expect(await d.ds.get(d.ch.LEGACY_ENABLED_KEY)).toEqual(["dm1"]);
    });

    it("before an account is loaded nothing is on, and a click is an error (never a silent change)", async () => {
        const d = await device();
        expect(d.ch.isChannelDisabled("g1")).toBe(true);
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
        await expect(d.ch.toggleChannel("dm1")).rejects.toThrow();
    });

    it("a click stamps the relay's time as best known and waits to be shared", async () => {
        const d = await device();
        await d.ch.useChannelAccount(A);
        await d.ch.toggleChannel("dm1");
        expect(d.ch.channelSnapshot(A)!.entries.get("dm1")).toEqual({ s: "on", at: T0 });
        expect(d.ch.channelSnapshot(A)!.dirty).toEqual(["dm1"]);
        await d.ch.toggleChannel("dm1");
        expect(d.ch.channelSnapshot(A)!.entries.get("dm1")!.s).toBe("default");
    });

    it("an account switch in the middle of a click changes the new account's lists in nothing", async () => {
        const d = await device();
        await d.ch.useChannelAccount(A);
        const click = d.ch.toggleChannel("dm1");
        const switched = d.ch.useChannelAccount(B);
        await expect(click).rejects.toThrow();
        await switched;
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
        await d.ch.useChannelAccount(A);
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
    });

    it("a relay answer for the account before never lands in the account signed in now", async () => {
        const d = await device();
        await d.ch.useChannelAccount(B);
        const changed = await d.ch.applyRemoteChannels(A, "0".repeat(16), 0, [{ id: "dm1", h: "1".repeat(16), e: { s: "on", at: T0 } }], new Map());
        await d.ch.settleDirty(A, [{ id: "dm1", at: T0 }]);
        expect(changed).toEqual([]);
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
        expect(d.ch.channelSnapshot(B)!.salt).toBe("");
    });

    it("a write that fails restores the lists and says so", async () => {
        const d = await device();
        await d.ch.useChannelAccount(A);
        d.ds.__failSet(() => true);
        await expect(d.ch.toggleChannel("dm1")).rejects.toThrow();
        expect(d.ch.isChannelEnabled("dm1")).toBe(false);
        expect(d.ch.channelSnapshot(A)!.dirty).toEqual([]);
    });
});

describe("channelSync.ts", () => {
    it("the same choice reaches the other app: on in the app is on in the browser", async () => {
        const relay = fakeRelay();
        const app = await device();
        const web = await device();
        await app.ch.useChannelAccount(A);
        await web.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        await app.ch.toggleChannel("dm1");
        app.sync.channelChangedHere();
        await settle(app.sync.PUSH_DEBOUNCE_MS);
        expect(app.ch.channelSnapshot(A)!.dirty).toEqual([]);
        // The browser knows the DM (it is in its DM list).
        const applied: string[][] = [];
        web.sync.beginChannelSync(A, deps(relay, A, { candidates: ["dm1"], applied }));
        await settle();
        expect(web.ch.isChannelEnabled("dm1")).toBe(true);
        expect(applied).toEqual([["dm1"]]);
    });

    it("a remote change redraws what shows a channel's state (the 🌐, the translations)", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        const h = await app.sync.channelHash(relay.lists.get(A)!.salt, "dm1");
        relay.lists.get(A)!.ch[h] = { s: "on", at: T0 + 1 };
        let redraws = 0;
        app.ch.subscribeChannels(() => { redraws++; });
        app.sync.endChannelSync();
        app.sync.beginChannelSync(A, deps(relay, A, { candidates: ["dm1"] }));
        await settle();
        expect(app.ch.isChannelEnabled("dm1")).toBe(true);
        expect(redraws).toBeGreaterThan(0);
    });

    it("the relay never sees a channel id", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        await app.ch.toggleChannel("123456789012345678");
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        const text = JSON.stringify([...relay.lists]);
        expect(text).not.toContain("123456789012345678");
        const h = await app.sync.channelHash(relay.lists.get(A)!.salt, "123456789012345678");
        expect(relay.lists.get(A)!.ch[h]).toEqual({ s: "on", at: T0 });
    });

    it("conflicting edits, app vs browser: the later one wins on both, whatever order they reach the relay", async () => {
        const relay = fakeRelay();
        const app = await device();
        const web = await device();
        await app.ch.useChannelAccount(A);
        await web.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A, { candidates: ["g1"] }));
        web.sync.beginChannelSync(A, deps(relay, A, { candidates: ["g1"] }));
        await settle();
        // Both offline; the browser switches g1 off at T0+1s, the app at T0+5s switches it off and on again...
        relay.state.mode = "down";
        vi.setSystemTime(T0 + 1_000);
        await web.ch.toggleChannelOptOut("g1");           // off @ +1s
        vi.setSystemTime(T0 + 5_000);
        await app.ch.toggleChannel("g1");                 // on  @ +5s (opt-in)
        relay.state.mode = "up";
        // The newer (app) reaches the relay first, then the older (browser).
        app.sync.channelChangedHere();
        await settle(app.sync.PUSH_DEBOUNCE_MS);
        web.sync.channelChangedHere();
        await settle(web.sync.PUSH_DEBOUNCE_MS);
        // The browser's push read the relay first and took the newer "on".
        expect(web.ch.isChannelEnabled("g1")).toBe(true);
        expect(web.ch.isChannelDisabled("g1")).toBe(false);
        expect(web.ch.channelSnapshot(A)!.dirty).toEqual([]);
        expect(Object.values(relay.lists.get(A)!.ch)).toEqual([{ s: "on", at: T0 + 5_000 }]);
    });

    it("the same time on both: off wins everywhere (never two different answers)", async () => {
        const relay = fakeRelay();
        const app = await device();
        const web = await device();
        await app.ch.useChannelAccount(A);
        await web.ch.useChannelAccount(A);
        await app.ch.toggleChannel("c1");          // on  @ T0
        await web.ch.toggleChannelOptOut("c1");    // off @ T0
        app.sync.beginChannelSync(A, deps(relay, A, { candidates: ["c1"] }));
        await settle();
        web.sync.beginChannelSync(A, deps(relay, A, { candidates: ["c1"] }));
        await settle();
        vi.setSystemTime(T0 + app.sync.FOCUS_EVERY_MS);
        app.sync.channelSyncFocus();
        await settle();
        expect(app.ch.isChannelDisabled("c1")).toBe(true);
        expect(web.ch.isChannelDisabled("c1")).toBe(true);
    });

    it("clock skew: a computer an hour ahead is corrected by the relay's clock, and its click is still taken", async () => {
        const relay = fakeRelay();
        relay.state.clockAhead = -60 * 60_000;   // this computer's clock is an hour ahead of the relay's
        const app = await device();
        await app.ch.useChannelAccount(A);
        // Clicked before any answer: stamped on this computer's own (wrong) clock.
        await app.ch.toggleChannel("dm1");
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        // Sent no later than the relay's now, so the relay took it.
        const rec = relay.lists.get(A)!;
        expect(Object.values(rec.ch)).toEqual([{ s: "on", at: T0 - 60 * 60_000 }]);
        expect(app.ch.channelSnapshot(A)!.dirty).toEqual([]);
        // The next click is stamped on the relay's clock.
        await app.ch.toggleChannel("dm2");
        expect(app.ch.channelSnapshot(A)!.entries.get("dm2")!.at).toBe(T0 - 60 * 60_000);
    });

    it("relay 5xx or a timeout: the change stays queued on disk and goes out on the retry", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        for (const mode of ["500", "timeout"] as const) {
            relay.state.mode = mode;
            await app.ch.toggleChannel(`dm-${mode}`);
            app.sync.channelChangedHere();
            await settle(app.sync.PUSH_DEBOUNCE_MS);
            expect(app.ch.channelSnapshot(A)!.dirty).toEqual([`dm-${mode}`]);
            // Persisted: a restart still has it to send.
            expect((await app.ds.get<any>(app.ch.channelsKeyFor(A))).dirty).toEqual([`dm-${mode}`]);
            relay.state.mode = "up";
            await settleUntil(() => app.ch.channelSnapshot(A)!.dirty.length === 0, app.sync.RETRY_LADDER_MS[0]);
            expect(app.ch.channelSnapshot(A)!.dirty).toEqual([]);
            expect(app.ch.isChannelEnabled(`dm-${mode}`)).toBe(true);
        }
    });

    it("not linked: nothing is sent again, and the lists work exactly as before", async () => {
        const relay = fakeRelay();
        relay.state.linked.clear();
        const app = await device();
        await app.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        expect(app.sync.channelSyncActive(A)).toBe(false);
        await app.ch.toggleChannel("dm1");
        app.sync.channelChangedHere();
        await settle(60 * 60_000);
        expect(relay.state.gets + relay.state.posts).toBe(0);
        expect(app.ch.isChannelEnabled("dm1")).toBe(true);
        // Linked later: the change made meanwhile is shared then.
        relay.state.linked.add(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        expect(Object.values(relay.lists.get(A)!.ch)).toEqual([{ s: "on", at: T0 }]);
    });

    it("an account switch in the middle of a sync: the answer changes neither account", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        await app.ch.toggleChannel("dm1");
        // Seed the relay with a newer "default" for dm1 on A.
        const seed = await device();
        await seed.ch.useChannelAccount(A);
        seed.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        const h = await app.sync.channelHash(relay.lists.get(A)!.salt, "dm1");
        relay.lists.get(A)!.ch[h] = { s: "default", at: T0 + 1 };
        // The GET is held until after the switch.
        let release!: () => void;
        const held = new Promise<void>(r => { release = r; });
        const call = relay.call(A);
        app.sync.beginChannelSync(A, { ...deps(relay, A, { candidates: ["dm1"] }), call: async (json?: string) => { await held; return call(json); } });
        app.sync.endChannelSync();
        await app.ch.useChannelAccount(B);
        release();
        await settle();
        expect(app.ch.isChannelEnabled("dm1")).toBe(false);   // B never had it
        await app.ch.useChannelAccount(A);
        expect(app.ch.isChannelEnabled("dm1")).toBe(true);    // A's own choice, untouched
        expect(app.ch.channelSnapshot(A)!.dirty).toEqual(["dm1"]);
    });

    it("a remote entry for a channel not known here waits, and is taken when that channel opens", async () => {
        const relay = fakeRelay();
        const app = await device();
        const web = await device();
        await app.ch.useChannelAccount(A);
        await web.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        await app.ch.toggleChannel("dm9");
        app.sync.channelChangedHere();
        await settle(app.sync.PUSH_DEBOUNCE_MS);
        const applied: string[][] = [];
        web.sync.beginChannelSync(A, deps(relay, A, { applied }));
        await settle();
        expect(web.ch.isChannelEnabled("dm9")).toBe(false);
        expect(web.ch.channelSnapshot(A)!.remote.size).toBe(1);
        await web.sync.channelOpened("dm9");
        expect(web.ch.isChannelEnabled("dm9")).toBe(true);
        expect(applied).toEqual([["dm9"]]);
        expect(web.ch.channelSnapshot(A)!.remote.size).toBe(0);
    });

    it("many clicks in a row are one push (debounced)", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        relay.state.posts = 0;
        for (let i = 0; i < 5; i++) {
            await app.ch.toggleChannel(`c${i}`);
            app.sync.channelChangedHere();
            await vi.advanceTimersByTimeAsync(500);
        }
        await settle(app.sync.PUSH_DEBOUNCE_MS);
        expect(relay.state.posts).toBe(1);
        expect(Object.keys(relay.lists.get(A)!.ch)).toHaveLength(5);
    });

    it("more than 50 changes go out in calls of at most 50", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        for (let i = 0; i < 120; i++) await app.ch.toggleChannel(`c${i}`);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settleUntil(() => relay.state.posts >= 3 && app.ch.channelSnapshot(A)!.dirty.length === 0);
        expect(relay.state.posts).toBe(3);
        expect(Object.keys(relay.lists.get(A)!.ch)).toHaveLength(120);
        expect(app.ch.channelSnapshot(A)!.dirty).toEqual([]);
    });

    it("focus syncs at most every 10 minutes", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        expect(relay.state.gets).toBe(1);
        app.sync.channelSyncFocus();
        await settle();
        expect(relay.state.gets).toBe(1);
        vi.setSystemTime(T0 + app.sync.FOCUS_EVERY_MS);
        app.sync.channelSyncFocus();
        await settle();
        expect(relay.state.gets).toBe(2);
    });

    it("the relay's list was reset (a new salt): everything here is sent again", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        await app.ch.toggleChannel("dm1");
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        relay.lists.delete(A);
        vi.setSystemTime(T0 + app.sync.FOCUS_EVERY_MS);
        app.sync.channelSyncFocus();
        await settle();
        const rec = relay.lists.get(A)!;
        expect(Object.values(rec.ch)).toEqual([{ s: "on", at: T0 }]);
    });

    it("a change the relay refuses as malformed is not sent again and again", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        await app.ch.toggleChannel("dm1");
        const call = relay.call(A);
        let posts = 0;
        app.sync.beginChannelSync(A, { ...deps(relay, A), call: async (json?: string) => json === undefined ? call() : (posts++, { ok: false, error: "rejected", status: 400 }) });
        await settle();
        expect(posts).toBe(1);
        expect(app.ch.channelSnapshot(A)!.dirty).toEqual([]);
        expect(app.ch.isChannelEnabled("dm1")).toBe(true);
        await settle(60 * 60_000);
        expect(posts).toBe(1);
    });

    it("waiting remote entries are capped at 1000, the oldest dropped", async () => {
        const relay = fakeRelay();
        const app = await device();
        await app.ch.useChannelAccount(A);
        app.sync.beginChannelSync(A, deps(relay, A));
        await settle();
        const rec = relay.lists.get(A)!;
        for (let i = 0; i < 1005; i++) rec.ch[i.toString(16).padStart(16, "0")] = { s: "on", at: T0 - 10_000 + i };
        vi.setSystemTime(T0 + app.sync.FOCUS_EVERY_MS);
        app.sync.channelSyncFocus();
        await settle();
        const remote = app.ch.channelSnapshot(A)!.remote;
        expect(remote.size).toBe(app.ch.REMOTE_MAX);
        expect(remote.has("0".repeat(16))).toBe(false);
        expect(remote.has((1004).toString(16).padStart(16, "0"))).toBe(true);
    });
});
