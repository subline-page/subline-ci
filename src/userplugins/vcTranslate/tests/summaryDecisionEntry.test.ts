import { describe, expect, it } from "vitest";

import { summaryDecisionEntry } from "../chatSummary";
import { __resetDecisionLog, pendingDecisions, startDecisionLog, track } from "../decisionLog";

describe("summary decisions reach the decision log", () => {
    it("hyphenated events become kinds the log accepts", () => {
        expect(summaryDecisionEntry({ event: "first-seen", kind: "text", count: 60 } as any).kind).toBe("summary.firstSeen");
        expect(summaryDecisionEntry({ event: "ack-kept", kind: "text", kept: 60, added: 0, estimated: false } as any).kind).toBe("summary.ackKept");
        expect(summaryDecisionEntry({ event: "snapshot", kind: "text", count: 60, estimated: false, source: "discord", ackedBefore: false } as any))
            .toEqual({ kind: "summary.snapshot", fields: { kind: "text", count: 60, estimated: false, source: "discord", ackedBefore: false } });
    });
    it("an offer carries its diag's fields, never the nested object", () => {
        const e = summaryDecisionEntry({ event: "offer", diag: { kind: "text", unread: 60, source: "store", placed: "bar", reason: "shown", plan: "paid" } } as any);
        expect(e.kind).toBe("summary.offer");
        expect(e.fields).toEqual({ kind: "text", unread: 60, source: "store", placed: "bar", reason: "shown", plan: "paid" });
    });
    it("every event kind is kept by the real log (no silent drop)", async () => {
        __resetDecisionLog();
        await startDecisionLog({ now: () => 1, load: async () => null, save: async () => {}, setTimeout: () => 0, clearTimeout: () => {} });
        for (const ev of ["snapshot", "ack-kept", "reset", "first-seen", "bottom-seen", "offer", "tap", "result"]) {
            const rec = ev === "offer" ? { event: ev, diag: { kind: "text", unread: 1, source: "store", placed: "bar", reason: "shown", plan: "paid" } } : { event: ev, kind: "text", count: 1 };
            const e = summaryDecisionEntry(rec as any);
            track(e.kind, e.fields);
        }
        expect(pendingDecisions(50).map(e => e.k)).toEqual(["summary.snapshot", "summary.ackKept", "summary.reset", "summary.firstSeen", "summary.bottomSeen", "summary.offer", "summary.tap", "summary.result"]);
    });
});

import { __decisionState, closeCounts, LOG_MAX, REPEAT_GAP_MS } from "../decisionLog";

describe("the decision log cannot be flooded (review 2026-12-21)", () => {
    let now = 1_000_000;
    const start = async () => {
        __resetDecisionLog();
        now = 1_000_000;
        await startDecisionLog({ now: () => now, load: async () => null, save: async () => {}, setTimeout: () => 0, clearTimeout: () => {} });
    };
    it("100 repeats of one kind inside the gap: one entry, then the newest held one with skipped", async () => {
        await start();
        for (let i = 0; i < 100; i++) { now += 100; track("summary.state", { unread: 30 + i }); }
        expect(__decisionState().events.filter(e => e.k === "summary.state")).toHaveLength(1);
        closeCounts();
        const st = __decisionState().events.filter(e => e.k === "summary.state");
        expect(st).toHaveLength(2);
        expect(st[1]).toMatchObject({ unread: 129, skipped: 98 });
    });
    it("a repeat after the gap goes in, with the held one first", async () => {
        await start();
        track("summary.state", { unread: 1 });
        now += 1000; track("summary.state", { unread: 2 });
        now += REPEAT_GAP_MS; track("summary.state", { unread: 3 });
        expect(__decisionState().events.filter(e => e.k === "summary.state").map(e => e.unread)).toEqual([1, 2, 3]);
    });
    it("errors are never held and never pushed out by noise", async () => {
        await start();
        track("error", { where: "x" });
        now += 1; track("error", { where: "y" });
        for (let i = 0; i < LOG_MAX * 3; i++) { now += REPEAT_GAP_MS; track(`noise.k${i % 7}`, { i }); }
        const ev = __decisionState().events;
        expect(ev.length).toBeLessThanOrEqual(LOG_MAX);
        expect(ev.filter(e => e.k === "error").map(e => e.where)).toEqual(["x", "y"]);
    });
    it("a held event never exceeds the relay's 16 keys", async () => {
        await start();
        const wide: Record<string, number> = {};
        for (let i = 0; i < 20; i++) wide[`f${i}`] = i;
        track("summary.state", wide);
        now += 10; track("summary.state", wide);
        now += 10; track("summary.state", wide);
        closeCounts();
        for (const e of __decisionState().events) expect(Object.keys(e).length).toBeLessThanOrEqual(16);
    });
});
