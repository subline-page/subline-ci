/**
 * Discord's macOS launcher layout (Stable 0.0.424, 2026-11-26).
 *
 * Mirrors what the owner's Mac showed that day: /Applications/Discord.app
 * holding only launcher.conf (no app.asar), and the real app at
 * ~/Library/Application Support/discord/app-0.0.424/Discord.app, picked by
 * install-state/app.toml (`next = "0.0.424"`). Every fixture is a temp
 * folder; nothing here reads this machine's own Discord.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    findMacHostApps,
    isMacLauncher,
    locateDiscordInstalls,
    locatePatchedResidue,
    locateRemembered,
    readLauncherNext,
    siblingAppInstalls,
    stableIdFor,
    uninstallTargets
} from "../src/patcher/locate.js";
import { patchInstall } from "../src/patcher/patch.js";
import { inspectInstall } from "../src/patcher/state.js";
import { buildOriginalDiscordAsar, makeModBundleFixture } from "./fixture.js";
import { installModBundle } from "../src/app/modInstall.js";

const temps: string[] = [];
function temp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    temps.push(dir);
    return dir;
}
afterEach(() => {
    while (temps.length > 0) {
        const dir = temps.pop()!;
        try { chmodSync(dir, 0o755); } catch { /* gone */ }
        rmSync(dir, { recursive: true, force: true });
    }
});

