import { describe, expect, it } from "vitest";

import {
    createBreakProbe, createUpdateWatch, decideUpdatePrompt, discordChannel, isReleaseNotesUrl, parseRestartFor, releaseNotesUrl,
    type StagedUpdate, type UpdateDecision, type UpdateWatchDeps
} from "../updateNotice";

/**
 * QUIET UPDATES (owner, 2026-12-22): "Restart Discord" only when this running
 * Subline is broken here and the staged build fixes it. Every case below is a
 * row of the behaviour table; the watch and the index tests repeat the ones
 * that depend on timing.
 */
const RUNNING = "76241bd61131b98c";
const NEWER = "aa11bb22cc33dd44";
const NEWEST = "ee55ff66aa77bb88";
const V = "0.2.22";

const staged = (over: Partial<StagedUpdate> = {}): StagedUpdate => ({ buildId: NEWER, version: "0.2.23", restartFor: {}, ...over });

describe("decideUpdatePrompt: the behaviour table", () => {
    const rows: Array<[string, { channel: any; staged: StagedUpdate | null; broken?: boolean; runningVersion?: string; }, UpdateDecision]> = [
        ["nothing staged", { channel: "stable", staged: null }, "none"],
        ["the running build staged again", { channel: "canary", staged: staged({ buildId: RUNNING, restartFor: { canary: "0.2.23" } }) }, "none"],
        ["a normal release, Stable", { channel: "stable", staged: staged() }, "quiet"],
        ["a normal release, PTB", { channel: "ptb", staged: staged() }, "quiet"],
        ["a normal release, Canary", { channel: "canary", staged: staged() }, "quiet"],
        ["a Canary fix, Canary user", { channel: "canary", staged: staged({ restartFor: { canary: "0.2.23" } }) }, "restart-channel"],
        ["a Canary fix, Stable user", { channel: "stable", staged: staged({ restartFor: { canary: "0.2.23" } }) }, "quiet"],
        ["a Canary fix, PTB user", { channel: "ptb", staged: staged({ restartFor: { canary: "0.2.23" } }) }, "quiet"],
        ["a PTB+Canary fix, PTB user", { channel: "ptb", staged: staged({ restartFor: { ptb: "0.2.23", canary: "0.2.23" } }) }, "restart-channel"],
        ["a Stable break fix (worst case), Stable user", { channel: "stable", staged: staged({ restartFor: { stable: "0.2.23", ptb: "0.2.23", canary: "0.2.23" } }) }, "restart-channel"],
        ["a Canary fix, Canary user ALREADY on the fix", { channel: "canary", runningVersion: "0.2.23", staged: staged({ version: "0.2.24", restartFor: { canary: "0.2.23" } }) }, "quiet"],
        ["a normal release after an unloaded Canary fix (carried), Canary user before the fix", { channel: "canary", staged: staged({ buildId: NEWEST, version: "0.2.24", restartFor: { canary: "0.2.23" } }) }, "restart-channel"],
        ["the same, Stable user", { channel: "stable", staged: staged({ buildId: NEWEST, version: "0.2.24", restartFor: { canary: "0.2.23" } }) }, "quiet"],
        ["unknown channel, Canary fix", { channel: "other", staged: staged({ restartFor: { canary: "0.2.23" } }) }, "quiet"],
        ["unknown channel, Stable fix", { channel: "other", staged: staged({ restartFor: { stable: "0.2.23" } }) }, "restart-channel"],
        ["broken here, normal release (the net)", { channel: "stable", broken: true, staged: staged() }, "restart-broken"],
        ["broken here, Canary fix, Stable user (the net wins)", { channel: "stable", broken: true, staged: staged({ restartFor: { canary: "0.2.23" } }) }, "restart-broken"],
        ["broken here, nothing staged", { channel: "stable", broken: true, staged: null }, "none"],
        ["broken here, the running build staged", { channel: "stable", broken: true, staged: staged({ buildId: RUNNING }) }, "none"],
        ["staged version unknown: the field cannot be trusted", { channel: "canary", staged: staged({ version: null, restartFor: { canary: "0.2.23" } }) }, "quiet"],
        ["staged build older than its own entry (hand-made)", { channel: "canary", staged: staged({ version: "0.2.22", restartFor: { canary: "0.2.30" } }) }, "quiet"],
        ["corrupt restartFor (array)", { channel: "canary", staged: staged({ restartFor: ["canary"] as any }) }, "quiet"],
        ["corrupt restartFor (bad version)", { channel: "canary", staged: staged({ restartFor: { canary: "latest" } as any }) }, "quiet"],
        ["corrupt staged (no build id)", { channel: "canary", staged: { version: "0.2.23", restartFor: { canary: "0.2.23" } } as any }, "none"],
        ["corrupt staged (a string)", { channel: "canary", staged: "aa11bb22cc33dd44" as any }, "none"]
    ];
    for (const [name, input, want] of rows) {
        it(`${name}: ${want}`, () => {
            expect(decideUpdatePrompt({
                runningBuildId: RUNNING,
                runningVersion: input.runningVersion ?? V,
                channel: input.channel,
                staged: input.staged,
                broken: input.broken ?? false
            })).toBe(want);
        });
    }
});

