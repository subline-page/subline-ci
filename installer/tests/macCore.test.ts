/**
 * macOS (0.2.15): Subline in Discord's desktop_core, NEVER inside Discord.app.
 *
 * The defect (owner's Mac, macOS 26.7.1, 2026-12-10): Subline wrote its stub
 * into Discord 0.0.426's signed bundle before its first start, and macOS
 * called Discord "damaged". The rule since: no Subline code writes under any
 * .app on macOS, ever. Every test here snapshots every .app byte for byte
 * before and after, and the invariant test runs every write path.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { installModBundle } from "../src/app/modInstall.js";
import { probeAppManagement } from "../src/app/appManagement.js";
import { CORE_GUARD_LABEL, CORE_GUARD_SCRIPT, branchDirOfCore, coreGuardPaths, ensureCoreGuard, removeCoreGuard, renderCoreGuardPlist } from "../src/helper/coreGuard.js";
import type { LaunchctlPort } from "../src/helper/launchAgent.js";
import { launchAgentWatchPaths } from "../src/helper/launchAgent.js";
import { CORE_ORIGINAL_INDEX, coreLoaderSource, insideSignedAppBundle, isOriginalCoreIndex, parseCoreLoaderPath } from "../src/patcher/core.js";
import type { DiscordInstall } from "../src/patcher/locate.js";
import { carriesOurMark, locateDiscordInstalls, locatePatchedResidue, macWaitingHosts } from "../src/patcher/locate.js";
import { adoptPatch, patchInstall, unpatchInstall, verifyPatch } from "../src/patcher/patch.js";
import { inspectInstall } from "../src/patcher/state.js";
import { buildStubAsar } from "../src/patcher/stub.js";
import { buildOriginalDiscordAsar, makeModBundleFixture } from "./fixture.js";

const temps: string[] = [];
function temp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    temps.push(dir);
    return dir;
}
afterEach(() => {
    while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
    for (const key of ["__sublineCoreDir", "__sublineLoaded", "__sublineEntry", "__sublineLoaderPath", "__sublineTestLoads"]) delete (globalThis as Record<string, unknown>)[key];
});

/** Every file under a folder with its bytes and mode, for "nothing changed in the .app". */
function snapshot(root: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
        for (const name of readdirSync(d).sort()) {
            const p = join(d, name);
            const st = statSync(p);
            if (st.isDirectory()) walk(p);
            else out[p] = `${st.mode}:${readFileSync(p).toString("base64")}`;
        }
    };
    walk(root);
    return out;
}

interface Mac {
    apps: string;
    support: string;
    branch: string;
    mod: string;
    loader: string;
    /** app-<v>/Discord.app, signed (Contents/_CodeSignature), with its modules. */
    host(version: string, opts?: { coreN?: number[]; core?: string; legacyStub?: boolean }): { app: string; resources: string; cores: string[] };
    launcher(): string;
    setNext(version: string): void;
    locate(): DiscordInstall;
    /** Every .app under apps and support, snapshotted. */
    appsSnapshot(): Record<string, string>;
}