/** A launcher bundle as Discord 0.0.424 left it in /Applications. */
function makeLauncher(apps: string, appName = "Discord.app", extra: { strayBackup?: boolean } = {}): string {
    const path = join(apps, appName);
    const resources = join(path, "Contents", "Resources");
    mkdirSync(resources, { recursive: true });
    mkdirSync(join(path, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(path, "Contents", "MacOS", "Discord"), "launcher");
    writeFileSync(join(resources, "launcher.conf"), 'channel = "stable"\nexecutable = "Discord"\nrepository = "https://updates.discord.com/"\nversion = "0.1.1"\n');
    if (extra.strayBackup) writeFileSync(join(resources, "_app.asar"), buildOriginalDiscordAsar());
    return path;
}

/** A real app under Application Support, as the updater renames it into place. */
function makeHost(support: string, version: string, opts: { dir?: string; appName?: string; noPlist?: boolean; noAsar?: boolean } = {}): string {
    const branchDir = join(support, opts.dir ?? "discord");
    const path = join(branchDir, `app-${version}`, opts.appName ?? "Discord.app");
    const resources = join(path, "Contents", "Resources");
    mkdirSync(resources, { recursive: true });
    if (!opts.noPlist) writeFileSync(join(path, "Contents", "Info.plist"), "<plist/>");
    if (!opts.noAsar) writeFileSync(join(resources, "app.asar"), buildOriginalDiscordAsar(version));
    writeFileSync(join(resources, "build_info.json"), JSON.stringify({ releaseChannel: "stable", version }));
    return path;
}

function setNext(support: string, version: string, dir = "discord"): void {
    mkdirSync(join(support, dir, "install-state"), { recursive: true });
    writeFileSync(join(support, dir, "install-state", "app.toml"), `next = "${version}"\n`);
}

function locate(apps: string, support: string, extra: Parameters<typeof locateDiscordInstalls>[0] = {}) {
    return locateDiscordInstalls({ platform: "darwin", searchRoots: [apps], macSupportRoot: support, ...extra });
}

describe("macOS launcher layout: locating the real app", () => {
    it("the launcher leads to the real app; it keeps the launcher as its id and as what to open", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const launcher = makeLauncher(apps);
        const host = makeHost(support, "0.0.424");
        setNext(support, "0.0.424");

        const found = locate(apps, support);
        expect(found.ok).toBe(true);
        if (!found.ok) return;
        expect(found.value).toHaveLength(1);
        const install = found.value[0]!;
        expect(install.rootPath).toBe(host);
        expect(install.asarPath).toBe(join(host, "Contents", "Resources", "app.asar"));
        // The id older Subline versions remembered: no migration needed.
        expect(install.stableId).toBe(launcher);
        expect(install.launchPath).toBe(launcher);
        expect(install.branch).toBe("stable");
    });

    it("several versions: the RUNNING one (the oldest) is chosen, never the waiting one, whatever app.toml says", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps);
        const older = makeHost(support, "0.0.424");
        const newer = makeHost(support, "0.0.425");
        const ignored: { path: string; operation: string; code: string }[] = [];
        for (const next of ["0.0.424", "0.0.425", null]) {
            if (next === null) rmSync(join(support, "discord", "install-state"), { recursive: true, force: true });
            else setNext(support, next);
            const found = locate(apps, support, { onIgnoredError: d => ignored.push(d) });
            expect(found.ok && found.value[0]!.rootPath).toBe(older);
        }
        expect(ignored).toContainEqual({ path: join(support, "discord"), operation: "several-apps", code: "app-0.0.424,app-0.0.425" });

        // Discord removes the old one once the new one has started.
        rmSync(join(support, "discord", "app-0.0.424"), { recursive: true });
        const after = locate(apps, support);
        expect(after.ok && after.value[0]!.rootPath).toBe(newer);
    });

    it("compares versions as numbers, not text (0.0.1000 is newer than 0.0.999)", () => {
        const support = temp("subline-support-");
        makeHost(support, "0.0.999");
        makeHost(support, "0.0.1000");
        expect(findMacHostApps(join(support, "discord"), "Discord.app").map(p => p.split("/").at(-2))).toEqual(["app-0.0.1000", "app-0.0.999"]);
    });

    it("app.toml naming a version that is not there falls back to the newest whole app", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps);
        const host = makeHost(support, "0.0.424");
        setNext(support, "0.0.430");
        const found = locate(apps, support);
        expect(found.ok && found.value[0]!.rootPath).toBe(host);
    });

    it("mid-update: a staging folder and a half-written app are never chosen", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps);
        const live = makeHost(support, "0.0.424");
        // The updater's staging folder, named as on the owner's Mac.
        mkdirSync(join(support, "discord", ".app-0.0.425.installing", "Discord.app", "Contents", "Resources"), { recursive: true });
        writeFileSync(join(support, "discord", ".app-0.0.425.installing", "Discord.app", "Contents", "Resources", "app.asar"), buildOriginalDiscordAsar());
        // A newer folder with no Info.plist yet, and one with no app.asar yet.
        makeHost(support, "0.0.426", { noPlist: true });
        makeHost(support, "0.0.427", { noAsar: true });
        setNext(support, "0.0.427");
        const found = locate(apps, support);
        expect(found.ok && found.value[0]!.rootPath).toBe(live);
    });

    it("a launcher with no whole real app is not Discord, and says why in the log", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps);
        makeHost(support, "0.0.424", { noAsar: true });
        const ignored: { path: string; operation: string; code: string }[] = [];
        const found = locate(apps, support, { onIgnoredError: detail => ignored.push(detail) });
        expect(found.ok).toBe(false);
        if (found.ok) return;
        expect(found.error.code).toBe("DISCORD_NOT_FOUND");
        expect(ignored).toContainEqual({ path: join(support, "discord"), operation: "launcher-host", code: "NO_WHOLE_APP" });
    });

    it("the old full app in /Applications still wins over leftovers in Application Support", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const full = join(apps, "Discord.app");
        mkdirSync(join(full, "Contents", "Resources"), { recursive: true });
        writeFileSync(join(full, "Contents", "Resources", "app.asar"), buildOriginalDiscordAsar());
        makeHost(support, "0.0.424");
        const found = locate(apps, support);
        expect(found.ok && found.value.map(i => i.rootPath)).toEqual([full]);
        expect(found.ok && found.value[0]!.launchPath).toBeUndefined();
    });

    it("no launcher anywhere we search: the real app is still found, with its branch folder as id", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const host = makeHost(support, "0.0.424");
        const found = locate(apps, support);
        expect(found.ok).toBe(true);
        if (!found.ok) return;
        expect(found.value[0]!.rootPath).toBe(host);
        expect(found.value[0]!.stableId).toBe(join(support, "discord"));
        expect(found.value[0]!.launchPath).toBeUndefined();
    });

    it("a stray _app.asar in the launcher does not make it a full app", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const launcher = makeLauncher(apps, "Discord.app", { strayBackup: true });
        expect(isMacLauncher(launcher)).toBe(true);
        const host = makeHost(support, "0.0.424");
        const found = locate(apps, support);
        expect(found.ok && found.value[0]!.rootPath).toBe(host);
        // And uninstall never "restores" an app.asar into it.
        expect(locatePatchedResidue({ platform: "darwin", searchRoots: [apps], macSupportRoot: support }).map(i => i.rootPath)).not.toContain(launcher);
    });

    it("PTB and Canary use their own folders", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps, "Discord PTB.app");
        const ptb = makeHost(support, "0.0.150", { dir: "discordptb", appName: "Discord PTB.app" });
        makeLauncher(apps, "Discord Canary.app");
        const canary = makeHost(support, "0.0.800", { dir: "discordcanary", appName: "Discord Canary.app" });
        const found = locate(apps, support, { branches: ["stable", "ptb", "canary"] });
        expect(found.ok).toBe(true);
        if (!found.ok) return;
        expect(found.value.map(i => [i.branch, i.rootPath])).toEqual([["ptb", ptb], ["canary", canary]]);
    });

    it("an unreadable Discord folder is reported, never thrown", () => {
        if (process.getuid?.() === 0) return;
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps);
        makeHost(support, "0.0.424");
        chmodSync(join(support, "discord"), 0o000);
        const ignored: { code: string; operation: string }[] = [];
        try {
            const found = locate(apps, support, { onIgnoredError: detail => ignored.push(detail) });
            expect(found.ok).toBe(false);
            expect(ignored.some(d => d.operation === "readdir" && d.code === "EACCES")).toBe(true);
        } finally {
            chmodSync(join(support, "discord"), 0o755);
        }
    });

    it("an app.toml that is not the known shape is ignored and named", () => {
        const support = temp("subline-support-");
        mkdirSync(join(support, "discord", "install-state"), { recursive: true });
        writeFileSync(join(support, "discord", "install-state", "app.toml"), "garbage\x00");
        const ignored: { operation: string; code: string }[] = [];
        expect(readLauncherNext(join(support, "discord"), d => ignored.push(d))).toBeNull();
        expect(ignored).toEqual([{ path: join(support, "discord", "install-state", "app.toml"), operation: "parse", code: "UNRECOGNISED" }]);
        expect(readLauncherNext(join(support, "nothing"), d => ignored.push(d))).toBeNull();
        expect(ignored).toHaveLength(1);
    });

    it("a real app's own id is its branch folder, which survives an update", () => {
        expect(stableIdFor("/Users/x/Library/Application Support/discord/app-0.0.424/Discord.app", "darwin"))
            .toBe("/Users/x/Library/Application Support/discord");
        expect(stableIdFor("/Applications/Discord.app", "darwin")).toBe("/Applications/Discord.app");
    });

    it("searchRoots without macSupportRoot never reads this machine's Application Support", () => {
        const apps = temp("subline-apps-");
        makeLauncher(apps);
        const found = locateDiscordInstalls({ platform: "darwin", searchRoots: [apps] });
        expect(found.ok).toBe(false);
    });
});