describe("discordChannel", () => {
    it("reads GLOBAL_ENV first, then the host, else other", () => {
        expect(discordChannel("canary", "discord.com")).toBe("canary");
        expect(discordChannel("ptb", undefined)).toBe("ptb");
        expect(discordChannel("stable", undefined)).toBe("stable");
        expect(discordChannel(undefined, "canary.discord.com")).toBe("canary");
        expect(discordChannel(undefined, "ptb.discord.com")).toBe("ptb");
        expect(discordChannel(undefined, "discord.com")).toBe("stable");
        expect(discordChannel("development", "discord.com")).toBe("stable");
        for (const [rc, host] of [[undefined, undefined], ["staging", "staging.discord.co"], [null, "evil.example"], [42, {}], ["Canary", "Canary.discord.com"]] as const) {
            expect(discordChannel(rc, host)).toBe("other");
        }
    });
});

describe("parseRestartFor: worst cases", () => {
    it("keeps valid entries and drops everything else", () => {
        expect(parseRestartFor({ canary: "0.2.23", ptb: "x", stable: 3, beta: "0.2.23" })).toEqual({ canary: "0.2.23" });
        for (const raw of [null, undefined, "canary", ["canary"], 7, true]) expect(parseRestartFor(raw)).toEqual({});
        expect(parseRestartFor(Object.create({ canary: "0.2.23" }))).toEqual({});
        const hostile = { get canary() { throw new Error("boom"); }, ptb: "0.2.23" };
        expect(parseRestartFor(hostile)).toEqual({ ptb: "0.2.23" });
    });
});

/**
 * A watch with hand-controlled time and a scripted disk reader. `tick()` fires
 * the single interval callback the watch registered.
 */
function harness(reads: Array<StagedUpdate | null | Error | "hang">, opts: { channel?: () => any; broken?: () => boolean; runningVersion?: string; } = {}) {
    const prompts: Array<[string | null, string]> = [];
    const quiet: Array<string | null> = [];
    let intervalFn: (() => void) | null = null;
    let cleared = 0;
    let readIndex = 0;
    let readCalls = 0;
    const state = { broken: false, channel: "stable" as any };
    const deps: UpdateWatchDeps = {
        runningBuildId: RUNNING,
        runningVersion: opts.runningVersion ?? V,
        channel: opts.channel ?? (() => state.channel),
        isBroken: opts.broken ?? (() => state.broken),
        readStagedUpdate: () => {
            readCalls += 1;
            const r = reads[Math.min(readIndex, reads.length - 1)];
            readIndex += 1;
            if (r === "hang") return new Promise(() => { });
            return r instanceof Error ? Promise.reject(r) : Promise.resolve(r ?? null);
        },
        onUpdateStaged: (version, why) => { prompts.push([version, why]); },
        onQuiet: version => { quiet.push(version); },
        intervalMs: 1000,
        setInterval: fn => { intervalFn = fn as () => void; return 1; },
        clearInterval: () => { cleared += 1; intervalFn = null; }
    };
    const watch = createUpdateWatch(deps);
    return {
        watch, state, prompts, quiet,
        tick: async () => { intervalFn?.(); await flush(); },
        get cleared() { return cleared; },
        get armed() { return intervalFn !== null; },
        get readCalls() { return readCalls; }
    };
}

