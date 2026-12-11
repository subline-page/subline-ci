/**
 * helperUpgrade.ts: an old computer's helper becomes a guard
 * (docs/guard-cases.md cases 20, 23, 26-30, 33). Every outside effect is a
 * fake port; the flow is real.
 */
import { describe, expect, it } from "vitest";

import {
    decideMac, decideWin, emptyUpgradeMemory, feedAppFor, GUARD_COPY_RECORD, inBackoff, parseUpgradeMemory, plistFor, plistProgram, retryDelayMs,
    RETRY_MAX_MS, runHelperUpgradeWith, taskCommand, type AppDownload, type RunResult, type UpgradePorts
} from "../helperUpgrade";

const HOME = "/Users/u";
const PRODUCT = `${HOME}/Library/Application Support/Subline`;
const COPY = `${PRODUCT}/guard/Subline.app`;
const APPS = "/Applications/Subline.app";
const PLIST = `${HOME}/Library/LaunchAgents/com.subline.helper.plist`;
const NOW = Date.UTC(2026, 11, 5, 12);
const SHA = "a".repeat(64);
const info = (v: string) => `<plist><dict><key>CFBundleShortVersionString</key>\n<string>${v}</string></dict></plist>`;
const feed = (version = "0.2.15") => JSON.stringify({
    product: "subline", buildId: "abcdef12", pluginVersion: "0.2.15",
    app: {
        version,
        mac: { arm64: { name: `Subline-${version}-arm64.dmg`, url: `https://github.com/subline-page/subline/releases/download/v${version}/Subline-${version}-arm64.dmg`, bytes: 1000, sha256: SHA } },
        win: { x64: { name: `Subline-Setup-${version}.exe`, url: `https://github.com/subline-page/subline/releases/download/v${version}/Subline-Setup-${version}.exe`, bytes: 1000, sha256: SHA } }
    }
});
const oldPlist = plistFor(`${APPS}/Contents/MacOS/Subline`, null).replace("<key>ProcessType</key>", "<key>WatchPaths</key>\n    <array>\n        <string>/Applications/Discord.app/Contents/Resources/app.asar</string>\n    </array>\n    <key>ProcessType</key>");

interface World {
    files: Map<string, string>;
    calls: string[];
    logs: string[];
    helperState: "running" | "waiting";
    loaded: string | null;
    feedText: string | null;
    downloadFails: string | null;
    team: string;
    selfCheck: boolean;
    bootstrapFails: boolean;
    clock: number;
    platform: NodeJS.Platform;
    winVersion: string | null;
}

function app(w: World, path: string, version: string) {
    w.files.set(`${path}/Contents/MacOS/Subline`, "bin");
    w.files.set(`${path}/Contents/Info.plist`, info(version));
}

function world(o: Partial<World> = {}): World {
    const w: World = {
        files: new Map(), calls: [], logs: [], helperState: "waiting", loaded: null, feedText: feed(), downloadFails: null, team: "L6X42YFVTT",
        selfCheck: true, bootstrapFails: false, clock: NOW, platform: "darwin", winVersion: null, ...o
    };
    w.files.set(`${PRODUCT}/mod/subline-mod.json`, "{}");
    return w;
}