describe("macOS launcher layout: remembered installs", () => {
    it("the launcher Subline remembered before the launcher existed finds today's real app", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const launcher = makeLauncher(apps);
        const host = makeHost(support, "0.0.424");
        const skipped: unknown[] = [];
        const found = locateRemembered([{ rootPath: launcher, stableId: launcher, branch: "stable" }], { platform: "darwin", macSupportRoot: support, onSkipped: d => skipped.push(d) });
        expect(found.map(i => [i.rootPath, i.stableId])).toEqual([[host, launcher]]);
        expect(skipped).toEqual([]);
    });

    it("a remembered real app that Discord has since removed leads to the new one", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const launcher = makeLauncher(apps);
        const gone = join(support, "discord", "app-0.0.423", "Discord.app");
        const host = makeHost(support, "0.0.424");
        const found = locateRemembered([{ rootPath: gone, stableId: launcher, branch: "stable" }], { platform: "darwin", macSupportRoot: support });
        expect(found.map(i => i.rootPath)).toEqual([host]);
    });

    it("a picked Discord support folder leads to its real app", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const host = makeHost(support, "0.0.424");
        const found = locate(apps, support, { explicitPaths: [join(support, "discord")] });
        expect(found.ok && found.value[0]!.rootPath).toBe(host);
    });
});