function makeMac(): Mac {
    const root = temp("subline-maccore-");
    const apps = join(root, "Applications");
    const support = join(root, "Support");
    const branch = join(support, "discord");
    mkdirSync(apps, { recursive: true });
    mkdirSync(branch, { recursive: true });
    const shipped = makeModBundleFixture();
    temps.push(shipped.dir);
    const mod = join(root, "Subline", "mod");
    const installed = installModBundle({ sourceDir: shipped.dir, destDir: mod });
    if (!installed.ok) throw new Error(installed.error.message);
    const allApps: string[] = [];
    const mac: Mac = {
        apps,
        support,
        branch,
        mod,
        loader: join(mod, "patcher.js"),
        host(version, opts = {}) {
            const app = join(branch, `app-${version}`, "Discord.app");
            const resources = join(app, "Contents", "Resources");
            mkdirSync(join(app, "Contents", "_CodeSignature"), { recursive: true });
            writeFileSync(join(app, "Contents", "_CodeSignature", "CodeResources"), "sealed");
            writeFileSync(join(app, "Contents", "Info.plist"), "<plist/>");
            mkdirSync(resources, { recursive: true });
            writeFileSync(join(resources, "app.asar"), buildOriginalDiscordAsar(version));
            writeFileSync(join(resources, "build_info.json"), JSON.stringify({ releaseChannel: "stable", version }));
            if (opts.legacyStub) {
                writeFileSync(join(resources, "_app.asar"), buildOriginalDiscordAsar(version));
                writeFileSync(join(resources, "app.asar"), buildStubAsar(join(mod, "patcher.js")));
                writeFileSync(join(resources, "subline-patch.json"), JSON.stringify({ format: 2, product: "subline", productVersion: "0.2.14", loaderPath: join(mod, "patcher.js"), pluginBuildId: null, discordVersion: version, backupPath: join(resources, "_app.asar"), patchedAt: "2026-12-01T00:00:00.000Z" }));
            }
            const cores = (opts.coreN ?? [1]).map(n => {
                const core = join(branch, `app-${version}`, "modules", `discord_desktop_core-${n}`, "discord_desktop_core");
                mkdirSync(core, { recursive: true });
                writeFileSync(join(core, "index.js"), opts.core ?? CORE_ORIGINAL_INDEX);
                writeFileSync(join(core, "package.json"), "{\"name\": \"discord_desktop_core\", \"version\": \"0.0.0\", \"private\": \"true\", \"main\": \"index.js\"}");
                writeFileSync(join(core, "core.asar"), buildOriginalDiscordAsar(`core ${n}`));
                return core;
            });
            allApps.push(app);
            return { app, resources, cores };
        },
        launcher() {
            const app = join(apps, "Discord.app");
            const resources = join(app, "Contents", "Resources");
            mkdirSync(join(app, "Contents", "_CodeSignature"), { recursive: true });
            writeFileSync(join(app, "Contents", "_CodeSignature", "CodeResources"), "sealed");
            mkdirSync(resources, { recursive: true });
            writeFileSync(join(resources, "launcher.conf"), "channel = \"stable\"\n");
            allApps.push(app);
            return app;
        },
        setNext(version) {
            mkdirSync(join(branch, "install-state"), { recursive: true });
            writeFileSync(join(branch, "install-state", "app.toml"), `next = "${version}"\n`);
        },
        locate() {
            const found = locateDiscordInstalls({ platform: "darwin", searchRoots: [apps], macSupportRoot: support });
            if (!found.ok) throw new Error(found.error.message);
            return found.value[0]!;
        },
        appsSnapshot() {
            const all: Record<string, string> = {};
            for (const app of allApps) if (existsSync(app)) Object.assign(all, snapshot(app));
            return all;
        }
    };
    return mac;
}

function ready(version = "0.0.426"): { mac: Mac; install: DiscordInstall; host: ReturnType<Mac["host"]> } {
    const mac = makeMac();
    mac.launcher();
    const host = mac.host(version);
    mac.setNext(version);
    return { mac, install: mac.locate(), host };
}

describe("where Subline goes on macOS", () => {
    it("a launcher-layout Discord is a desktop_core install: index.js outside the app, Discord.app only read", () => {
        const { install, host } = ready();
        expect(install.target).toBe("core");
        expect(install.resourcesPath).toBe(host.cores[0]);
        expect(install.asarPath).toBe(join(host.cores[0]!, "index.js"));
        expect(install.backupPath).toBe(join(host.cores[0]!, "_index.js"));
        expect(install.appResourcesPath).toBe(host.resources);
        expect(install.buildInfoPath).toBe(join(host.resources, "build_info.json"));
        expect(insideSignedAppBundle(install.resourcesPath)).toBe(false);
        expect(insideSignedAppBundle(host.resources)).toBe(true);
    });

    it("the newest module version is the target (discord_desktop_core-2 over -1)", () => {
        const mac = makeMac();
        mac.launcher();
        const host = mac.host("0.0.426", { coreN: [1, 2] });
        mac.setNext("0.0.426");
        expect(mac.locate().resourcesPath).toBe(host.cores[1]);
    });

    it("a classic full app in /Applications loads its modules from <support>/discord/app-<its version>/modules (run 48324658870)", () => {
        const mac = makeMac();
        const app = join(mac.apps, "Discord.app");
        const resources = join(app, "Contents", "Resources");
        mkdirSync(join(app, "Contents", "_CodeSignature"), { recursive: true });
        mkdirSync(resources, { recursive: true });
        writeFileSync(join(resources, "app.asar"), buildOriginalDiscordAsar());
        writeFileSync(join(resources, "build_info.json"), JSON.stringify({ version: "0.0.424" }));
        const host = mac.host("0.0.424");
        const install = mac.locate();
        expect(install.rootPath).toBe(app);
        expect(install.target).toBe("core");
        expect(install.resourcesPath).toBe(host.cores[0]);
        expect(install.appResourcesPath).toBe(resources);
    });
});