function ports(w: World): UpgradePorts {
    const under = (p: string) => [...w.files.keys()].filter(k => k === p || k.startsWith(`${p}/`));
    return {
        platform: w.platform, arch: "arm64", uid: 501, home: HOME, productDir: PRODUCT,
        now: () => w.clock,
        exists: p => under(p).length > 0,
        readText: p => w.files.get(p) ?? null,
        writeAtomic: (p, t) => { w.files.set(p, t); return true; },
        rename: (a, b) => {
            const list = under(a);
            if (list.length === 0) return false;
            for (const k of list) { w.files.set(b + k.slice(a.length), w.files.get(k)!); w.files.delete(k); }
            return true;
        },
        remove: p => { for (const k of under(p)) w.files.delete(k); },
        mkdirp: () => true,
        createExclusive: (p, t) => { if (w.files.has(p)) return false; w.files.set(p, t); return true; },
        mtimeOf: p => (w.files.has(p) ? Number(w.files.get(p)) : null),
        run: async (file: string, args: string[]): Promise<RunResult> => {
            w.calls.push([file.split("/").pop(), ...args.slice(0, 2)].join(" "));
            const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
            if (file.endsWith("launchctl")) {
                if (args[0] === "print") return w.loaded === null ? { code: 113, stdout: "", stderr: "not found" } : ok(`state = ${w.helperState}\nprogram = ${w.loaded}\n`);
                if (args[0] === "bootout") { w.loaded = null; return ok(); }
                if (args[0] === "bootstrap") {
                    if (w.bootstrapFails) return { code: 5, stdout: "", stderr: "Input/output error" };
                    w.loaded = plistProgram(w.files.get(args[2]!) ?? null);
                    return ok();
                }
            }
            if (file.endsWith("hdiutil") && args[0] === "attach") { app(w, `${args[5]}/Subline.app`, "0.2.15"); return ok(); }
            if (file.endsWith("hdiutil")) return ok();
            if (file.endsWith("ditto")) {
                for (const [k, v] of [...w.files]) if (k.startsWith(`${args[0]}/`)) w.files.set(args[1] + k.slice(args[0]!.length), v);
                return ok();
            }
            if (file.endsWith("codesign") && args[0] === "--display") return { code: 0, stdout: "", stderr: `Identifier=com.subline.installer\nTeamIdentifier=${w.team}\n` };
            if (file.endsWith("codesign")) return ok();
            if (file.endsWith("spctl")) return { code: 0, stdout: "", stderr: "accepted\nsource=Notarized Developer ID\n" };
            if (file.endsWith("/Contents/MacOS/Subline")) {
                const out = args[0]!.split("=")[1]!;
                if (w.selfCheck) w.files.set(out, JSON.stringify({ version: "0.2.15" }));
                return ok();
            }
            if (file === "schtasks") return ok("<Task><Actions><Exec><Command>C:\\Users\\u\\AppData\\Local\\Programs\\Subline\\Subline.exe</Command><Arguments>--helper</Arguments></Exec></Actions></Task>");
            if (file === "powershell.exe") return ok("0\r\n");
            return { code: 1, stdout: "", stderr: "unknown" };
        },
        fetchText: async () => w.feedText,
        download: async (_d: AppDownload, dest: string) => { w.calls.push("download"); if (w.downloadFails) return w.downloadFails; w.files.set(dest, "dmg"); return null; },
        installedAppVersion: () => w.winVersion,
        log: e => { w.logs.push(e); }
    };
}

/** An old 0.2.13 Mac: /Applications/Subline.app registered. */
function oldMac(o: Partial<World> = {}) {
    const w = world(o);
    app(w, APPS, "0.2.13");
    w.files.set(PLIST, oldPlist);
    w.loaded = `${APPS}/Contents/MacOS/Subline`;
    return w;
}