async function flush() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("createUpdateWatch", () => {
    it("a normal release staged: no notice, ever; still watching; one quiet log line", async () => {
        const h = harness([staged()]);
        h.watch.start();
        await flush();
        for (let i = 0; i < 5; i++) await h.tick();
        expect(h.prompts).toEqual([]);
        expect(h.armed).toBe(true);
        expect(h.quiet).toEqual(["0.2.23"]);
    });

    it("the same build staged twice: still one quiet line, no notice", async () => {
        const h = harness([staged(), staged(), staged()]);
        h.watch.start();
        await flush();
        await h.tick();
        await h.tick();
        expect(h.quiet).toEqual(["0.2.23"]);
        expect(h.prompts).toEqual([]);
    });

    it("a Canary fix on Canary: one notice with the version, then the watch stops", async () => {
        const h = harness([staged({ restartFor: { canary: "0.2.23" } })]);
        h.state.channel = "canary";
        h.watch.start();
        await flush();
        expect(h.prompts).toEqual([["0.2.23", "restart-channel"]]);
        expect(h.cleared).toBe(1);
        expect(h.armed).toBe(false);
        await h.tick();
        expect(h.prompts).toHaveLength(1);
    });

    it("a Canary fix on Stable: quiet", async () => {
        const h = harness([staged({ restartFor: { canary: "0.2.23" } })]);
        h.watch.start();
        await flush();
        await h.tick();
        expect(h.prompts).toEqual([]);
    });

    it("quiet first, then patch health finds a break: the next check prompts (the net)", async () => {
        const h = harness([staged()]);
        h.watch.start();
        await flush();
        expect(h.prompts).toEqual([]);
        h.state.broken = true;
        await h.tick();
        expect(h.prompts).toEqual([["0.2.23", "restart-broken"]]);
    });

    it("quiet first, then a later build that needs the restart arrives: prompts", async () => {
        const h = harness([staged(), staged({ buildId: NEWEST, version: "0.2.24", restartFor: { canary: "0.2.23" } })]);
        h.state.channel = "canary";
        h.watch.start();
        await flush();
        expect(h.prompts).toEqual([]);
        await h.tick();
        expect(h.prompts).toEqual([["0.2.24", "restart-channel"]]);
    });

    it("broken but nothing new staged: no notice (a restart would load the same build)", async () => {
        const h = harness([staged({ buildId: RUNNING })]);
        h.state.broken = true;
        h.watch.start();
        await flush();
        await h.tick();
        expect(h.prompts).toEqual([]);
    });

    it("a failed read is nothing new, and the watch keeps going", async () => {
        const h = harness([new Error("EACCES"), staged({ restartFor: { stable: "0.2.23" } })]);
        h.watch.start();
        await flush();
        expect(h.prompts).toEqual([]);
        expect(h.armed).toBe(true);
        await h.tick();
        expect(h.prompts).toEqual([["0.2.23", "restart-channel"]]);
    });

    it("a read that never answers does not pile up reads", async () => {
        const h = harness(["hang"]);
        h.watch.start();
        await flush();
        await h.tick();
        await h.tick();
        expect(h.readCalls).toBe(1);
        expect(h.prompts).toEqual([]);
    });

    it("isBroken or channel throwing reads as not broken / unknown channel", async () => {
        const h = harness([staged({ restartFor: { canary: "0.2.23" } })], {
            broken: () => { throw new Error("x"); },
            channel: () => { throw new Error("y"); }
        });
        h.watch.start();
        await flush();
        expect(h.prompts).toEqual([]);
    });

    it("an unknown channel follows the Stable entry", async () => {
        const h = harness([staged({ restartFor: { stable: "0.2.23" } })]);
        h.state.channel = "other";
        h.watch.start();
        await flush();
        expect(h.prompts).toEqual([["0.2.23", "restart-channel"]]);
    });

    it("stop() disarms; a read that answers after stop shows nothing", async () => {
        let answer: (v: StagedUpdate) => void = () => { };
        const deps = harness([]);
        const h2Prompts: unknown[] = [];
        const w = createUpdateWatch({
            runningBuildId: RUNNING, runningVersion: V, channel: () => "stable", isBroken: () => true,
            readStagedUpdate: () => new Promise(r => { answer = r; }),
            onUpdateStaged: v => { h2Prompts.push(v); },
            intervalMs: 1000, setInterval: () => 1, clearInterval: () => { }
        });
        w.start();
        await flush();
        w.stop();
        answer(staged());
        await flush();
        expect(h2Prompts).toEqual([]);
        expect(deps.prompts).toEqual([]);
    });
});