describe("macOS launcher layout: patching and uninstall", () => {
    it("patches the real app, never the launcher, and uninstall finds every patched version", () => {
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const mod = temp("subline-mod-");
        const shipped = makeModBundleFixture();
        try {
            expect(installModBundle({ sourceDir: shipped.dir, destDir: join(mod, "mod") }).ok).toBe(true);
            const launcher = makeLauncher(apps);
            makeHost(support, "0.0.424");
            setNext(support, "0.0.424");
            const first = locate(apps, support);
            if (!first.ok) throw new Error(first.error.message);
            const patched = patchInstall(first.value[0]!, { modBundleDir: join(mod, "mod"), productVersion: "0.2.14" });
            expect(patched.ok).toBe(true);
            const state = inspectInstall(first.value[0]!, { ownLoaderPaths: [join(mod, "mod", "patcher.js")] });
            expect(state.ok && state.value.kind).toBe("patched-by-us");
            expect(isMacLauncher(launcher)).toBe(true);

            // Discord updates: a second real app appears and WAITS. Not chosen.
            makeHost(support, "0.0.425");
            setNext(support, "0.0.425");
            const waiting = locate(apps, support);
            if (!waiting.ok) throw new Error(waiting.error.message);
            expect(waiting.value[0]!.rootPath).toContain("app-0.0.424");
            // Patched anyway (by an older Subline, Vencord's installer, by
            // hand): uninstall must still find it.
            const second = locateDiscordInstalls({ platform: "darwin", explicitPaths: [join(support, "discord", "app-0.0.425", "Discord.app")], searchRoots: [], macSupportRoot: support });
            if (!second.ok) throw new Error(second.error.message);
            expect(patchInstall(second.value[0]!, { modBundleDir: join(mod, "mod"), productVersion: "0.2.14" }).ok).toBe(true);

            const residue = locatePatchedResidue({ platform: "darwin", searchRoots: [apps], macSupportRoot: support });
            expect(residue.map(i => i.rootPath.split("/").at(-2))).toEqual(["app-0.0.425", "app-0.0.424"]);
            const targets = uninstallTargets({ platform: "darwin", searchRoots: [apps], macSupportRoot: support });
            expect(targets.map(i => i.rootPath.split("/").at(-2)).sort()).toEqual(["app-0.0.424", "app-0.0.425"]);
            // Siblings name the other version (the helper's residue witness).
            expect(siblingAppInstalls(second.value[0]!, "darwin").map(i => i.rootPath.split("/").at(-2))).toEqual(["app-0.0.424"]);
        } finally {
            shipped.cleanup();
        }
    });
});