describe("the decision (pure)", () => {
    const base = { program: `${APPS}/Contents/MacOS/Subline`, copyApp: COPY, copyVersion: null, userApp: APPS, userVersion: "0.2.13", registeredVersion: "0.2.13" };
    const m = emptyUpgradeMemory();
    it("an old registered app gets the copy; a current one is left alone", () => {
        expect(decideMac(base, m, NOW)).toEqual({ act: "install-copy" });
        expect(decideMac({ ...base, registeredVersion: "0.2.15", userVersion: "0.2.15" }, m, NOW)).toEqual({ act: "none", why: "current" });
        expect(decideMac({ ...base, registeredVersion: "0.2.16" }, m, NOW)).toEqual({ act: "none", why: "current" });
    });
    it("case 20: the user's Subline.app is gone (the Trash): nothing, ever", () => {
        expect(decideMac({ ...base, userApp: null, userVersion: null, copyVersion: "0.2.15" }, m, NOW)).toEqual({ act: "none", why: "no-app" });
    });
    it("case 28: the user opened the old app (it took the LaunchAgent back): back to the existing copy, no download", () => {
        expect(decideMac({ ...base, copyVersion: "0.2.15" }, m, NOW)).toEqual({ act: "register", app: COPY, why: "back-to-copy" });
    });
    it("case 23: the LaunchAgent was deleted and the user's app is a guard: register it again", () => {
        expect(decideMac({ ...base, program: null, registeredVersion: null, userVersion: "0.2.15" }, m, NOW)).toEqual({ act: "register", app: APPS, why: "registration-missing" });
    });
    it("already on the copy: nothing", () => {
        expect(decideMac({ ...base, program: `${COPY}/Contents/MacOS/Subline`, copyVersion: "0.2.15" }, m, NOW)).toEqual({ act: "none", why: "on-copy" });
    });
    it("backoff: 30 min doubling to 12 h; a wait the clock put days ahead is over", () => {
        expect(retryDelayMs(1)).toBe(30 * 60_000);
        expect(retryDelayMs(2)).toBe(60 * 60_000);
        expect(retryDelayMs(20)).toBe(RETRY_MAX_MS);
        expect(decideMac(base, { ...m, nextTryAt: NOW + 60_000 }, NOW)).toEqual({ act: "none", why: "backoff" });
        expect(inBackoff({ ...m, nextTryAt: NOW + 30 * 24 * 3_600_000 }, NOW)).toBe(false);
    });
    it("Windows: current, waiting on the hand-off, then the result", () => {
        expect(decideWin("0.2.15", m, NOW)).toEqual({ act: "none", why: "current" });
        expect(decideWin(null, m, NOW)).toEqual({ act: "install" });
        const h = { ...m, handedOffTo: "0.2.15", handedOffAt: NOW };
        expect(decideWin("0.2.13", h, NOW + 60_000)).toEqual({ act: "none", why: "waiting" });
        expect(decideWin("0.2.13", h, NOW + 2 * 3_600_000)).toEqual({ act: "collect" });
    });
    it("reads only a real feed app on a Subline release host", () => {
        expect(feedAppFor(feed(), "darwin", "arm64")?.version).toBe("0.2.15");
        expect(feedAppFor(feed(), "darwin", "x64")).toBeNull();
        expect(feedAppFor(feed().replace(/github\.com/g, "evil.example"), "darwin", "arm64")).toBeNull();
        expect(feedAppFor(JSON.stringify({ product: "subline" }), "darwin", "arm64")).toBeNull();
        expect(feedAppFor("{", "win32", "x64")).toBeNull();
        expect(parseUpgradeMemory("junk")).toEqual(emptyUpgradeMemory());
    });
    it("the plist keeps everything but the program path", () => {
        const next = plistFor(`${COPY}/Contents/MacOS/Subline`, oldPlist);
        expect(plistProgram(next)).toBe(`${COPY}/Contents/MacOS/Subline`);
        expect(next).toContain("app.asar");
        expect(next.replace(COPY, APPS)).toBe(oldPlist);
        expect(plistProgram(plistFor("/A & B/Subline.app/Contents/MacOS/Subline", null))).toBe("/A & B/Subline.app/Contents/MacOS/Subline");
    });
    it("reads the Windows helper task's Subline.exe, nothing else", () => {
        expect(taskCommand("<Command>\"C:\\x\\Subline.exe\"</Command>")).toBe("C:\\x\\Subline.exe");
        expect(taskCommand("<Command>C:\\x\\evil.exe</Command>")).toBeNull();
    });
});

