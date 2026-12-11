import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchRelayPrefs, type RelayPrefsResult } from "../engines/relay";
import { cleanPrefEntries, type PrefEntry, type PrefKey, type PrefValue, prefWins } from "../prefShape";
import {
    __resetPrefs, bindPrefStore, notePrefChanged, onPrefChangedHere, PREFS_ADOPTED_KEY, prefsKeyFor, prefSnapshot, usePrefAccount, withoutPrefStamp
} from "../prefs";
import { beginPrefSync, endPrefSync, FOCUS_EVERY_MS, prefChangedHere, prefSyncFocus, PUSH_DEBOUNCE_MS, RETRY_LADDER_MS } from "../prefSync";
import * as DataStore from "./stubs/api-datastore";

/**
 * Subline's settings follow the Discord account (prefs.ts, prefSync.ts).
 *
 * A "computer" here is the plugin's settings (a fake Vencord store whose
 * writes fire the change hook, as Vencord's do) plus its DataStore. The
 * relay is a fake with the relay's own rules: per setting, last write wins,
 * a time ahead of its clock is taken as its now.
 */

const ANA = "acct-ana";
const BEA = "acct-bea";
const DEFAULTS: Record<PrefKey, PrefValue> = { targetLang: "en", catchUpCount: 20, globalAuto: true, translateSurfaces: true, translateNames: true };

let values: Record<string, unknown>;
let writes: string[];

/** The settings of this computer. A write fires the change hook, like Vencord's onChange. */
function bindComputer(start: Partial<Record<PrefKey, PrefValue>> = {}) {
    values = { ...DEFAULTS, ...start };
    writes = [];
    bindPrefStore({
        read: key => values[key],
        write: (key, value) => {
            values[key] = value;
            writes.push(key);
            notePrefChanged(key);
        },
        defaultOf: key => DEFAULTS[key]
    });
    onPrefChangedHere(prefChangedHere);
}

/** The reader changes a setting in Subline → Settings. */
function userSets(key: PrefKey, value: PrefValue) {
    values[key] = value;
    notePrefChanged(key);
}

/** The relay, with its rules, and every call it got. */
let relay: Record<string, PrefEntry>;
let calls: { json?: string; }[];
let answer: ((json?: string) => RelayPrefsResult | Promise<RelayPrefsResult>) | null;

function relayCall(json?: string): Promise<RelayPrefsResult> {
    calls.push({ json });
    if (answer !== null) return Promise.resolve(answer(json));
    return relayRules(json);
}

/** What the relay does with a call (relay/src/prefs.ts). */
function relayRules(json?: string): Promise<RelayPrefsResult> {
    const now = Date.now();
    if (json !== undefined) {
        const incoming = cleanPrefEntries(JSON.parse(json).prefs);
        for (const [k, e] of Object.entries(incoming)) {
            const clamped = { value: e!.value, at: Math.min(e!.at, now) };
            if (relay[k] === undefined || prefWins(clamped, relay[k]!)) relay[k] = clamped;
        }
    }
    return Promise.resolve({ ok: true, prefs: structuredClone(relay) as any, now });
}

const logs: string[] = [];
const applied: PrefKey[][] = [];
const deps = () => ({ call: relayCall, applied: (k: PrefKey[]) => { applied.push(k); }, log: (l: string) => { logs.push(l); } });

async function flush() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
}

/** A computer signed in as `account`, linked: its copy loaded and the first sync done. */
async function signIn(account: string, linked = true) {
    await usePrefAccount(account);
    if (linked) beginPrefSync(account, deps());
    await flush();
}

/** Another computer: nothing of this one is kept. */
function newComputer(start: Partial<Record<PrefKey, PrefValue>> = {}) {
    endPrefSync();
    __resetPrefs();
    DataStore.__reset();
    bindComputer(start);
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 16, 12, 0, 0)));
    relay = {};
    calls = [];
    answer = null;
    logs.length = 0;
    applied.length = 0;
    newComputer();
});

afterEach(() => {
    endPrefSync();
    __resetPrefs();
    vi.useRealTimers();
});

