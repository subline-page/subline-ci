import { describe, expect, it } from "vitest";

import { createGuardHealth, GUARD_REPORT_DELAY_MS, GUARD_STORE_KEY, type GuardHealthDeps, type GuardReport } from "../guardHealth";

/**
 * Crash-guard catches reach the relay as a patch health report: handler
 * names only, once per Discord build per UTC day, 60 s after the first catch.
 */

const DAY = Date.UTC(2026, 9, 15, 12);

function harness(over: Partial<GuardHealthDeps> = {}, stored?: unknown) {
    const disk = new Map<string, unknown>();
    if (stored !== undefined) disk.set(GUARD_STORE_KEY, stored);
    const timers: Array<{ fn: () => void; ms: number; live: boolean; }> = [];
    const sent: GuardReport[] = [];
    let now = DAY;
    const deps: GuardHealthDeps = {
        now: () => now,
        pluginVersion: "0.2.8",
        buildId: "0123456789abcdef",
        channel: () => "stable",
        buildNumber: () => 637268,
        load: async () => disk.get(GUARD_STORE_KEY),
        save: async v => { disk.set(GUARD_STORE_KEY, JSON.parse(JSON.stringify(v))); },
        send: async r => { sent.push(JSON.parse(JSON.stringify(r))); return true; },
        setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
        clearTimeout: t => { (t as any).live = false; },
        ...over
    };
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const tick = async () => {
        await flush();
        for (const t of timers.splice(0)) if (t.live) t.fn();
        await flush();
    };
    return { deps, disk, timers, sent, flush, tick, setNow: (n: number) => { now = n; } };
}

describe("guard catch reports", () => {
    it("sends one report 60 s after the first catch, never before", async () => {
        const h = harness();
        const g = createGuardHealth(h.deps);
        g.start();
        await h.flush();
        g.note("bioInPlace");
        expect(h.timers.map(t => t.ms)).toEqual([GUARD_REPORT_DELAY_MS]);
        expect(h.sent).toHaveLength(0);
        await h.tick();
        expect(h.sent).toHaveLength(1);
    });

    it("5 catches of 3 handlers = one report with 3 rows, in exactly the relay's shape (no text field)", async () => {
        const h = harness();
        const g = createGuardHealth(h.deps);
        g.start();
        for (const n of ["bioInPlace", "mentionName", "bioInPlace", "wrapParser", "mentionName"]) g.note(n);
        await h.tick();
        expect(h.sent).toEqual([{
            v: 1, plugin: "0.2.8", build: "0123456789abcdef", channel: "stable", discordBuild: 637268,
            failed: [
                { plugin: "VcTranslate", find: "guard:bioInPlace", state: "threw" },
                { plugin: "VcTranslate", find: "guard:mentionName", state: "threw" },
                { plugin: "VcTranslate", find: "guard:wrapParser", state: "threw" }
            ]
        }]);
        for (const r of h.sent) {
            expect(Object.keys(r).sort()).toEqual(["build", "channel", "discordBuild", "failed", "plugin", "v"]);
            for (const row of r.failed) {
                expect(Object.keys(row).sort()).toEqual(["find", "plugin", "state"]);
                expect(row.find).toMatch(/^guard:[A-Za-z]{1,40}$/);
            }
        }
    });

    it("a name that is not a handler name (text, an id) never leaves", async () => {
        const h = harness();
        const g = createGuardHealth(h.deps);
        g.start();
        g.note("hello world");
        g.note("123456789012345678");
        g.note("x".repeat(41));
        expect(h.timers).toHaveLength(0);
        g.note("mentionName");
        await h.tick();
        expect(h.sent[0]!.failed.map(r => r.find)).toEqual(["guard:mentionName"]);
    });

    it("once per Discord build per UTC day: a second session the same day sends nothing; a new build or a new day sends", async () => {
        const h = harness();
        let g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); await h.tick();
        expect(h.sent).toHaveLength(1);

        g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); await h.tick();
        expect(h.sent).toHaveLength(1);

        h.setNow(DAY + 86_400_000);
        g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); await h.tick();
        expect(h.sent).toHaveLength(2);

        h.deps.buildNumber = () => 638000;
        g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); await h.tick();
        expect(h.sent).toHaveLength(3);
        expect(h.sent[2]!.discordBuild).toBe(638000);
    });

    it("only one report per session, whatever is caught after it", async () => {
        const h = harness();
        const g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); await h.tick();
        g.note("mentionName"); await h.tick();
        expect(h.sent).toHaveLength(1);
    });

    it("relay down: kept on disk and sent 60 s after the next start, later catches included", async () => {
        let up = false;
        const h = harness({ send: async r => { if (!up) throw new Error("offline"); h.sent.push(r); return true; } });
        let g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); await h.tick();
        expect(h.sent).toHaveLength(0);
        g.note("profileNameLine");
        await h.flush();
        g.stop();

        up = true;
        g = createGuardHealth(h.deps);
        g.start();
        await h.flush();
        expect(h.timers.map(t => t.ms)).toEqual([GUARD_REPORT_DELAY_MS]);
        await h.tick();
        expect(h.sent.map(r => r.failed.map(f => f.find))).toEqual([["guard:bioInPlace", "guard:profileNameLine"]]);
        // Sent: nothing is carried to a third start.
        g = createGuardHealth(h.deps);
        g.start(); await h.tick();
        expect(h.sent).toHaveLength(1);
    });

    it("a relay that answers false (an error status) keeps the report too", async () => {
        let answer: boolean = false;
        const h = harness({ send: async r => { h.sent.push(r); return answer; } });
        let g = createGuardHealth(h.deps);
        g.start(); g.note("mentionName"); await h.tick();
        answer = true;
        g = createGuardHealth(h.deps);
        g.start(); await h.tick();
        expect(h.sent).toHaveLength(2);
    });

    it("a store that throws on read or write, or a send that throws, never throws out", async () => {
        const h = harness({
            load: async () => { throw new Error("idb gone"); },
            save: async () => { throw new Error("idb gone"); },
            send: async () => { throw new Error("offline"); },
            channel: () => { throw new Error("no env"); }
        });
        const g = createGuardHealth(h.deps);
        g.start();
        g.note("bioInPlace");
        await expect(h.tick()).resolves.toBeUndefined();
    });

    it("a handler noted while stopped still arms the report once started and caught again", async () => {
        const h = harness();
        const g = createGuardHealth(h.deps);
        g.note("bioInPlace");
        g.start();
        await h.flush();
        expect(h.timers).toHaveLength(0);
        g.note("bioInPlace");
        expect(h.timers).toHaveLength(1);
        await h.tick();
        expect(h.sent).toHaveLength(1);
    });

    it("stop() before the 60 s cancels the report", async () => {
        const h = harness();
        const g = createGuardHealth(h.deps);
        g.start(); g.note("bioInPlace"); g.stop();
        await h.tick();
        expect(h.sent).toHaveLength(0);
    });
});