describe("macOS launcher layout: opening Discord", () => {
    it("opens the launcher, not the real app behind it", async () => {
        const { launchDiscord } = await import("../src/main/ports.js");
        const calls: string[][] = [];
        const exec = async (file: string, args: string[]) => {
            calls.push([file, ...args]);
            return { stdout: "" };
        };
        const install = {
            branch: "stable" as const, rootPath: "/S/discord/app-0.0.424/Discord.app", stableId: "/Applications/Discord.app",
            launchPath: "/Applications/Discord.app", resourcesPath: "/S/discord/app-0.0.424/Discord.app/Contents/Resources",
            asarPath: "x", backupPath: "y", buildInfoPath: "z", fromExplicitPath: false
        };
        expect((await launchDiscord(install, "darwin", exec)).ok).toBe(true);
        const { launchPath: _unused, ...old } = install;
        expect((await launchDiscord(old, "darwin", exec)).ok).toBe(true);
        expect(calls).toEqual([["/usr/bin/open", "-a", "/Applications/Discord.app"], ["/usr/bin/open", "-a", "/S/discord/app-0.0.424/Discord.app"]]);
    });
});

describe("macOS: a newer Discord waiting to start (0.2.15, helper patchWaitingCopies)", () => {
    it("launcher layout: only the whole NEWER copies, oldest first; staging, half-written and older ones never", async () => {
        const { macWaitingHosts } = await import("../src/patcher/locate.js");
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        makeLauncher(apps);
        makeHost(support, "0.0.423");
        makeHost(support, "0.0.424");
        makeHost(support, "0.0.426");
        makeHost(support, "0.0.425");
        makeHost(support, "0.0.427", { noPlist: true });
        mkdirSync(join(support, "discord", ".app-0.0.428.installing", "Discord.app", "Contents", "Resources"), { recursive: true });
        setNext(support, "0.0.424");
        const found = locate(apps, support);
        if (!found.ok) throw new Error(found.error.message);
        const running = found.value[0]!;
        // locate picks the oldest whole one (0.0.423 here): what runs.
        expect(running.rootPath).toContain("app-0.0.423");
        const waiting = macWaitingHosts(running, "darwin", support);
        expect(waiting.map(i => i.rootPath.split("/").at(-2))).toEqual(["app-0.0.424", "app-0.0.425", "app-0.0.426"]);
        expect(waiting.every(i => i.stableId === running.stableId)).toBe(true);
        expect(macWaitingHosts(running, "win32", support)).toEqual([]);
    });

    it("classic full app (Discord 0.0.425 moving it to the launcher layout, run 47250629060): app-<v> newer than its build_info", async () => {
        const { macWaitingHosts } = await import("../src/patcher/locate.js");
        const apps = temp("subline-apps-");
        const support = temp("subline-support-");
        const full = join(apps, "Discord.app");
        mkdirSync(join(full, "Contents", "Resources"), { recursive: true });
        writeFileSync(join(full, "Contents", "Info.plist"), "<plist/>");
        writeFileSync(join(full, "Contents", "Resources", "app.asar"), buildOriginalDiscordAsar("0.0.424"));
        writeFileSync(join(full, "Contents", "Resources", "build_info.json"), JSON.stringify({ releaseChannel: "stable", version: "0.0.424" }));
        makeHost(support, "0.0.424");
        makeHost(support, "0.0.425");
        const install = { branch: "stable" as const, rootPath: full, stableId: full, resourcesPath: join(full, "Contents", "Resources"),
            asarPath: join(full, "Contents", "Resources", "app.asar"), backupPath: join(full, "Contents", "Resources", "_app.asar"),
            buildInfoPath: join(full, "Contents", "Resources", "build_info.json"), fromExplicitPath: false };
        expect(macWaitingHosts(install, "darwin", support).map(i => i.rootPath.split("/").at(-2))).toEqual(["app-0.0.425"]);
        // No readable version: nothing (never guess which one is newer).
        writeFileSync(install.buildInfoPath, "{");
        expect(macWaitingHosts(install, "darwin", support)).toEqual([]);
        // A launcher (no app.asar) is not a running app: nothing.
        rmSync(install.asarPath);
        expect(macWaitingHosts(install, "darwin", support)).toEqual([]);
    });
});