describe("an old Mac, end to end (case 26)", () => {
    it("gets a checked copy in Subline's folder, the LaunchAgent points at it, /Applications is never written", async () => {
        const w = oldMac();
        const before = w.files.get(`${APPS}/Contents/Info.plist`);
        expect(await runHelperUpgradeWith(ports(w))).toBe("copy-installed");
        expect(w.files.get(`${COPY}/Contents/Info.plist`)).toBe(info("0.2.15"));
        expect(plistProgram(w.files.get(PLIST)!)).toBe(`${COPY}/Contents/MacOS/Subline`);
        expect(w.loaded).toBe(`${COPY}/Contents/MacOS/Subline`);
        expect(JSON.parse(w.files.get(`${PRODUCT}/${GUARD_COPY_RECORD}`)!)).toMatchObject({ format: 1, installedApp: APPS, version: "0.2.15" });
        expect(w.files.get(`${APPS}/Contents/Info.plist`)).toBe(before);
        expect([...w.files.keys()].some(k => k.includes("guard-staging") || k.endsWith(".lock"))).toBe(false);
        // The next ask: nothing to do.
        w.calls.length = 0;
        expect(await runHelperUpgradeWith(ports(w))).toBe("on-copy");
        expect(w.calls).toEqual([]);
    });

    it("an up-to-date Mac costs one read of three small files: no network, no command", async () => {
        const w = world();
        app(w, APPS, "0.2.15");
        w.files.set(PLIST, oldPlist);
        let fetched = 0;
        const p = ports(w);
        p.fetchText = async () => { fetched++; return feed(); };
        expect(await runHelperUpgradeWith(p)).toBe("current");
        expect(fetched).toBe(0);
        expect(w.calls).toEqual([]);
    });

    it("never while the helper runs (bootout would stop a repair midway)", async () => {
        const w = oldMac({ helperState: "running" });
        expect(await runHelperUpgradeWith(ports(w))).toBe("helper-running");
        expect(w.calls.some(c => c === "download")).toBe(false);
        expect(plistProgram(w.files.get(PLIST)!)).toBe(`${APPS}/Contents/MacOS/Subline`);
    });

    it.each([
        ["a download with the wrong SHA-256", { downloadFails: "wrong-sha256" }, "download:wrong-sha256"],
        ["another team's signature", { team: "EVILTEAM00" }, "team:EVILTEAM00"],
        ["an app that does not start", { selfCheck: false }, "self-check-failed"]
    ] as const)("case 29: %s: no copy, the old helper stays registered, retried after the backoff", async (_name, o, why) => {
        const w = oldMac(o as Partial<World>);
        expect(await runHelperUpgradeWith(ports(w))).toBe("failed");
        expect(w.files.has(`${COPY}/Contents/MacOS/Subline`)).toBe(false);
        expect(plistProgram(w.files.get(PLIST)!)).toBe(`${APPS}/Contents/MacOS/Subline`);
        expect(w.loaded).toBe(`${APPS}/Contents/MacOS/Subline`);
        expect(parseUpgradeMemory(w.files.get(`${PRODUCT}/helper-upgrade.json`)!)).toMatchObject({ failures: 1, lastError: why });
        expect(await runHelperUpgradeWith(ports(w))).toBe("backoff");
    });

    it("case 27: launchctl refuses the new registration: the OLD plist goes back and is loaded (never no helper)", async () => {
        const w = oldMac();
        const p = ports(w);
        const real = p.run;
        let boots = 0;
        p.run = async (file, args, ms) => {
            if (file.endsWith("launchctl") && args[0] === "bootstrap" && boots++ === 0) return { code: 5, stdout: "", stderr: "Input/output error" };
            return real(file, args, ms);
        };
        expect(await runHelperUpgradeWith(p)).toBe("failed");
        expect(w.files.get(PLIST)).toBe(oldPlist);
        expect(w.loaded).toBe(`${APPS}/Contents/MacOS/Subline`);
    });

    it("case 28: the user opened the old app again: back to the copy without a download", async () => {
        const w = oldMac();
        await runHelperUpgradeWith(ports(w));
        w.files.set(PLIST, oldPlist);
        w.loaded = `${APPS}/Contents/MacOS/Subline`;
        w.calls.length = 0;
        expect(await runHelperUpgradeWith(ports(w))).toBe("registered");
        expect(w.calls).not.toContain("download");
        expect(w.loaded).toBe(`${COPY}/Contents/MacOS/Subline`);
    });

    it("case 20: Subline.app in the Trash: nothing is downloaded or registered", async () => {
        const w = world();
        w.files.set(PLIST, oldPlist);
        expect(await runHelperUpgradeWith(ports(w))).toBe("no-app");
        expect(w.calls).toEqual([]);
    });

    it("case 23: the LaunchAgent deleted by a cleaner, app is 0.2.15: registered again", async () => {
        const w = world();
        app(w, APPS, "0.2.15");
        expect(await runHelperUpgradeWith(ports(w))).toBe("registered");
        expect(plistProgram(w.files.get(PLIST)!)).toBe(`${APPS}/Contents/MacOS/Subline`);
        expect(w.loaded).toBe(`${APPS}/Contents/MacOS/Subline`);
    });

    it("a hand-built Discord (no Subline mod folder) is never touched", async () => {
        const w = oldMac();
        w.files.delete(`${PRODUCT}/mod/subline-mod.json`);
        expect(await runHelperUpgradeWith(ports(w))).toBe("not-managed");
        expect(w.calls).toEqual([]);
    });

    it("two Discords at once: the second waits for the first (lock)", async () => {
        const w = oldMac();
        const a = runHelperUpgradeWith(ports(w));
        const b = runHelperUpgradeWith(ports(w));
        expect((await Promise.all([a, b])).sort()).toEqual(["copy-installed", "locked"]);
    });

    it("no feed app yet (the live feed before 0.2.15): nothing, no failure counted", async () => {
        const w = oldMac({ feedText: JSON.stringify({ product: "subline" }) });
        expect(await runHelperUpgradeWith(ports(w))).toBe("no-feed-app");
        expect(w.files.has(`${PRODUCT}/helper-upgrade.json`)).toBe(false);
    });

    it("never throws: a port that throws is a failed check", async () => {
        const w = oldMac();
        const p = ports(w);
        p.readText = () => { throw new Error("EIO"); };
        expect(await runHelperUpgradeWith(p)).toBe("failed");
    });
});