describe("createBreakProbe", () => {
    it("a crash-guard catch is broken at once, no scan", () => {
        let scans = 0;
        const p = createBreakProbe({ scan: async () => { scans += 1; return 0; }, guardCatches: () => 1 });
        p.arm(true);
        expect(p.broken()).toBe(true);
        expect(scans).toBe(0);
    });

    it("patch health's own scan is the answer", () => {
        let scans = 0;
        const p = createBreakProbe({ scan: async () => { scans += 1; return 0; }, guardCatches: () => 0 });
        p.record(2);
        expect(p.broken()).toBe(true);
        p.record(0);
        expect(p.broken()).toBe(false);
        expect(scans).toBe(0);
    });

    it("never scans before patch health's moment (not armed)", () => {
        let scans = 0;
        const p = createBreakProbe({ scan: async () => { scans += 1; return 3; }, guardCatches: () => 0 });
        expect(p.broken()).toBe(false);
        expect(p.broken()).toBe(false);
        expect(scans).toBe(0);
    });

    it("armed with no answer (a day already checked): scans once, with messagesSeen, and uses it", async () => {
        const seen: boolean[] = [];
        const p = createBreakProbe({ scan: async s => { seen.push(s); return 1; }, guardCatches: () => 0 });
        p.arm(true);
        expect(p.broken()).toBe(false);
        expect(p.broken()).toBe(false);
        await flush();
        expect(p.broken()).toBe(true);
        expect(seen).toEqual([true]);
    });

    it("a scan that rejects or throws is not broken, and is not retried", async () => {
        let scans = 0;
        const p = createBreakProbe({ scan: () => { scans += 1; return Promise.reject(new Error("x")); }, guardCatches: () => { throw new Error("g"); } });
        p.arm(false);
        p.broken();
        await flush();
        expect(p.broken()).toBe(false);
        expect(scans).toBe(1);
        const q = createBreakProbe({ scan: () => { throw new Error("sync"); }, guardCatches: () => 0 });
        q.arm(true);
        expect(q.broken()).toBe(false);
        expect(q.broken()).toBe(false);
    });
});

describe("releaseNotesUrl", () => {
    it("is the GitHub release page of that version", () => {
        // The list, never one version's page: that one 404s until the version is public.
        expect(releaseNotesUrl("0.2.9")).toBe("https://github.com/subline-page/subline/releases");
        expect(releaseNotesUrl("1.10.0")).toBe("https://github.com/subline-page/subline/releases");
    });

    it("is null for an unknown or malformed version, so no button shows", () => {
        for (const v of [null, undefined, "", "0.2", "v0.2.9", "0.2.9-beta", "0.2.9/../../x", " 0.2.9", "0.2.9\n", 29, {}, "1".repeat(50) + ".0.0"]) {
            expect(releaseNotesUrl(v)).toBeNull();
        }
    });

    it("every URL it makes passes the allow check", () => {
        expect(isReleaseNotesUrl(releaseNotesUrl("0.2.9"))).toBe(true);
    });
});

describe("isReleaseNotesUrl", () => {
    it("allows only https github.com/subline-page/subline release pages", () => {
        expect(isReleaseNotesUrl("https://github.com/subline-page/subline/releases/tag/v0.2.9")).toBe(true);
        expect(isReleaseNotesUrl("https://github.com/subline-page/subline/releases")).toBe(true);
        expect(isReleaseNotesUrl("https://github.com/subline-page/subline/releasesx")).toBe(false);
        for (const u of [
            "http://github.com/subline-page/subline/releases/tag/v0.2.9",
            "https://github.com.evil.example/subline-page/subline/releases/tag/v0.2.9",
            "https://evil.example/?https://github.com/subline-page/subline/releases/tag/v0.2.9",
            "https://github.com/subline-page/vctranslate/releases/tag/v0.2.9",
            "https://github.com/subline-page/subline-evil/releases/tag/v0.2.9",
            "https://user@github.com/subline-page/subline/releases/tag/v0.2.9",
            "https://github.com:8443/subline-page/subline/releases/tag/v0.2.9",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
            null,
            42
        ]) {
            expect(isReleaseNotesUrl(u)).toBe(false);
        }
    });
});

