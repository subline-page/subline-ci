import { describe, expect, it } from "vitest";

import { createUpdateWatch, isReleaseNotesUrl, releaseNotesUrl, shouldPromptRestart, type UpdateWatchDeps } from "../updateNotice";

const RUNNING = "76241bd61131b98c";
const NEWER = "aa11bb22cc33dd44";

describe("shouldPromptRestart", () => {
    it("prompts when a different, well-formed build is staged", () => {
        expect(shouldPromptRestart(RUNNING, NEWER)).toBe(true);
    });

    it("does not prompt when the staged build is the one running", () => {
        expect(shouldPromptRestart(RUNNING, RUNNING)).toBe(false);
    });

    it("does not prompt when nothing is staged (null)", () => {
        expect(shouldPromptRestart(RUNNING, null)).toBe(false);
    });
});

/**
 * A watch with hand-controlled time and a scripted disk reader, so each tick is
 * explicit. `tick()` fires the single interval callback the watch registered.
 */
function harness(reads: Array<string | null | Error>) {
    let prompts = 0;
    let intervalFn: (() => void) | null = null;
    let cleared = 0;
    let readIndex = 0;

    const deps: UpdateWatchDeps = {
        runningBuildId: RUNNING,
        readStagedBuildId: () => {
            const r = reads[Math.min(readIndex, reads.length - 1)];
            readIndex += 1;
            return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
        },
        onUpdateStaged: () => { prompts += 1; },
        intervalMs: 1000,
        setInterval: fn => { intervalFn = fn as () => void; return 1; },
        clearInterval: () => { cleared += 1; intervalFn = null; }
    };

    const watch = createUpdateWatch(deps);
    return {
        watch,
        tick: async () => { intervalFn?.(); await flush(); },
        get prompts() { return prompts; },
        get cleared() { return cleared; },
        get armed() { return intervalFn !== null; }
    };
}

// Let the microtask chain inside check() settle.
async function flush() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("createUpdateWatch", () => {
    it("prompts once when a newer build is already staged at load, and stops checking", async () => {
        const h = harness([NEWER]);
        h.watch.start();
        await flush(); // the immediate check on start()

        expect(h.prompts).toBe(1);
        // Nothing more to watch for until the restart it just asked for.
        expect(h.cleared).toBe(1);
        expect(h.armed).toBe(false);
    });

    it("stays silent while the staged build matches, then prompts when it changes", async () => {
        const h = harness([RUNNING, RUNNING, NEWER]);
        h.watch.start();
        await flush();
        expect(h.prompts).toBe(0);
        expect(h.armed).toBe(true);

        await h.tick(); // still the running build
        expect(h.prompts).toBe(0);

        await h.tick(); // now a newer build is staged
        expect(h.prompts).toBe(1);
        expect(h.armed).toBe(false);
    });

    it("never prompts more than once", async () => {
        const h = harness([NEWER]);
        h.watch.start();
        await flush();
        // Even if the timer somehow fired again, the prompt is one-shot.
        await h.tick();
        await h.tick();
        expect(h.prompts).toBe(1);
    });

    it("treats a failed disk read as 'nothing new' and keeps watching", async () => {
        const h = harness([new Error("EACCES"), NEWER]);
        h.watch.start();
        await flush();
        expect(h.prompts).toBe(0);
        expect(h.armed).toBe(true); // a rejection did not stop the watch

        await h.tick();
        expect(h.prompts).toBe(1);
    });

    it("stop() disarms the interval", async () => {
        const h = harness([RUNNING]);
        h.watch.start();
        await flush();
        expect(h.armed).toBe(true);

        h.watch.stop();
        expect(h.armed).toBe(false);
        expect(h.cleared).toBe(1);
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

describe("createUpdateWatch: the staged version", () => {
    function versionHarness(readVersion: (() => Promise<string | null>) | undefined) {
        const shown: Array<string | null> = [];
        let timeoutFn: (() => void) | null = null;
        const deps: UpdateWatchDeps = {
            runningBuildId: RUNNING,
            readStagedBuildId: () => Promise.resolve(NEWER),
            readStagedVersion: readVersion,
            onUpdateStaged: version => { shown.push(version); },
            intervalMs: 1000,
            setInterval: () => 1,
            clearInterval: () => { },
            setTimeout: fn => { timeoutFn = fn; return 2; },
            clearTimeout: () => { timeoutFn = null; }
        };
        return { watch: createUpdateWatch(deps), shown, fireTimeout: () => timeoutFn?.() };
    }

    it("hands the staged version to the notice", async () => {
        const h = versionHarness(() => Promise.resolve("0.2.9"));
        h.watch.start();
        await flush();
        expect(h.shown).toEqual(["0.2.9"]);
    });

    it("a version read that fails still shows the notice, without a version", async () => {
        const h = versionHarness(() => Promise.reject(new Error("EACCES")));
        h.watch.start();
        await flush();
        expect(h.shown).toEqual([null]);
    });

    it("a version read that throws at once still shows the notice", async () => {
        const h = versionHarness(() => { throw new Error("no such helper"); });
        h.watch.start();
        await flush();
        expect(h.shown).toEqual([null]);
    });

    it("no version reader (older wiring) still shows the notice", async () => {
        const h = versionHarness(undefined);
        h.watch.start();
        await flush();
        expect(h.shown).toEqual([null]);
    });

    it("a version read that never answers does not hold the notice back", async () => {
        const h = versionHarness(() => new Promise(() => { }));
        h.watch.start();
        await flush();
        expect(h.shown).toEqual([]);
        h.fireTimeout();
        await flush();
        expect(h.shown).toEqual([null]);
    });

    it("stop() while the version is read: no notice after the plugin stopped", async () => {
        let answer: (v: string) => void = () => { };
        const h = versionHarness(() => new Promise(r => { answer = r; }));
        h.watch.start();
        await flush();
        h.watch.stop();
        answer("0.2.9");
        await flush();
        expect(h.shown).toEqual([]);
    });
});