describe("an old Windows PC (case 33)", () => {
    it("hands the feed's installer to a hidden script outside Discord, then reads its result", async () => {
        const w = world({ platform: "win32", winVersion: "0.2.13" });
        const p = ports(w);
        p.productDir = PRODUCT;
        expect(await runHelperUpgradeWith(p)).toBe("handed-off");
        const script = [...w.files].find(([k]) => k.endsWith("upgrade.ps1"))![1];
        expect(script).toContain("$installDir = 'C:\\Users\\u\\AppData\\Local\\Programs\\Subline'");
        expect(script).toContain("-ArgumentList '/S'");
        expect(w.calls.some(c => c.startsWith("powershell.exe"))).toBe(true);
        // Still running: waits.
        w.clock += 10 * 60_000;
        expect(await runHelperUpgradeWith(p)).toBe("waiting");
        // The new app wrote its version: done.
        w.winVersion = "0.2.15";
        expect(await runHelperUpgradeWith(p)).toBe("installed");
    });

    it("a failed install (the script restored the backup): counted, retried after the backoff", async () => {
        const w = world({ platform: "win32", winVersion: "0.2.13" });
        const p = ports(w);
        await runHelperUpgradeWith(p);
        w.files.set(`${PRODUCT}/guard-upgrade/result.json`, JSON.stringify({ ok: false, reason: "installer failed;restored;task-ok" }));
        w.clock += 2 * 3_600_000;
        expect(await runHelperUpgradeWith(p)).toBe("failed");
        expect(await runHelperUpgradeWith(p)).toBe("backoff");
    });
});