describe("two computers of one account", () => {
    it("the reading language changed on Windows shows on the Mac (the owner's test)", async () => {
        // Windows.
        await signIn(ANA);
        userSets("targetLang", "es");
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(relay.targetLang?.value).toBe("es");
        // The Mac: same Discord account, English, never changed.
        newComputer({ targetLang: "en" });
        vi.setSystemTime(Date.now() + 60_000);
        await signIn(ANA);
        expect(values.targetLang).toBe("es");
        expect(applied).toEqual([["targetLang"]]);
        // And it is kept for that account on the Mac, offline next time.
        const stored = await DataStore.get<any>(prefsKeyFor(ANA));
        expect(stored.vals.targetLang.value).toBe("es");
    });

    it("merges per setting: a language changed on one and a switch on the other both stay everywhere", async () => {
        await signIn(ANA);
        userSets("targetLang", "es");
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        newComputer();
        await signIn(ANA);
        vi.setSystemTime(Date.now() + 5_000);
        userSets("globalAuto", false);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(values).toMatchObject({ targetLang: "es", globalAuto: false });
        expect(relay).toMatchObject({ targetLang: { value: "es" }, globalAuto: { value: false } });
        // The first computer, back: it gets the switch and keeps the language.
        newComputer();
        await signIn(ANA);
        expect(values).toMatchObject({ targetLang: "es", globalAuto: false });
    });

    it("the later change wins: an older change made offline does not undo a newer one", async () => {
        relay.targetLang = { value: "ja", at: Date.now() - 1_000 };
        // This computer changed it earlier, offline.
        answer = () => ({ ok: false, error: "network" });
        await signIn(ANA);
        vi.setSystemTime(Date.now() - 10_000);
        userSets("targetLang", "de");
        vi.setSystemTime(Date.now() + 10_000);
        await flush();
        answer = null;
        prefChangedHere();
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(relay.targetLang!.value).toBe("ja");
        expect(values.targetLang).toBe("ja");
    });
});

describe("Discord accounts on one computer", () => {
    it("signing in as another account applies its settings at once, offline too", async () => {
        answer = () => ({ ok: false, error: "network" });
        await signIn(ANA);
        userSets("targetLang", "es");
        userSets("catchUpCount", 50);
        await flush();
        await signIn(BEA);
        // Bea is new here: she starts from the settings as they are.
        expect(values.targetLang).toBe("es");
        userSets("targetLang", "fr");
        userSets("catchUpCount", 0);
        await flush();
        await signIn(ANA);
        expect(values).toMatchObject({ targetLang: "es", catchUpCount: 50 });
        await signIn(BEA);
        expect(values).toMatchObject({ targetLang: "fr", catchUpCount: 0 });
    });

    it("an answer for the account before changes nothing for the next one", async () => {
        let release!: (r: RelayPrefsResult) => void;
        answer = () => new Promise(r => { release = r; });
        await signIn(ANA);
        endPrefSync();
        await signIn(BEA, false);
        release({ ok: true, prefs: { targetLang: { value: "ko", at: Date.now() } } });
        await flush();
        expect(values.targetLang).toBe("en");
        expect(prefSnapshot(BEA)!.vals.get("targetLang")!.value).toBe("en");
    });
});

describe("settings from before this update", () => {
    it("the first account takes them; one changed from its default counts as changed now and is shared", async () => {
        newComputer({ targetLang: "es", catchUpCount: 20 });
        await signIn(ANA);
        expect(relay.targetLang?.value).toBe("es");
        // A default is never pushed: it would undo a choice made on another computer.
        expect(relay.catchUpCount).toBeUndefined();
        expect(await DataStore.get(PREFS_ADOPTED_KEY)).toBe(true);
    });

    it("an account new here later does not push the settings it found", async () => {
        newComputer({ targetLang: "es" });
        await signIn(ANA);
        calls.length = 0;
        relay = {};
        await signIn(BEA);
        expect(calls.every(c => c.json === undefined)).toBe(true);
        expect(relay).toEqual({});
    });

    it("the same account after a restart keeps a value changed while Subline was not running", async () => {
        answer = () => ({ ok: false, error: "network" });
        await signIn(ANA);
        userSets("targetLang", "es");
        await flush();
        endPrefSync();
        __resetPrefs();
        bindComputer({ targetLang: "ko" });
        await signIn(ANA);
        expect(values.targetLang).toBe("ko");
        expect(prefSnapshot(ANA)!.vals.get("targetLang")).toEqual({ value: "ko", at: 0 });
    });

    it("tidying an old value is not a change", async () => {
        await signIn(ANA);
        calls.length = 0;
        withoutPrefStamp(() => { values.targetLang = "pt"; notePrefChanged("targetLang"); });
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(calls).toEqual([]);
    });
});

