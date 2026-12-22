/**
 * The Discord host watch (.github/scripts/discordHostWatch.mjs). Owner order
 * 2026-12-21: no budget (the old 420-minute cap skipped Stable macOS 0.0.429,
 * Stable Windows 1.0.9275 and every Canary and PTB host), every new host on
 * every channel and system checked in parallel, the live code, and a memory
 * that never loops and never counts a check that did not judge as checked.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { brokenEvent, REPEATS } from "../../.github/scripts/hostWatchBroken.mjs";
import { CASES, gaveUpEvent, hostsOf, hostStatus, inputsFor, keyOf, MAX_ATTEMPTS, outcomeOf, releaseRunActive, titleOf } from "../../.github/scripts/discordHostWatch.mjs";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const run = (id: number, key: string, over: Record<string, any> = {}) => ({ id, display_title: titleOf(key), status: "completed", created_at: new Date(NOW - 3_600_000).toISOString(), updated_at: new Date(NOW - 3_000_000).toISOString(), ...over });
const KEY = keyOf("stable", "win", "1.0.9275", "0.2.18");
const told = (o: Record<number, string | null>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

describe("hostsOf", () => {
    it("the newest host and the one before it (the newest delta source)", () => {
        expect(hostsOf({ full: { host_version: [1, 0, 9275] }, deltas: [{ host_version: [1, 0, 9270] }, { host_version: [1, 0, 9274] }] })).toEqual({ latest: "1.0.9275", old: "1.0.9274" });
        expect(hostsOf({ full: { host_version: [0, 0, 1] } })).toEqual({ latest: "0.0.1", old: null });
    });
});

describe("the key: the host AND the live Subline version (review of 7b78ff0, item 4)", () => {
    it("a new Subline release is a new key: every host already out is checked again", () => {
        expect(KEY).toBe("stable-win-1.0.9275+0.2.18");
        expect(keyOf("stable", "win", "1.0.9275", "0.2.19")).not.toBe(KEY);
        expect(hostStatus(keyOf("stable", "win", "1.0.9275", "0.2.19"), [run(7, KEY)], told({ 7: "pass" }), NOW)).toEqual({ state: "new", attempt: 1 });
    });
});

describe("hostStatus", () => {
    it("THE OLD BUDGET'S SKIPS: a host with no run is NEW, whatever came before", () => {
        expect(hostStatus(KEY, [run(1, keyOf("stable", "win", "1.0.9270", "0.2.18"))], told({ 1: "pass" }), NOW)).toEqual({ state: "new", attempt: 1 });
    });

    it("checked only when the run judged it (PASS or FAIL) AND told the relay (review of 7b78ff0, item 6)", () => {
        expect(outcomeOf(["first-start-verdict", "watch-told-pass"])).toBe("pass");
        expect(outcomeOf(["first-start-verdict", "watch-told-fail"])).toBe("fail");
        expect(outcomeOf(["first-start-verdict", "watch-told-unsure"])).toBe("unsure");
        // A verdict but no told artifact: the verdict script or the relay call failed.
        expect(outcomeOf(["first-start-verdict"])).toBe(null);
        expect(hostStatus(KEY, [run(7, KEY)], told({ 7: "pass" }), NOW)).toMatchObject({ state: "checked", outcome: "pass" });
        expect(hostStatus(KEY, [run(7, KEY)], told({ 7: "fail" }), NOW)).toMatchObject({ state: "checked", outcome: "fail" });
        expect(hostStatus(KEY, [run(7, KEY)], told({ 7: null }), NOW)).toEqual({ state: "retry", attempt: 2 });
        expect(hostStatus(KEY, [run(7, KEY)], told({ 7: "unsure" }), NOW)).toEqual({ state: "retry", attempt: 2 });
    });

    it("a queued or running check is not started twice", () => {
        expect(hostStatus(KEY, [run(8, KEY, { status: "in_progress" })], told({}), NOW)).toMatchObject({ state: "running" });
        expect(hostStatus(KEY, [run(8, KEY, { status: "queued", created_at: new Date(NOW - 7 * 3_600_000).toISOString() })], told({}), NOW)).toMatchObject({ state: "retry" });
    });

    it("never judged MAX_ATTEMPTS times: given up, and told on every watch run (the relay keeps one row per id)", () => {
        const runs = Array.from({ length: MAX_ATTEMPTS }, (_, i) => run(10 + i, KEY));
        expect(hostStatus(KEY, runs, told({ 10: "unsure", 11: null, 12: "unsure" }), NOW)).toMatchObject({ state: "gave-up", attempts: MAX_ATTEMPTS, unsure: 2 });
        expect(hostStatus(KEY, [run(20, KEY, { display_title: `x ${titleOf(KEY)}` })], told({ 20: "pass" }), NOW)).toEqual({ state: "new", attempt: 1 });
    });
});

describe("releaseRunActive: macOS hosts wait while a release first-start run needs the macOS runners (2026-12-22)", () => {
    const rel = (over: Record<string, any> = {}) => ({ id: 9, display_title: `first start stable ${"a".repeat(40)}`, status: "in_progress", created_at: new Date(NOW - 1_800_000).toISOString(), run_started_at: new Date(NOW - 1_800_000).toISOString(), ...over });
    it("a release run queued or in progress (a re-run attempt too) holds the macOS dispatch", () => {
        expect(releaseRunActive([rel()], NOW)?.id).toBe(9);
        expect(releaseRunActive([rel({ status: "queued" })], NOW)?.id).toBe(9);
        // A re-run attempt of a day-old run counts from its newest attempt's start.
        expect(releaseRunActive([rel({ created_at: new Date(NOW - 86_400_000).toISOString() })], NOW)?.id).toBe(9);
    });
    it("never held by: a completed release run, a host-watch run, a run by hand with other inputs in its title, or one stuck past 6 hours", () => {
        expect(releaseRunActive([rel({ status: "completed" })], NOW)).toBeNull();
        expect(releaseRunActive([run(1, KEY, { status: "in_progress" })], NOW)).toBeNull();
        expect(releaseRunActive([rel({ display_title: "first start stable main" })], NOW)).toBeNull();
        expect(releaseRunActive([rel({ display_title: `first start canary ${"a".repeat(40)}` })], NOW)).toBeNull();
        expect(releaseRunActive([rel({ run_started_at: new Date(NOW - 7 * 3_600_000).toISOString() })], NOW)).toBeNull();
        expect(releaseRunActive([], NOW)).toBeNull();
    });
    it("a deferred host counts no attempt: it is still NEW on the next watch run", () => {
        const script = readFileSync(join(import.meta.dirname, "..", "..", ".github", "scripts", "discordHostWatch.mjs"), "utf8");
        expect(script).toContain('else if (h.os === "mac" && release) h.state = `DEFERRED');
        expect(hostStatus(keyOf("canary", "mac", "0.0.900", "0.2.21"), [], told({}), NOW)).toEqual({ state: "new", attempt: 1 });
    });
});

describe("inputsFor", () => {
    it("one system, every case, the live code, the harness ref; at most 10 inputs (GitHub's limit)", () => {
        const i = inputsFor({ channel: "canary", os: "win", latest: "1.0.1441", old: "1.0.1440", key: "canary-win-1.0.1441+0.2.18" }, "f".repeat(40), "main");
        expect(i).toMatchObject({ code_ref: "f".repeat(40), channel: "canary", oses: '["win"]', win_old: "1.0.1440", watch_key: "canary-win-1.0.1441+0.2.18", strict: "false", harness_ref: "main" });
        // No delta in the manifest: never skipped, the check finds the old host (review of 7b78ff0, item 5).
        expect(inputsFor({ channel: "ptb", os: "win", latest: "1.0.1241", old: null, key: "k" }, "f".repeat(40), "main")).toMatchObject({ win_old: "auto" });
        expect(JSON.parse(i.cases!)).toEqual(CASES);
        expect(Object.keys(i).length).toBeLessThanOrEqual(10);
        const m = inputsFor({ channel: "stable", os: "mac", latest: "0.0.430", old: "0.0.429", key: "stable-mac-0.0.430" }, "f".repeat(40), "main");
        expect(m).toMatchObject({ mac_old: "0.0.429", mac_base: "auto", oses: '["mac"]' });
    });
});

describe("the watch's relay events", () => {
    const ok = (e: Record<string, any>) => expect(e.id).toMatch(/^[a-z0-9][a-z0-9.-]{3,80}$/);

    it("given up: update-blind (the relay mails it once by rule: a could-not-tell that repeated)", () => {
        const e = gaveUpEvent({ channel: "ptb", os: "mac", latest: "0.0.281", old: "0.0.280", liveVersion: "0.2.18", key: "ptb-mac-0.0.281+0.2.18" }, { attempts: 3, runs: [1, 2, 3], unsure: 2 }, "https://github.com/subline-page/subline-ci/actions/runs/5");
        expect(e).toMatchObject({ v: 1, kind: "human", track: "update", id: "update-blind-ptb-mac-0.0.281-0.2.18", target: "main" });
        ok(e);
    });

    it("the watch itself could not look: one run is a page row; REPEATS runs in a row is update-blind (review of 7b78ff0, item 8)", () => {
        const now = Date.parse("2026-12-21T12:00:00Z");
        expect(brokenEvent([], now, "u").id).toBe("update-unsure-watch-2026-w50");
        expect(brokenEvent([false, true, true], now, "u").id).toMatch(/^update-unsure-watch-/);
        expect(brokenEvent(Array(REPEATS - 2).fill(true), now, "u").id).toMatch(/^update-unsure-watch-/);
        expect(brokenEvent(Array(REPEATS - 1).fill(true), now, "u").id).toBe("update-blind-watch-2026-12-21");
        expect(brokenEvent([null, true, true], now, "u").id).toMatch(/^update-unsure-watch-/);
        ok(brokenEvent(Array(REPEATS).fill(true), now, "u"));
        // GitHub's API down: the earlier runs cannot be read; this run is told as one, and says so.
        const e = brokenEvent([], now, "u", false);
        expect(e.id).toMatch(/^update-unsure-watch-/);
        expect(e.reason).toContain("the earlier runs could not be read either");
    });
});
