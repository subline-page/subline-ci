import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Windows computer's Subline folder after a Discord update under a running
 * Discord: every cause record, full of names and paths that must never leave.
 * Used by causeTracking.test.ts.
 */
export function causeFixture(NOW: number): string {
    const dir = mkdtempSync(join(tmpdir(), "subline-cause-"));
    mkdirSync(join(dir, "mod"));
    const guardId = "0123456789abcdef0123456789abcdef";
    writeFileSync(join(dir, "helper-state.json"), JSON.stringify({
        format: 1, lastRunAt: NOW - 60_000, lastUpdateCheckAt: NOW - 120_000, lastReleaseBuildId: "09608a459420d954", lastReleasePluginVersion: "0.2.19",
        updateFailures: 2, lastDeferralKey: "C:\\Users\\alice\\AppData\\Local\\Discord|1.0.9275", released: ["C:\\Users\\alice"],
        restartPending: { since: NOW - 3_600_000, why: "repair-waiting", stableId: "C:\\Users\\alice\\AppData\\Local\\Discord" },
        installs: { "C:\\Users\\alice\\AppData\\Local\\Discord": { discordVersion: "1.0.9274", buildId: "aaaa", patchedAt: NOW - 86_400_000, failures: 0, blockedByRunningSince: NOW - 3_600_000 } },
        alerts: { "quit-required": { firstAt: NOW - 1000, lastNotifiedAt: NOW - 1000, count: 1, key: "C:\\Users\\alice" } },
        guard: { state: "waiting", why: "discord-running", since: NOW - 3_600_000, brokenSince: NOW - 3_600_000, guardId, seen: ["C:\\Users\\alice"], lastSentKey: "x" },
        appUpdate: { version: "0.2.15", failures: 0, lastError: "spawn EPERM C:\\Users\\alice\\x.exe" }
    }));
    writeFileSync(join(dir, "alerts.json"), JSON.stringify({ format: 1, alerts: [{ code: "restart-required", message: "Restart Discord, alice", firstAt: NOW, count: 1 }] }));
    writeFileSync(join(dir, "win-host-patch.json"), JSON.stringify({
        format: 1, at: "2026-12-20T20:00:05.000Z", pid: 4242, running: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9274\\Discord.exe",
        last: { why: "host-updated", target: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9275", outcome: "retry" },
        attempts: [{ at: "2026-12-20T20:00:05.000Z", why: "host-updated", target: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9275", step: "rename", ok: false, code: "EBUSY", message: "EBUSY: resource busy, rename 'C:\\Users\\alice\\...'", path: "C:\\Users\\alice\\x" }]
    }));
    writeFileSync(join(dir, "mod", "subline-mod.json"), JSON.stringify({ format: 1, buildId: "09608a459420d954", pluginVersion: "0.2.19", entries: ["patcher.js"] }));
    writeFileSync(join(dir, "status.json"), JSON.stringify({ format: 2, pluginVersion: "0.2.15", loadedAt: "2026-12-20T19:00:00.000Z", exe: "C:\\Users\\alice\\AppData\\Local\\Discord\\app-1.0.9274\\Discord.exe", lastError: { code: "rate-limited", at: "2026-12-20T19:10:00.000Z", status: 429 } }));
    writeFileSync(join(dir, "app-version.json"), JSON.stringify({ version: "0.2.15" }));
    return dir;
}