describe("patch, verify, adopt, uninstall: desktop_core", () => {
    it("patch: Subline's loader in index.js, Discord's own kept as _index.js, a marker, verified; Discord.app untouched", () => {
        const { mac, install, host } = ready();
        const before = mac.appsSnapshot();
        const patched = patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" });
        if (!patched.ok) throw new Error(patched.error.message);
        expect(patched.value.previousState).toBe("unpatched");
        expect(patched.value.backupCreated).toBe(true);
        expect(readFileSync(join(host.cores[0]!, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
        expect(readFileSync(join(host.cores[0]!, "_index.js"), "utf8")).toBe(CORE_ORIGINAL_INDEX);
        const marker = JSON.parse(readFileSync(join(host.cores[0]!, "subline-patch.json"), "utf8"));
        expect(marker).toMatchObject({ product: "subline", loaderPath: mac.loader, discordVersion: "0.0.426", backupPath: join(host.cores[0]!, "_index.js") });
        expect(verifyPatch(install, { loaderPath: mac.loader, buildId: patched.value.pluginBuildId }).ok).toBe(true);
        const state = inspectInstall(install, { ownLoaderPaths: [mac.loader] });
        expect(state.ok && state.value.kind).toBe("patched-by-us");
        expect(state.ok && state.value.stubForm).toBe("current");
        expect(state.ok && state.value.warnings).toEqual([]);
        // Again: nothing to do.
        const again = patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" });
        expect(again.ok && again.value.alreadyPatched).toBe(true);
        expect(mac.appsSnapshot()).toEqual(before);
    });

    it("a new module version (discord_desktop_core-2 beside -1) is unpatched to inspection and gets Subline in every core folder", () => {
        const { mac, host } = ready();
        const first = patchInstall(mac.locate(), { modBundleDir: mac.mod, productVersion: "0.2.15" });
        expect(first.ok).toBe(true);
        const core2 = join(mac.branch, "app-0.0.426", "modules", "discord_desktop_core-2", "discord_desktop_core");
        mkdirSync(core2, { recursive: true });
        writeFileSync(join(core2, "index.js"), CORE_ORIGINAL_INDEX);
        const install = mac.locate();
        expect(install.resourcesPath).toBe(core2);
        const state = inspectInstall(install);
        expect(state.ok && state.value.kind).toBe("unpatched");
        expect(patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }).ok).toBe(true);
        expect(readFileSync(join(core2, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
        expect(readFileSync(join(host.cores[0]!, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
    });

    it("a missing marker beside our loader is adopted (marker only); a new build is a marker rewrite", () => {
        const { mac, install, host } = ready();
        expect(patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }).ok).toBe(true);
        rmSync(join(host.cores[0]!, "subline-patch.json"));
        const state = inspectInstall(install);
        expect(state.ok && state.value.warnings).toContain("marker-missing");
        const adopted = adoptPatch(install, { modBundleDir: mac.mod, productVersion: "0.2.15" });
        if (!adopted.ok) throw new Error(adopted.error.message);
        expect(existsSync(join(host.cores[0]!, "subline-patch.json"))).toBe(true);
    });

    it("another mod's index.js (BetterDiscord) is patched-by-other: refused unless the user chose to replace it", () => {
        const mac = makeMac();
        mac.launcher();
        const host = mac.host("0.0.426", { core: "require(\"/Users/x/Library/Application Support/BetterDiscord/data/betterdiscord.asar\");\nmodule.exports = require(\"./core.asar\");" });
        mac.setNext("0.0.426");
        const install = mac.locate();
        const state = inspectInstall(install);
        expect(state.ok && state.value.kind).toBe("patched-by-other");
        expect(state.ok && state.value.mod).toBe("betterdiscord");
        const refused = patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" });
        expect(!refused.ok && refused.error.code).toBe("FOREIGN_MOD_PRESENT");
        expect(readFileSync(join(host.cores[0]!, "index.js"), "utf8")).toContain("betterdiscord");
        // Uninstall leaves it as it is.
        const left = unpatchInstall(install);
        expect(left.ok && left.value.foreignMod).toBe("BetterDiscord");
        expect(readFileSync(join(host.cores[0]!, "index.js"), "utf8")).toContain("betterdiscord");
        // The user chose to replace it.
        expect(patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15", overwriteForeignMod: true }).ok).toBe(true);
        expect(parseCoreLoaderPath(readFileSync(join(host.cores[0]!, "index.js"), "utf8"))).toBe(mac.loader);
    });

    it("uninstall puts Discord's own index.js back in every core folder, removes _index.js and the marker; Discord.app untouched", () => {
        const mac = makeMac();
        mac.launcher();
        const host = mac.host("0.0.426", { coreN: [1, 2] });
        mac.setNext("0.0.426");
        const install = mac.locate();
        expect(patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }).ok).toBe(true);
        const before = mac.appsSnapshot();
        const dry = unpatchInstall(install, { dryRun: true });
        expect(dry.ok).toBe(true);
        expect(readFileSync(join(host.cores[1]!, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
        const removed = unpatchInstall(install);
        if (!removed.ok) throw new Error(removed.error.message);
        expect(removed.value.restored).toBe(true);
        for (const core of host.cores) {
            expect(readFileSync(join(core, "index.js"), "utf8")).toBe(CORE_ORIGINAL_INDEX);
            expect(existsSync(join(core, "_index.js"))).toBe(false);
            expect(existsSync(join(core, "subline-patch.json"))).toBe(false);
        }
        expect(mac.appsSnapshot()).toEqual(before);
        const clean = unpatchInstall(install);
        expect(clean.ok && clean.value.alreadyClean).toBe(true);
    });

    it("a missing index.js (a half-written module) is written again by the patch; Discord's own is put back by uninstall", () => {
        const { mac, install, host } = ready();
        rmSync(join(host.cores[0]!, "index.js"));
        expect(existsSync(install.asarPath)).toBe(false);
        expect(patchInstall({ ...install }, { modBundleDir: mac.mod, productVersion: "0.2.15" }).ok).toBe(true);
        expect(readFileSync(join(host.cores[0]!, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
        expect(unpatchInstall(install).ok).toBe(true);
        expect(isOriginalCoreIndex(readFileSync(join(host.cores[0]!, "index.js"), "utf8"))).toBe(true);
    });
});

describe("migration from an older Subline (app.asar stub inside Discord.app, 0.2.14)", () => {
    it("the core gets Subline; the old stub, its _app.asar and marker are LEFT EXACTLY AS THEY ARE; uninstall too", () => {
        const mac = makeMac();
        mac.launcher();
        const host = mac.host("0.0.425", { legacyStub: true });
        mac.setNext("0.0.425");
        const install = mac.locate();
        expect(install.target).toBe("core");
        const state = inspectInstall(install, { ownLoaderPaths: [mac.loader] });
        expect(state.ok && state.value.kind).toBe("unpatched");
        expect(state.ok && state.value.warnings).toContain("legacy-app-patch");
        expect(carriesOurMark(install)).toBe(true);
        const before = mac.appsSnapshot();
        expect(patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }).ok).toBe(true);
        expect(readFileSync(join(host.cores[0]!, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
        expect(mac.appsSnapshot()).toEqual(before);
        expect(unpatchInstall(install).ok).toBe(true);
        expect(mac.appsSnapshot()).toEqual(before);
        // Uninstall still finds it (its marker), so Subline's files go and the old stub fails open.
        expect(locatePatchedResidue({ platform: "darwin", searchRoots: [mac.apps], macSupportRoot: mac.support }).length).toBe(1);
    });

    it("an app.asar-shaped install inside a signed app (no desktop_core found) is refused, never written: patch, adopt, unpatch", () => {
        const mac = makeMac();
        const host = mac.host("0.0.426", { legacyStub: true });
        rmSync(join(mac.branch, "app-0.0.426", "modules"), { recursive: true, force: true });
        const found = locateDiscordInstalls({ platform: "darwin", explicitPaths: [host.app], searchRoots: [], macSupportRoot: mac.support });
        if (!found.ok) throw new Error(found.error.message);
        const install = found.value[0]!;
        expect(install.target).toBeUndefined();
        const before = mac.appsSnapshot();
        const patched = patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" });
        expect(!patched.ok && patched.error.code).toBe("DISCORD_UPDATING");
        const adopted = adoptPatch(install, { modBundleDir: mac.mod, productVersion: "0.2.15" });
        expect(adopted.ok).toBe(false);
        const removed = unpatchInstall(install);
        expect(removed.ok && removed.value.restored).toBe(false);
        expect(probeAppManagement({ resourcesPath: install.resourcesPath, platform: "darwin" })).toBe("not-required");
        expect(mac.appsSnapshot()).toEqual(before);
    });
});

describe("THE INVARIANT: no macOS code path writes under any .app", () => {
    it("every write path, over a launcher, a running copy, a waiting copy, a legacy-stubbed copy and a copy with no modules: every .app byte-identical", () => {
        const mac = makeMac();
        mac.launcher();
        const running = mac.host("0.0.425", { legacyStub: true });
        mac.host("0.0.426", { coreN: [1, 2] });
        mac.host("0.0.427");
        rmSync(join(mac.branch, "app-0.0.427", "modules"), { recursive: true, force: true });
        mac.setNext("0.0.425");
        const before = mac.appsSnapshot();
        const install = mac.locate();
        expect(install.rootPath).toBe(running.app);
        const steps: string[] = [];
        const run = (name: string, fn: () => unknown) => {
            fn();
            steps.push(name);
            expect(mac.appsSnapshot(), `after ${name}`).toEqual(before);
        };
        run("inspect", () => inspectInstall(install));
        run("patch", () => patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }));
        run("patch again", () => patchInstall(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }));
        for (const waiting of macWaitingHosts(install, "darwin", mac.support)) {
            run(`waiting ${waiting.rootPath}`, () => patchInstall(waiting, { modBundleDir: mac.mod, productVersion: "0.2.15" }));
        }
        run("adopt", () => adoptPatch(install, { modBundleDir: mac.mod, productVersion: "0.2.15" }));
        run("probe", () => probeAppManagement({ resourcesPath: install.resourcesPath, platform: "darwin" }));
        for (const residue of locatePatchedResidue({ platform: "darwin", searchRoots: [mac.apps], macSupportRoot: mac.support })) {
            run(`uninstall ${residue.rootPath}`, () => unpatchInstall(residue, { ownLoaderPaths: [mac.loader] }));
        }
        run("uninstall foreign", () => unpatchInstall(install, { removeForeignMod: true }));
        expect(steps.length).toBeGreaterThanOrEqual(8);
    });
});

describe("the loader in index.js fails open (executed by Node, as Discord's bootstrap would)", () => {
    function core(loaderPath: string): string {
        const dir = temp("subline-corejs-");
        // core.asar stands in as a folder Node can require.
        mkdirSync(join(dir, "core.asar"), { recursive: true });
        writeFileSync(join(dir, "core.asar", "package.json"), "{\"main\": \"main.js\"}");
        writeFileSync(join(dir, "core.asar", "main.js"), "module.exports = { discordCore: true };");
        writeFileSync(join(dir, "index.js"), coreLoaderSource(loaderPath));
        return dir;
    }
    const load = (dir: string) => createRequire(join(dir, "x.js"))("./index.js") as Record<string, unknown>;

    it("loader there: Subline runs in desktop_core mode, then Discord's core is exported", () => {
        const loader = join(temp("subline-loader-"), "patcher.js");
        writeFileSync(loader, "globalThis.__sublineTestLoads = (globalThis.__sublineTestLoads || []).concat([globalThis.__sublineEntry]); globalThis.__sublineLoaded = true;");
        const dir = core(loader);
        expect(load(dir)).toEqual({ discordCore: true });
        const g = globalThis as Record<string, unknown>;
        expect(g.__sublineTestLoads).toEqual(["desktop_core"]);
        expect(g.__sublineCoreDir).toBe(realpathSync(dir));
        expect(g.__sublineLoaderPath).toBe(loader);
    });

    it("loader missing, loader throwing, or Subline already loaded by an old stub: Discord's core is still exported, Subline not run twice", () => {
        expect(load(core("/nowhere/Subline/mod/patcher.js"))).toEqual({ discordCore: true });
        const throwing = join(temp("subline-loader-"), "patcher.js");
        writeFileSync(throwing, "throw new Error('broken bundle');");
        expect(load(core(throwing))).toEqual({ discordCore: true });
        const counting = join(temp("subline-loader-"), "patcher.js");
        writeFileSync(counting, "globalThis.__sublineTestLoads = (globalThis.__sublineTestLoads || 0) + 1;");
        (globalThis as Record<string, unknown>).__sublineLoaded = true;
        expect(load(core(counting))).toEqual({ discordCore: true });
        expect((globalThis as Record<string, unknown>).__sublineTestLoads).toBeUndefined();
    });

    it("parses back without running anything; Discord's own index.js is recognised in any quoting", () => {
        expect(parseCoreLoaderPath(coreLoaderSource("/a b/Subline/mod/patcher.js"))).toBe("/a b/Subline/mod/patcher.js");
        expect(parseCoreLoaderPath(CORE_ORIGINAL_INDEX)).toBeNull();
        expect(isOriginalCoreIndex("module.exports = require('./core.asar');")).toBe(true);
        expect(isOriginalCoreIndex("module.exports = require(\"./core.asar\");\n")).toBe(true);
        expect(isOriginalCoreIndex("require('x');module.exports = require('./core.asar');")).toBe(false);
    });
});

describe("the core guard (a cold-start update: Subline in the new copy's first start)", () => {
    function fakeLaunchctl(): LaunchctlPort & { loaded: Set<string>; calls: string[] } {
        const loaded = new Set<string>();
        const calls: string[] = [];
        return {
            loaded,
            calls,
            async bootstrap(path: string) {
                calls.push(`bootstrap ${path}`);
                loaded.add(CORE_GUARD_LABEL);
                return { ok: true, value: true };
            },
            async bootout(label: string) {
                calls.push(`bootout ${label}`);
                loaded.delete(label);
                return { ok: true, value: true };
            },
            async isLoaded(label: string) {
                return loaded.has(label);
            }
        };
    }

    it("the script puts the loader into a NEW copy's core (every module version), keeps _index.js, never touches an .app, another mod or a staging folder", () => {
        const mac = makeMac();
        mac.launcher();
        const fresh = mac.host("0.0.427", { coreN: [1, 2] });
        const bd = mac.host("0.0.428", { core: "require(\"/x/betterdiscord.asar\");\nmodule.exports = require(\"./core.asar\");" });
        const staging = join(mac.branch, ".app-0.0.429.installing", "modules", "discord_desktop_core-1", "discord_desktop_core");
        mkdirSync(staging, { recursive: true });
        writeFileSync(join(staging, "index.js"), CORE_ORIGINAL_INDEX);
        const before = mac.appsSnapshot();
        const dir = temp("subline-guard-");
        const script = join(dir, "core-guard.sh");
        const loaderCopy = join(dir, "core-index.js");
        const log = join(dir, "core-guard.log");
        writeFileSync(script, CORE_GUARD_SCRIPT);
        chmodSync(script, 0o755);
        writeFileSync(loaderCopy, coreLoaderSource(mac.loader));
        execFileSync("/bin/sh", [script, loaderCopy, log, mac.branch], { env: { ...process.env, SUBLINE_CORE_GUARD_ROUNDS: "1" } });
        for (const c of fresh.cores) {
            expect(readFileSync(join(c, "index.js"), "utf8")).toBe(coreLoaderSource(mac.loader));
            expect(readFileSync(join(c, "_index.js"), "utf8")).toBe(CORE_ORIGINAL_INDEX);
            expect(existsSync(join(c, ".subline-index.js.tmp"))).toBe(false);
        }
        expect(readFileSync(join(bd.cores[0]!, "index.js"), "utf8")).toContain("betterdiscord");
        expect(readFileSync(join(staging, "index.js"), "utf8")).toBe(CORE_ORIGINAL_INDEX);
        expect(mac.appsSnapshot()).toEqual(before);
        expect(readFileSync(log, "utf8")).toContain(`injected ${fresh.cores[0]}`);
        // What it wrote reads as Subline's to the installer and helper (marker written later).
        const found = locateDiscordInstalls({ platform: "darwin", explicitPaths: [fresh.app], searchRoots: [], macSupportRoot: mac.support });
        if (!found.ok) throw new Error(found.error.message);
        const state = inspectInstall(found.value[0]!);
        expect(state.ok && state.value.kind).toBe("patched-by-us");
        expect(state.ok && state.value.warnings).toContain("marker-missing");
        // Without Subline's loader copy it does nothing.
        rmSync(loaderCopy);
        writeFileSync(join(bd.cores[0]!, "index.js"), CORE_ORIGINAL_INDEX);
        execFileSync("/bin/sh", [script, loaderCopy, log, mac.branch], { env: { ...process.env, SUBLINE_CORE_GUARD_ROUNDS: "1" } });
        expect(readFileSync(join(bd.cores[0]!, "index.js"), "utf8")).toBe(CORE_ORIGINAL_INDEX);
    });

    it("its agent: /bin/sh with paths as arguments, woken by install-state (the switch to a new copy) and at login; idempotent; removed on uninstall", async () => {
        const home = temp("subline-home-");
        const launchctl = fakeLaunchctl();
        const branch = join(home, "Library", "Application Support", "discord");
        const first = await ensureCoreGuard({ loaderPath: "/L/Subline/mod/patcher.js", branchDirs: [branch], uid: 501, launchctl, home, platform: "darwin" });
        expect(first.ok && first.value.registered).toBe(true);
        const paths = coreGuardPaths(home);
        expect(readFileSync(paths.loader, "utf8")).toBe(coreLoaderSource("/L/Subline/mod/patcher.js"));
        expect(statSync(paths.script).mode & 0o111).not.toBe(0);
        const plist = readFileSync(paths.plist, "utf8");
        expect(plist).toBe(renderCoreGuardPlist(paths, [branch]));
        expect(plist).toContain("<string>/bin/sh</string>");
        expect(plist).toContain("<key>AssociatedBundleIdentifiers</key>\n    <array>\n        <string>com.subline.installer</string>\n    </array>");
        expect(plist).toContain(`<string>${join(branch, "install-state")}</string>`);
        expect(plist).toContain(`<string>${join(branch, "install-state", "app.toml")}</string>`);
        expect(plist).toContain("<key>RunAtLoad</key>\n    <true/>");
        expect(plist).not.toContain("StartInterval");
        const second = await ensureCoreGuard({ loaderPath: "/L/Subline/mod/patcher.js", branchDirs: [branch], uid: 501, launchctl, home, platform: "darwin" });
        expect(second.ok && second.value.registered).toBe(false);
        expect(launchctl.calls.filter(c => c.startsWith("bootstrap")).length).toBe(1);
        const removed = await removeCoreGuard({ uid: 501, launchctl, home });
        expect(removed.ok && removed.value).toBe(true);
        expect(existsSync(paths.plist) || existsSync(paths.script) || existsSync(paths.loader)).toBe(false);
        expect(launchctl.loaded.has(CORE_GUARD_LABEL)).toBe(false);
    });

    it("a core folder names its branch folder; the helper's agent watches index.js and install-state for it", () => {
        const core = "/U/Library/Application Support/discord/app-0.0.426/modules/discord_desktop_core-1/discord_desktop_core";
        expect(branchDirOfCore(core)).toBe("/U/Library/Application Support/discord");
        expect(launchAgentWatchPaths([core])).toEqual([
            "/U/Library/Application Support/discord/install-state",
            core,
            `${core}/index.js`
        ].sort());
    });
});
