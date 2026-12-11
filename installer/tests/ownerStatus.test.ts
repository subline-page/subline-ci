/**
 * scripts/ownerStatus.mjs: the owner page in at most 10 lines at session
 * start. Calm on any failure, never more than 10 lines, never the token.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MAX_LINES, statusLines } from "../../scripts/ownerStatus.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const NOW = Date.UTC(2026, 10, 24, 9, 0);
const H = 3_600_000;
const alarm = (id: string, text: string, openedAt = NOW - 2 * H, emailed = true) => ({ id, text, openedAt, emailed, severity: "early" });

describe("ownerStatus lines", () => {
    it("nothing open: one line, all clear", () => {
        expect(statusLines({ ok: true, watcher: { alarms: [] }, patchUnsent: 0 }, { fixes: [{ id: "x-0001", state: "resolved", target: "live", createdAt: 0, updatedAt: 0 }] }, NOW)).toEqual(["Subline owner page: all clear."]);
    });
    it("the same alarm on live and main is one line, with channel, patch and since (IST)", () => {
        const lines = statusLines({ ok: true, watcher: { alarms: [alarm("fail:live:ptb", "PTB patch failing (Profile bios)"), alarm("fail:main:ptb", "PTB patch failing (Profile bios)")] } }, { fixes: [] }, NOW);
        expect(lines).toEqual(["Subline owner page:", "Alarm: PTB patch failing (Profile bios) on live and main, since 12:30 IST (2 h)"]);
    });
    it("a held Canary alarm says its mail is not sent yet", () => {
        const lines = statusLines({ ok: true, watcher: { alarms: [alarm("fail:main:canary", "Canary patch failing (Profile bios)", NOW - H, false)] } }, { fixes: [] }, NOW);
        expect(lines[1]).toContain("mail not sent yet");
    });
    it("fix states: ready to publish, needs a person, published lately, on main (Canary)", () => {
        const fixes = { fixes: [
            { id: "live-0.2.13-1", state: "pending", target: "live", version: "0.2.13", createdAt: NOW - H, updatedAt: NOW - H },
            { id: "human-main-abc1", state: "human", target: "main", reason: "The machine changed no find or match text.", scope: "canary", createdAt: NOW - H, updatedAt: NOW - H },
            { id: "live-0.2.12-2", state: "published", target: "live", version: "0.2.12", createdAt: NOW - 3 * H, updatedAt: NOW - 3 * H },
            { id: "main-3", state: "merged", target: "main", branch: "autofix/main-canary-679961", scope: "canary", createdAt: NOW - H, updatedAt: NOW - H },
            { id: "live-0.2.11-4", state: "published", target: "live", version: "0.2.11", createdAt: NOW - 9 * 24 * H, updatedAt: NOW - 9 * 24 * H }
        ] };
        expect(statusLines({ ok: true, watcher: { alarms: [] } }, fixes, NOW)).toEqual([
            "Subline owner page:",
            "Fix ready to publish: 0.2.13 (live-0.2.13-1). Owner page, Publish.",
            "Needs a person (Canary): The machine changed no find or match text. (main, since 13:30 IST (1 h))",
            "Published: 0.2.12 (11:30 IST (3 h))",
            "Fix on main (Canary): autofix/main-canary-679961"
        ]);
    });
    it("silent users (silent.ts): one line each, paying first, with the likely cause; back users say what they run now", () => {
        const silent = { rows: [
            { kind: "buyer", plans: "automatic", payment: "pay_1", lastSeen: "2026-11-22", version: "0.2.13", app: "0.2.11", os: "mac", cause: "Mac app older than 0.2.14: probably Discord's new launcher; needs the new app from subline.page.", state: "silent" },
            { kind: "promo", plans: "promo JEZNI", payment: "", lastSeen: "2026-11-21", version: "0.2.13", app: "0.2.11", os: "unknown", cause: "OS not reported.", state: "back", endedAt: NOW - 2 * H, backVersion: "0.2.14", backApp: "0.2.14" }
        ] };
        expect(statusLines({ ok: true, watcher: { alarms: [] } }, { fixes: [] }, NOW, silent)).toEqual([
            "Subline owner page:",
            "Went silent: paying user automatic (Dodo pay_1), last seen 2026-11-22 on 0.2.13, app 0.2.11, Mac. Likely: Mac app older than 0.2.14: probably Discord's new launcher; needs the new app from subline.page.",
            "Back: promo user promo JEZNI on 0.2.14, app 0.2.14 (12:30 IST (2 h))"
        ]);
        expect(statusLines({ ok: true }, { fixes: [] }, NOW, null)).toEqual(["Subline owner page: all clear."]);
    });
    it("never more than 10 lines, the last says how many more", () => {
        const alarms = Array.from({ length: 30 }, (_, i) => alarm(`fail:b${i}:ptb`, `PTB patch failing (P${i})`));
        const lines = statusLines({ ok: true, watcher: { alarms } }, { fixes: [] }, NOW);
        expect(lines).toHaveLength(MAX_LINES);
        expect(lines.at(-1)).toBe("... and 22 more on the owner page.");
    });
    it("bad answers print calmly (no throw)", () => {
        expect(statusLines(null, null, NOW)).toEqual(["Subline owner page: all clear."]);
        expect(statusLines({ ok: false }, {}, NOW)).toEqual(["Subline owner page:", "Relay health: NOT ok."]);
    });
    it("no token file: one calm line, exit 0, well inside 5 s", () => {
        const home = mkdtempSync(join(tmpdir(), "subline-owner-"));
        const t = Date.now();
        const r = spawnSync("node", [join(ROOT, "scripts", "ownerStatus.mjs")], { encoding: "utf8", env: { ...process.env, HOME: home } });
        expect(Date.now() - t).toBeLessThan(5_000);
        expect(r.status).toBe(0);
        expect(r.stdout.trim().split("\n")).toEqual(["Subline owner page not reachable. (no admin token file)"]);
        expect(r.stderr).toBe("");
    });
});