describe("pushing", () => {
    it("rapid changes are sent once, PUSH_DEBOUNCE_MS after the last, with the last value", async () => {
        await signIn(ANA);
        calls.length = 0;
        for (const n of [10, 20, 30, 50, 0, 30]) {
            userSets("catchUpCount", n);
            await vi.advanceTimersByTimeAsync(200);
        }
        expect(calls).toEqual([]);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(calls).toHaveLength(1);
        expect(JSON.parse(calls[0]!.json!).prefs).toEqual({ catchUpCount: { value: 30, at: expect.any(Number) } });
        expect(relay.catchUpCount!.value).toBe(30);
    });

    it("there and back again in one go: the last value is the one kept and sent", async () => {
        await signIn(ANA);
        userSets("targetLang", "es");
        userSets("targetLang", "fr");
        userSets("targetLang", "en");
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(prefSnapshot(ANA)!.vals.get("targetLang")!.value).toBe("en");
        expect(relay.targetLang?.value).toBe("en");
    });

    it("a value taken from the relay is never sent back (no echo, no loop)", async () => {
        relay = { targetLang: { value: "es", at: Date.now() - 5 }, globalAuto: { value: false, at: Date.now() - 5 } };
        await signIn(ANA);
        expect(values).toMatchObject({ targetLang: "es", globalAuto: false });
        // The writes fired the change hook, as Vencord's do.
        expect(writes.sort()).toEqual(["globalAuto", "targetLang"]);
        expect(calls).toEqual([{ json: undefined }]);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS * 10);
        await flush();
        expect(calls).toEqual([{ json: undefined }]);
        expect(prefSnapshot(ANA)!.dirty).toEqual([]);
    });

    it("sends only the settings that follow the account, and nothing that is not valid", async () => {
        await signIn(ANA);
        calls.length = 0;
        values.targetLang = "Klingon";
        notePrefChanged("targetLang");
        notePrefChanged("sublineCode" as PrefKey);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(calls).toEqual([]);
    });

    it("a time from a clock running ahead is sent as the relay's now", async () => {
        await signIn(ANA);
        // The relay's clock is 1 h behind this one.
        answer = json => {
            const r = relayRules(json);
            return r.then(x => x.ok ? { ...x, now: Date.now() - 3_600_000 } : x);
        };
        prefSyncFocus();
        vi.setSystemTime(Date.now() + FOCUS_EVERY_MS);
        prefSyncFocus();
        await flush();
        userSets("translateNames", false);
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        const sent = JSON.parse(calls.at(-1)!.json!).prefs.translateNames;
        expect(sent.at).toBeLessThanOrEqual(Date.now() - 3_600_000 + 5_000);
    });
});

describe("never worse than before", () => {
    it("offline: the change stays here and on disk, and goes out when the relay is back", async () => {
        answer = () => ({ ok: false, error: "network" });
        await signIn(ANA);
        userSets("targetLang", "es");
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        expect(values.targetLang).toBe("es");
        const stored = await DataStore.get<any>(prefsKeyFor(ANA));
        expect(stored.dirty).toEqual(["targetLang"]);
        answer = null;
        await vi.advanceTimersByTimeAsync(RETRY_LADDER_MS[0] + RETRY_LADDER_MS[1]);
        await flush();
        expect(relay.targetLang?.value).toBe("es");
        expect(prefSnapshot(ANA)!.dirty).toEqual([]);
        expect(logs.some(l => l.includes("failed (network)"))).toBe(true);
    });

    it("not linked: the sync stops, nothing changes here, and nothing is asked again", async () => {
        answer = () => ({ ok: false, error: "not_linked", status: 409 });
        await signIn(ANA);
        userSets("targetLang", "es");
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS + RETRY_LADDER_MS[2]);
        await flush();
        expect(calls).toHaveLength(1);
        expect(values.targetLang).toBe("es");
        expect(logs.some(l => l.includes("not linked"))).toBe(true);
    });

    it("a relay without /v1/prefs (404): no retries now, tried again at the next focus", async () => {
        answer = () => ({ ok: false, error: "missing", status: 404 });
        await signIn(ANA);
        await vi.advanceTimersByTimeAsync(RETRY_LADDER_MS[0] + RETRY_LADDER_MS[1] + RETRY_LADDER_MS[2]);
        await flush();
        expect(calls).toHaveLength(1);
        vi.setSystemTime(Date.now() + FOCUS_EVERY_MS);
        prefSyncFocus();
        await flush();
        expect(calls).toHaveLength(2);
    });

    it("refused as malformed: kept here, not sent again and again", async () => {
        answer = json => json === undefined ? { ok: true, prefs: {} } : { ok: false, error: "rejected", status: 400 };
        await signIn(ANA);
        userSets("targetLang", "es");
        await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
        await flush();
        const posts = calls.filter(c => c.json !== undefined).length;
        expect(posts).toBe(1);
        expect(values.targetLang).toBe("es");
        expect(prefSnapshot(ANA)!.dirty).toEqual([]);
    });

    it("a failed DataStore write keeps the settings as they are and never throws", async () => {
        await signIn(ANA);
        DataStore.__failSet(k => k.startsWith("VcTranslate_prefs"));
        expect(() => userSets("targetLang", "es")).not.toThrow();
        await flush();
        expect(values.targetLang).toBe("es");
        relay.globalAuto = { value: false, at: Date.now() };
        vi.setSystemTime(Date.now() + FOCUS_EVERY_MS);
        prefSyncFocus();
        await flush();
        // Not on disk, so not written into the settings either.
        expect(values.globalAuto).toBe(true);
        DataStore.__failSet(null);
    });

    it("a settings write that throws never reaches Discord", async () => {
        bindPrefStore({ read: k => values[k], write: () => { throw new Error("boom"); }, defaultOf: k => DEFAULTS[k] });
        relay.targetLang = { value: "es", at: Date.now() };
        await expect(signIn(ANA)).resolves.toBeUndefined();
        expect(values.targetLang).toBe("en");
    });

    it("a damaged copy on disk is a fresh one, never a throw", async () => {
        await DataStore.set(prefsKeyFor(ANA), { vals: "x", dirty: 5 });
        await DataStore.set(PREFS_ADOPTED_KEY, true);
        await signIn(ANA, false);
        expect(prefSnapshot(ANA)!.vals.get("targetLang")).toEqual({ value: "en", at: 0 });
    });
});

describe("the relay's answer (engines/relay.ts fetchRelayPrefs)", () => {
    const res = (status: number, body: unknown) => vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;

    it("keeps only known settings with valid values", async () => {
        const r = await fetchRelayPrefs("c", "i", undefined, res(200, {
            ok: true, now: 5,
            prefs: {
                targetLang: { value: "es", at: 1 },
                sublineCode: { value: "SUB-X", at: 1 },
                globalAuto: { value: "yes", at: 1 },
                catchUpCount: { value: 500, at: 1 },
                translateNames: { value: false, at: -1 },
                translateSurfaces: { value: false, at: 2 }
            }
        }));
        expect(r).toEqual({ ok: true, now: 5, prefs: { targetLang: { value: "es", at: 1 }, translateSurfaces: { value: false, at: 2 } } });
    });

    it("an answer that makes no sense is 'unavailable', never thrown", async () => {
        for (const body of ["not json", { ok: true }, { ok: true, prefs: [] }, { ok: true, prefs: "es" }, null, []]) {
            expect(await fetchRelayPrefs("c", "i", undefined, res(200, body))).toMatchObject({ ok: false, error: "unavailable" });
        }
    });

    it("names each failure with a short word", async () => {
        expect(await fetchRelayPrefs("c", "i", "{}", res(409, { ok: false, error: "not_linked" }))).toEqual({ ok: false, error: "not_linked", status: 409 });
        expect(await fetchRelayPrefs("c", "i", "{}", res(404, "Not Found"))).toEqual({ ok: false, error: "missing", status: 404 });
        expect(await fetchRelayPrefs("c", "i", "{}", res(400, { ok: false }))).toEqual({ ok: false, error: "rejected", status: 400 });
        expect(await fetchRelayPrefs("c", "i", "{}", res(429, { ok: false }))).toEqual({ ok: false, error: "rate_limited", status: 429 });
        expect(await fetchRelayPrefs("c", "i", "{}", res(503, {}))).toEqual({ ok: false, error: "unavailable", status: 503 });
        const offline = vi.fn(async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
        expect(await fetchRelayPrefs("c", "i", undefined, offline)).toEqual({ ok: false, error: "network" });
    });
});
