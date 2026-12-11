/**
 * The install flow, driven end to end without Electron.
 *
 * The happy path gets one test. Everything else here is a failure state,
 * because the happy path is the one thing that gets exercised by hand anyway.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { AppManagementStatus } from "../src/app/appManagement.js";
import { ACTION_LABELS, IS_PRIMARY } from "../src/app/actions.js";
import { InstallFlow, isConfirmedSuccess } from "../src/app/flow.js";
import { ensureInstallId, PLUGIN_SETTINGS_KEY, readInstallId, readPriorUse, readSublineCode, setTargetLanguage } from "../src/app/language.js";
import { removePluginSettings } from "../src/app/uninstall.js";
import type { FlowPorts, FlowState, FlowStep, HelperEnsureReport, HelperInstallOutcome } from "../src/app/flow.js";
import type { InstalledModBundle } from "../src/app/modInstall.js";
import type { ModBundle } from "../src/bundle/bundle.js";
import type { DiscordInstall } from "../src/patcher/locate.js";
import type { PatchReport } from "../src/patcher/patch.js";
import type { PatcherError, PatcherErrorCode, Result } from "../src/patcher/result.js";
import type { InstallState, InstallStateKind, KnownMod } from "../src/patcher/state.js";
import type { Beacon } from "../src/verify/beacon.js";
import type { VerificationReport, VerificationStatus } from "../src/verify/verify.js";

/* ------------------------------------------------------------------------ *
 * A scriptable set of ports
 * ------------------------------------------------------------------------ */

const INSTALL: DiscordInstall = {
    branch: "stable",
    rootPath: "/Applications/Discord.app",
    stableId: "/Applications/Discord.app",
    resourcesPath: "/Applications/Discord.app/Contents/Resources",
    asarPath: "/Applications/Discord.app/Contents/Resources/app.asar",
    backupPath: "/Applications/Discord.app/Contents/Resources/_app.asar",
    buildInfoPath: "/Applications/Discord.app/Contents/Resources/build_info.json",
    fromExplicitPath: false
};

const PTB_INSTALL: DiscordInstall = { ...INSTALL, branch: "ptb", rootPath: "/Applications/Discord PTB.app" };

const RUNTIME_MOD_DIR = "/Users/x/Library/Application Support/Subline/mod";
const BUILD_ID = "1f2e3d4c5b6a7980";

const BUNDLE: ModBundle = {
    dir: RUNTIME_MOD_DIR,
    loaderPath: `${RUNTIME_MOD_DIR}/patcher.js`,
    buildId: BUILD_ID,
    pluginVersion: "0.1.0",
    vencordCommit: "1a8c3b71bbfaeb195a7f402458b6b68b0ccea7ef",
    vencordVersion: "1.15.0",
    builtAt: "2026-08-06T12:00:00.000Z",
    manifest: {} as ModBundle["manifest"]
};

function installState(kind: InstallStateKind, mod: KnownMod | null = null): InstallState {
    return {
        kind,
        install: INSTALL,
        mod,
        modName: mod === null ? null : mod === "betterdiscord" ? "BetterDiscord" : mod === "vencord" ? "Vencord" : "Equicord",
        loaderPath: mod === null ? null : "/somewhere/patcher.js",
        asarIsStub: mod !== null,
        hasBackup: true,
        marker: null,
        reason: kind === "broken" ? "asar-and-backup-missing" : null,
        warnings: [],
        summary: kind === "broken"
            ? "Discord's app.asar and its backup are both missing. Reinstall Discord to repair it."
            : "state summary"
    };
}

function patchReport(): PatchReport {
    return {
        install: INSTALL,
        loaderPath: BUNDLE.loaderPath,
        pluginBuildId: BUILD_ID,
        backupPath: INSTALL.backupPath,
        markerPath: `${INSTALL.resourcesPath}/subline-patch.json`,
        backupCreated: true,
        alreadyPatched: false,
        replacedMod: null,
        discordVersion: "0.0.406",
        previousState: "unpatched",
        bundle: BUNDLE
    };
}

function verification(overrides: Partial<VerificationReport> = {}): VerificationReport {
    const status: VerificationStatus = overrides.status ?? "translating-approx";
    return {
        status,
        confirmed: false,
        loaded: false,
        pending: false,
        stale: false,
        identity: "match",
        tier: "none",
        errorCode: null,
        beacon: null,
        problem: null,
        summary: "summary from verifyOnce",
        ...overrides
    };
}

function fail(code: PatcherErrorCode, message = "something went wrong"): PatcherError {
    return { code, message };
}

interface Script {
    /** The settings show Subline was used here before (priorSublineUse). */
    priorUse?: boolean;
    bundle?: Result<ModBundle>;
    /** One answer, or one per call (the last repeats). */
    installs?: Result<DiscordInstall[]> | Array<Result<DiscordInstall[]>>;
    /** The bundle a patched Discord loads (audit #12). Absent: the port is not wired. */
    installedBundle?: Result<ModBundle>;
    /** adoptPatch's answer (audit #11). Absent: the port is not wired. */
    adopt?: Result<{ pluginBuildId: string; discordVersion: string | null }>;
    /** Discord's updater per look (audit #23); the last entry repeats. Absent: the port is not wired. */
    updaterRunning?: boolean[];
    inspect?: Result<InstallState> | ((install: DiscordInstall) => Result<InstallState>);
    processes?: Array<Array<{ pid: number; command: string }>>;
    requestQuit?: () => Promise<void>;
    forceQuit?: () => Promise<void>;
    permission?: AppManagementStatus[];
    installBundle?: Result<InstalledModBundle>;
    patch?: Result<PatchReport> | (() => Result<PatchReport>);
    installHelper?: Array<Result<HelperInstallOutcome>>;
    ensureHelper?: Result<HelperEnsureReport>;
    permissionProbeError?: string | null;
    launch?: Result<true>;
    verify?: VerificationReport;
    discordLocale?: string | null;
    setLanguage?: Result<{ path: string; code: string; previous: string | null; created: boolean }>;
    /** Whether the saved settings already hold a code (an UPDATE consults this). */
    hasSublineCode?: boolean;
    ensureRelayEngine?: Result<{ changed: boolean; previous: string | null }>;
    platform?: NodeJS.Platform;
    ensureInstallId?: Result<string>;
    /** launchDiscord's answers, one per call (the last repeats). Wins over `launch`. */
    launches?: Array<Result<true>>;
}

const TEST_INSTALL_ID = "0123456789abcdef0123456789abcdef";

interface Harness {
    flow: InstallFlow;
    ports: FlowPorts;
    logged: Array<{ level: string; event: string; fields: Record<string, unknown> }>;
    settingsOpened: number;
    patchCalls: Array<{ modBundleDir: string; overwriteForeignMod: boolean }>;
    languageWrites: string[];
    /** How many times the flow asked for the relay engine to be re-selected. */
    engineReasserts: number;
    verifyCalls: Array<{ expectedBuildId: string; patchedAt: number; launchedAt: number }>;
    /** How many times the mod bundle was copied to its runtime location. */
    bundleInstalls: number;
    helperInstalls: number;
    helperEnsures: number;
    launched: number;
    /** The step names, in order, every transition passed through. */
    steps: FlowStep[];
    /** How many times the install id was asked for (ensureInstallId). */
    installIdWrites: number;
    /** Every rememberPatchedInstall call, by rootPath. */
    remembered: string[];
    adoptCalls: number;
    /** The install each patch call targeted. */
    patchTargets: string[];
    launchedTargets: string[];
}

function harness(script: Script = {}): Harness {
    let t = 1_000;
    let processCall = 0;
    let permissionCall = 0;
    let patchCall = 0;

    let helperCall = 0;

    const h: Harness = {
        logged: [],
        settingsOpened: 0,
        patchCalls: [],
        languageWrites: [],
        engineReasserts: 0,
        verifyCalls: [],
        bundleInstalls: 0,
        helperInstalls: 0,
        helperEnsures: 0,
        launched: 0,
        steps: [],
        installIdWrites: 0,
        remembered: [],
        adoptCalls: 0,
        patchTargets: [],
        launchedTargets: []
    } as unknown as Harness;
    let locateCall = 0;
    let updaterLook = 0;
    let launchCall = 0;

    const record = (level: string) => (event: string, fields: Record<string, unknown> = {}) => {
        h.logged.push({ level, event, fields });
    };

    const ports: FlowPorts = {
        platform: script.platform ?? "darwin",
        productVersion: "0.1.0",
        log: { info: record("info"), warn: record("warn"), error: record("error") } as FlowPorts["log"],
        now: () => t,
        sleep: async (ms: number) => { t += ms; },

        inspectShippedBundle: () => script.bundle ?? { ok: true, value: BUNDLE },
        installModBundle: () => {
            h.bundleInstalls += 1;
            return script.installBundle ?? { ok: true, value: { ...BUNDLE, replaced: false } };
        },

        locate: () => {
            const scripted = script.installs ?? { ok: true, value: [INSTALL] };
            if (!Array.isArray(scripted)) return scripted;
            return scripted[Math.min(locateCall++, scripted.length - 1)] as Result<DiscordInstall[]>;
        },
        ...(script.installedBundle === undefined ? {} : { inspectInstalledBundle: () => script.installedBundle as Result<ModBundle> }),
        ...(script.adopt === undefined ? {} : {
            adoptPatch: () => {
                h.adoptCalls += 1;
                return script.adopt as Result<{ pluginBuildId: string; discordVersion: string | null }>;
            }
        }),
        rememberPatchedInstall: (install: DiscordInstall) => { h.remembered.push(install.rootPath); },
        ...(script.updaterRunning === undefined ? {} : {
            discordUpdaterRunning: async () => {
                const answers = script.updaterRunning as boolean[];
                return answers[Math.min(updaterLook++, answers.length - 1)] ?? false;
            }
        }),
        inspect: (install: DiscordInstall) => {
            if (typeof script.inspect === "function") return script.inspect(install);
            return script.inspect ?? { ok: true, value: installState("unpatched") };
        },

        listProcesses: async () => {
            const tables = script.processes ?? [[]];
            const index = Math.min(processCall++, tables.length - 1);
            return tables[index] ?? [];
        },
        requestQuit: script.requestQuit ?? (async () => {}),
        forceQuit: script.forceQuit ?? (async () => {}),

        probePermission: () => {
            const statuses = script.permission ?? ["granted"];
            const index = Math.min(permissionCall++, statuses.length - 1);
            return statuses[index] as AppManagementStatus;
        },
        lastPermissionProbeError: () => script.permissionProbeError ?? null,
        openPermissionSettings: async () => { h.settingsOpened += 1; },
        permissionSettingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles",

        discordLocale: () => (script.discordLocale === undefined ? "tr" : script.discordLocale),
        systemLocale: () => "en-GB",
        hasSublineCode: () => script.hasSublineCode ?? false,
        priorSublineUse: () => script.priorUse ?? false,
        ensureInstallId: () => {
            h.installIdWrites += 1;
            return script.ensureInstallId ?? { ok: true, value: TEST_INSTALL_ID };
        },
        ensureRelayEngine: () => {
            h.engineReasserts += 1;
            return script.ensureRelayEngine ?? { ok: true, value: { changed: false, previous: "relay" } };
        },
        setLanguage: (code: string) => {
            h.languageWrites.push(code);
            return script.setLanguage ?? {
                ok: true,
                value: { path: "/settings.json", code: code.split("-")[0] ?? code, previous: null, created: true }
            };
        },

        patch: (install, options) => {
            h.patchCalls.push(options);
            h.patchTargets.push(install.rootPath);
            patchCall += 1;
            if (typeof script.patch === "function") return script.patch();
            return script.patch ?? { ok: true, value: patchReport() };
        },
        installHelper: async () => {
            h.helperInstalls += 1;
            const scripted = script.installHelper;
            if (scripted === undefined) {
                return { ok: true, value: { applicable: true, installed: true, label: "com.subline.helper", path: "/Users/x/Library/LaunchAgents/com.subline.helper.plist" } };
            }
            const index = Math.min(helperCall++, scripted.length - 1);
            return scripted[index] as Result<HelperInstallOutcome>;
        },
        ensureHelper: async () => {
            h.helperEnsures += 1;
            return script.ensureHelper ?? {
                ok: true,
                value: { action: "unchanged", reason: null, registered: "/Applications/Subline.app/Contents/MacOS/Subline", expected: "/Applications/Subline.app/Contents/MacOS/Subline" }
            };
        },
        launchDiscord: async (install: DiscordInstall) => {
            h.launched += 1;
            h.launchedTargets.push(install.rootPath);
            t += 500;
            if (script.launches !== undefined) return script.launches[Math.min(launchCall++, script.launches.length - 1)] as Result<true>;
            return script.launch ?? { ok: true, value: true };
        },
        verify: async options => {
            h.verifyCalls.push({
                expectedBuildId: options.expectedBuildId,
                patchedAt: options.patchedAt,
                launchedAt: options.launchedAt
            });
            const report = script.verify ?? verification({ confirmed: true, loaded: true, tier: "approx" });
            // Like awaitVerification: every report goes to onProgress as well.
            options.onProgress?.(report);
            return report;
        },

        permissionPollIntervalMs: 10,
        permissionSlowPollIntervalMs: 30,
        permissionSlowAfterMs: 1_200,
        quitGracePeriodMs: 100,
        verifyTimeoutMs: 100,
        verifyPollIntervalMs: 10
    };

    h.ports = ports;
    h.flow = new InstallFlow(ports);
    h.flow.onChange = next => { h.steps.push(next.step); };
    void patchCall;
    return h;
}

/**
 * Walk to the quit gate: welcome, detection, language.
 * Discord is only closed once the language is saved (flow.ts beforeQuit).
 */
async function toQuitGate(h: Harness): Promise<FlowState> {
    await toDetection(h);
    return h.flow.send({ type: "set-language", code: "tr" });
}

/** Walk welcome → detection (0.2.9: no plans screen in between). */
async function toDetection(h: Harness): Promise<FlowState> {
    return h.flow.send({ type: "next" });
}

/* ------------------------------------------------------------------------ *
 * The happy path
 * ------------------------------------------------------------------------ */


/**
 * Choose a language and carry on. Routed through here rather than repeated
 * inline, so adding a step after the language later is one edit and not forty.
 */
async function setLanguage(
    flow: { send: (a: any) => Promise<any>; settled?: () => Promise<any> },
    code = "tr"
): Promise<any> {
    const after = await flow.send({ type: "set-language", code });
    // The last screen shows at once and the confirmation lands in the
    // background, so tests read the SETTLED state: what the user finally sees.
    return after.step === "done" && flow.settled ? flow.settled() : after;
}

describe("the happy path", () => {
    it("walks welcome → language → patch → verify → confirmed", async () => {
        const h = harness();
        // `start()` is async because it checks for an existing install BEFORE
        // showing anything — a Discord already set up must not be made to read
        // first-run explanation first.
        expect((await h.flow.start()).step).toBe("welcome");

        const language = await h.flow.send({ type: "next" });
        expect(language.step).toBe("choose-language");

        const done = await setLanguage(h.flow, "tr");
        expect(done.step).toBe("done");
        expect(isConfirmedSuccess(done)).toBe(true);
        expect(h.launched).toBe(1);
    });

    // 0.2.9 is AI only (spec decision 1): the two-plans screen (≈ Google
    // with Automatic for $4.99, ✦ on top) is gone. Welcome goes straight on
    // to Discord, and no screen of a first install names ≈, Google,
    // Automatic or a price.
    it("goes from Welcome straight to Discord: no plans screen, no ≈, Google, Automatic or $4.99", async () => {
        const h = harness();
        const seen: FlowState[] = [];
        h.flow.onChange = next => { seen.push(next); };
        const welcome = await h.flow.start();
        const next = await h.flow.send({ type: "next" });

        expect(next.step).toBe("choose-language");
        expect(seen.map(s => s.step)).toEqual(["detecting", "choose-language"]);
        for (const shown of [welcome, ...seen, await setLanguage(h.flow, "tr")]) {
            expect(shown.detail, shown.step).not.toMatch(/≈|Google|Automatic|\$4\.99|two levels/i);
            expect(shown.detail, shown.step).not.toMatch(/\b(free|trial|plugins?|vctranslate)\b/i);
        }
    });

    // 0.2.9 is AI only: a fresh install seeds the relay engine too, once,
    // after the language and only once Discord is closed (its Vencord would
    // otherwise keep its own copy of the settings).
    it("seeds the relay engine on a fresh install, after the language and once Discord is closed", async () => {
        const h = harness({ processes: [[DISCORD_PROCESS], [DISCORD_PROCESS], []] });
        const gate = await toQuitGate(h);
        expect(gate.step).toBe("discord-running");
        expect(h.languageWrites).toEqual(["tr"]);
        expect(h.engineReasserts).toBe(0);
        await h.flow.send({ type: "quit-discord" });
        expect(h.engineReasserts).toBe(1);
        expect(h.patchCalls).toHaveLength(1);
    });

    it("never stops an install when the engine cannot be saved: it logs the reason", async () => {
        const h = harness({ ensureRelayEngine: { ok: false, error: { code: "IO_ERROR", message: "EACCES", path: "/settings.json", cause: "EACCES: permission denied" } } });
        await toDetection(h);
        const done = await setLanguage(h.flow, "tr");
        expect(done.step).toBe("done");
        expect(h.patchCalls).toHaveLength(1);
        expect(h.logged.find(line => line.event === "engine.seed-failed")?.fields).toMatchObject({ code: "IO_ERROR", cause: "EACCES: permission denied" });
    });

    it("patches against the RUNTIME bundle directory, never a path inside the app", async () => {
        const h = harness();
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(h.patchCalls).toEqual([{ modBundleDir: RUNTIME_MOD_DIR, overwriteForeignMod: false }]);
    });

    it("hands verification the build id from the patch it just made", async () => {
        const h = harness();
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(h.verifyCalls).toHaveLength(1);
        expect(h.verifyCalls[0]?.expectedBuildId).toBe(BUILD_ID);
        expect(h.verifyCalls[0]?.launchedAt).toBeGreaterThanOrEqual(h.verifyCalls[0]?.patchedAt ?? 0);
    });

    it("skips the permission screen entirely on Windows", async () => {
        const h = harness({ platform: "win32", permission: ["not-required"] });
        await toDetection(h);
        const done = await setLanguage(h.flow, "en");
        expect(done.step).toBe("done");
        expect(h.settingsOpened).toBe(0);
    });
});

/* ------------------------------------------------------------------------ *
 * §3a — the language step
 * ------------------------------------------------------------------------ */

describe("the language step", () => {
    it("pre-fills from Discord's locale and names it in its own language", async () => {
        const h = harness({ discordLocale: "tr-TR" });
        const state = await toDetection(h);
        expect(state.step).toBe("choose-language");
        expect(state.language).toBe("tr");
        expect(state.languageEndonym).toBe("Türkçe");
        expect(state.detail).toContain("Türkçe");
        expect(state.detail).not.toContain("Turkish");
    });

    it("falls back to the system locale when Discord has none", async () => {
        const h = harness({ discordLocale: null });
        const state = await toDetection(h);
        expect(state.language).toBe("en");
    });

    it("offers every language by endonym, all bare codes", async () => {
        const h = harness();
        const state = await toDetection(h);
        expect(state.languages?.length ?? 0).toBeGreaterThan(50);
        expect(state.languages?.find(option => option.code === "ja")?.endonym).toBe("日本語");
        for (const option of state.languages ?? []) expect(option.code).not.toContain("-");
    });

    it("stores the bare code when the user picks a region-qualified one", async () => {
        const h = harness();
        await toDetection(h);
        await setLanguage(h.flow, "pt-BR");
        expect(h.languageWrites).toEqual(["pt-BR"]);
        // The port normalizes; the flow records what came back, not what went in.
        expect(h.logged.some(entry => entry.event === "language.saved" && entry.fields.lang === "pt")).toBe(true);
    });

    it("stays on the language screen with a named error when the setting cannot be saved", async () => {
        const h = harness({
            setLanguage: { ok: false, error: fail("IO_ERROR", "Vencord's settings file could not be read as JSON") }
        });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("choose-language");
        expect(state.error?.code).toBe("IO_ERROR");
        expect(h.patchCalls).toHaveLength(0);
    });
});

/* ------------------------------------------------------------------------ *
 * Failure: Discord not found
 * ------------------------------------------------------------------------ */

describe("Discord not found", () => {
    it("offers a manual path picker rather than dying", async () => {
        const h = harness({ installs: { ok: false, error: fail("DISCORD_NOT_FOUND", "No Discord installation was found.") } });
        const state = await toDetection(h);
        expect(state.step).toBe("discord-not-found");
        expect(state.error?.code).toBe("DISCORD_NOT_FOUND");
        expect(state.actions).toContain("pick-path");
    });

    it("treats an empty list as not-found, not as a silent success", async () => {
        const h = harness({ installs: { ok: true, value: [] } });
        const state = await toDetection(h);
        expect(state.step).toBe("discord-not-found");
        expect(state.error?.code).toBe("DISCORD_NOT_FOUND");
    });

    it("retries detection with the path the user picked", async () => {
        let attempt = 0;
        const h = harness();
        h.ports.locate = (explicit?: readonly string[]) => {
            attempt += 1;
            if (attempt === 1) return { ok: false, error: fail("DISCORD_NOT_FOUND", "not found") };
            expect(explicit).toEqual(["/Volumes/Games/Discord.app"]);
            return { ok: true, value: [INSTALL] };
        };
        await toDetection(h);
        const state = await h.flow.send({ type: "pick-path", path: "/Volumes/Games/Discord.app" });
        expect(state.step).toBe("choose-language");
    });

    it("reports a path that is not a Discord install with its own named error", async () => {
        const h = harness({ installs: { ok: false, error: fail("NOT_A_DISCORD_INSTALL", "/tmp/x is not a Discord installation.") } });
        const state = await toDetection(h);
        expect(state.step).toBe("discord-not-found");
        expect(state.error?.code).toBe("NOT_A_DISCORD_INSTALL");
    });
});

describe("more than one Discord", () => {
    it("asks which one rather than guessing", async () => {
        const h = harness({ installs: { ok: true, value: [INSTALL, PTB_INSTALL] } });
        const state = await toDetection(h);
        expect(state.step).toBe("choose-install");
        expect(state.installs).toHaveLength(2);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("continues with the one that was chosen", async () => {
        const h = harness({ installs: { ok: true, value: [INSTALL, PTB_INSTALL] } });
        await toDetection(h);
        const state = await h.flow.send({ type: "choose-install", rootPath: PTB_INSTALL.rootPath });
        expect(state.step).toBe("choose-language");
    });
});

/* ------------------------------------------------------------------------ *
 * §3b — BetterDiscord is a refusal, with no override
 * ------------------------------------------------------------------------ */

describe("BetterDiscord", () => {
    it("refuses, and offers NO way to proceed", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "betterdiscord") } });
        const state = await toDetection(h);

        expect(state.step).toBe("betterdiscord-blocked");
        // THE test for §3b. There is no proceed-anyway, at any price.
        expect(state.actions).not.toContain("proceed-over-mod");
        expect(state.actions).not.toContain("next");
        expect(state.actions).toEqual(["recheck", "cancel"]);
    });

    it("explains that patching would appear to work and do nothing", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "betterdiscord") } });
        const state = await toDetection(h);
        expect(state.detail).toContain("Uninstall BetterDiscord");
        expect(state.detail).toContain("ignored");
    });

    it("cannot be forced past by sending proceed-over-mod anyway", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "betterdiscord") } });
        await toDetection(h);
        const state = await h.flow.send({ type: "proceed-over-mod" });
        expect(state.step).toBe("betterdiscord-blocked");
        expect(h.patchCalls).toHaveLength(0);
    });

    it("moves on once BetterDiscord has actually been removed", async () => {
        let checks = 0;
        const h = harness({
            inspect: () =>
                ++checks === 1
                    ? { ok: true, value: installState("patched-by-other", "betterdiscord") }
                    : { ok: true, value: installState("unpatched") }
        });
        await toDetection(h);
        const state = await h.flow.send({ type: "recheck" });
        expect(state.step).toBe("choose-language");
    });
});

/* ------------------------------------------------------------------------ *
 * Already ours — reopening must not mean reinstalling
 * ------------------------------------------------------------------------ */

describe("a Discord we already patched", () => {
    it("is recognised before Welcome, not two screens later", async () => {
        // Reported from a real reopen: the user still had to read and dismiss
        // Welcome and the two-tiers explanation (gone in 0.2.9) before being told there was
        // nothing to do. Detection ran at `detecting`, which is two Continue
        // clicks in — so first-run explanation was shown to someone who was not
        // on their first run.
        const h = harness({ inspect: { ok: true, value: installState("patched-by-us", "subline") } });

        const first = await h.flow.start();

        expect(first.step).toBe("already-installed");
        expect(h.patchCalls).toHaveLength(0);
    });

    // OBSERVED 2026-09-03: a NEW installer run over an existing install landed
    // on "already set up" while Discord kept running the previous plugin
    // build - with the fixes the new installer existed to deliver. "Updates
    // are handled in the background" is false until the release feed ships;
    // today the installer is the only updater there is. A different build id
    // is an update, not a no-op.
    it("updates when the installed build differs from the shipped one", async () => {
        const marker = { pluginBuildId: "0000000000000000" } as unknown as InstallState["marker"];
        const st = { ...installState("patched-by-us", "subline"), marker };
        // A code is already saved, so this update has nothing to ask.
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });

        // Record every transition, so the skip assertions below are REAL -
        // an assertion over a list nothing populates proves nothing.
        const seen: string[] = [];
        h.flow.onChange = st => seen.push(st.step);

        const first = await h.flow.start();
        // Not "already-installed": the flow proceeds. Discord is closed in
        // this harness, so it heads for the patch pipeline directly - and the
        // language and key steps must NOT appear: their answers are the
        // user's saved settings and asking twice is how an update gets
        // abandoned halfway.
        expect(first.step).not.toBe("already-installed");
        expect(seen).not.toContain("already-installed");
        expect(seen).not.toContain("choose-language");
        expect(h.patchCalls.length).toBeGreaterThan(0);
        // The plugin settles the plan inside Discord. The saved code is kept in use.
        expect(first.step).toBe("done");
        expect(h.engineReasserts).toBeGreaterThan(0);
    });

    // FIELD BUG 2026-10-04 (Windows): Discord's update left our stub in a new
    // folder without our marker. That install is ours, but "already set up"
    // would leave the marker missing; it continues as an update, whose patch
    // rewrites it.
    it("our stub with its marker missing is not 'already set up': it continues to the patch", async () => {
        const st = { ...installState("patched-by-us", "subline"), marker: null, warnings: ["marker-missing" as const] };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const first = await h.flow.start();
        expect(first.step).not.toBe("already-installed");
        expect(h.patchCalls.length).toBeGreaterThan(0);
    });

    // 0.2.8: the installer only installs. An update with no saved code is
    // patched like any other update: no code screen, no language question,
    // and no new install id (the plugin keeps the one it already has).
    // 0.2.9: the relay engine is seeded on it too (AI only, no code needed).
    it("an update with NO saved code is patched without asking anything, makes no install id, and seeds the relay", async () => {
        const marker = { pluginBuildId: "0000000000000000" } as unknown as InstallState["marker"];
        const st = { ...installState("patched-by-us", "subline"), marker };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: false });
        const seen: string[] = [];
        h.flow.onChange = st => seen.push(st.step);

        const after = await h.flow.start();
        expect(seen).not.toContain("choose-language");
        expect(h.installIdWrites).toBe(0);
        expect(h.engineReasserts).toBe(1);
        expect(h.patchCalls).toHaveLength(1);
        expect(after.step).toBe("done");
    });

    it("our stub with its marker missing and NO saved code is patched too", async () => {
        const st = { ...installState("patched-by-us", "subline"), marker: null, warnings: ["marker-missing" as const] };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: false });
        const after = await h.flow.start();
        expect(after.step).toBe("done");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("an update with a saved code still updates: the plugin checks the code inside Discord", async () => {
        const marker = { pluginBuildId: "0000000000000000" } as unknown as InstallState["marker"];
        const st = { ...installState("patched-by-us", "subline"), marker };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const state = await h.flow.start();
        // The relay engine is re-selected once, never the code rewritten, and
        // no install id is made for an update.
        expect(h.engineReasserts).toBe(1);
        expect(h.installIdWrites).toBe(0);
        expect(h.patchCalls).toHaveLength(1);
        expect(state.step).toBe("done");
    });

    it("still says already-set-up when the installed build IS the shipped build", async () => {
        const marker = { pluginBuildId: BUILD_ID } as unknown as InstallState["marker"];
        const st = { ...installState("patched-by-us", "subline"), marker };
        const h = harness({ inspect: { ok: true, value: st } });

        const first = await h.flow.start();
        expect(first.step).toBe("already-installed");
        expect(h.patchCalls).toHaveLength(0);
    });

    // Field test 2026-10-12: an update staged under an open Discord, then this
    // screen said "nothing left to do" while Discord still ran the old build.
    describe("Discord still runs an older build", () => {
        const sameBuild = () => ({ ...installState("patched-by-us", "subline"), marker: { pluginBuildId: BUILD_ID } as unknown as InstallState["marker"] });
        const beacon = (buildId: string | null) => ({ ok: true as const, value: { buildId } as unknown as Beacon });

        it("Windows: says to quit from the clock area and open Discord again", async () => {
            const h = harness({ platform: "win32", inspect: { ok: true, value: sameBuild() }, processes: [[WINDOWS_DISCORD_PROCESS]] });
            h.ports.readBeacon = () => beacon("0000000000000000");
            const state = await h.flow.start();
            expect(state.step).toBe("already-installed");
            expect(state.detail).toContain("Discord is still running the earlier version");
            expect(state.detail).toContain("Right-click the Discord icon near the clock");
            expect(state.detail).not.toContain("nothing left to do");
        });

        it("says nothing about a restart when Discord is closed", async () => {
            const h = harness({ platform: "win32", inspect: { ok: true, value: sameBuild() }, processes: [[]] });
            h.ports.readBeacon = () => beacon("0000000000000000");
            const state = await h.flow.start();
            expect(state.detail).toContain("There is nothing left to do");
        });

        // 0.2.8 (0.2.7 release test step 4, 2026-10-14): with Discord open
        // and Subline proven running in it, "Open Discord and..." told the
        // user to do what was already done. Say what is true.
        // The marker carries its patch time and the status file its load
        // time: "running" needs both (a marker with no patch time is no proof).
        it("says Subline is running in Discord when Discord runs the build on disk, loaded after the patch", async () => {
            const st = { ...installState("patched-by-us", "subline"), marker: { pluginBuildId: BUILD_ID, patchedAt: "2026-10-13T15:40:00Z" } as unknown as InstallState["marker"] };
            const h = harness({ platform: "win32", inspect: { ok: true, value: st }, processes: [[WINDOWS_DISCORD_PROCESS]] });
            h.ports.readBeacon = () => ({ ok: true as const, value: { buildId: BUILD_ID, loadedAt: Date.parse("2026-10-13T15:41:00Z") } as unknown as Beacon });
            const detail = (await h.flow.start()).detail;
            expect(detail).toMatch(/^Subline is running in Discord\. /);
            expect(detail).not.toContain("Open Discord");
            expect(detail).not.toContain("Right-click the Discord icon");
            expect(detail).not.toContain("nothing left to do");
        });

        // First customer, 2026-10-13 (macOS): a first install left Discord
        // open with no Subline in it, and this screen said "nothing left to
        // do". With Discord open, "nothing left to do" now needs proof.
        describe("no proof that Subline is loaded in the open Discord", () => {
            const patched = (patchedAt: string) => ({ ...installState("patched-by-us", "subline"), marker: { pluginBuildId: BUILD_ID, patchedAt } as unknown as InstallState["marker"] });
            const loadedAtBeacon = (loadedAt: number) => ({ ok: true as const, value: { buildId: BUILD_ID, loadedAt } as unknown as Beacon });
            const cases: Array<[string, (h: Harness) => void, ReturnType<typeof sameBuild>?]> = [
                ["no status file at all (Subline never loaded)", h => { h.ports.readBeacon = () => ({ ok: true, value: null }); }],
                ["a status file with no build id", h => { h.ports.readBeacon = () => beacon(null); }],
                ["a status file that cannot be read", h => { h.ports.readBeacon = () => { throw new Error("EACCES"); }; }],
                ["a status file that is damaged", h => { h.ports.readBeacon = () => ({ ok: false, error: { code: "X", message: "bad" } } as never); }],
                ["no status reader at all", h => { h.ports.readBeacon = undefined; }],
                ["a status file from a load before the patch", h => { h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:00:00Z")); }, patched("2026-10-13T15:40:00Z")]
            ];
            for (const [name, setUp, st] of cases) {
                for (const platform of ["darwin", "win32"] as const) {
                    it(`${platform}: ${name} asks for a restart`, async () => {
                        const proc = platform === "win32" ? WINDOWS_DISCORD_PROCESS : DISCORD_PROCESS;
                        const h = harness({ platform, inspect: { ok: true, value: st ?? sameBuild() }, processes: [[proc]] });
                        setUp(h);
                        const state = await h.flow.start();
                        expect(state.step).toBe("already-installed");
                        expect(state.detail).toContain("the Discord that is open now started without it");
                        expect(state.detail).toContain(platform === "win32" ? "Right-click the Discord icon near the clock" : "Quit Discord completely");
                        expect(state.detail).not.toContain("nothing left to do");
                    });
                }
            }

            it("a load after the patch is proof: Subline is running in Discord", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") }, processes: [[DISCORD_PROCESS]] });
                h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:41:00Z"));
                const detail = (await h.flow.start()).detail;
                expect(detail).toMatch(/^Subline is running in Discord\. /);
                expect(detail).not.toContain("Open Discord");
                expect(detail).not.toContain("Quit Discord");
            });

            it("a load at the very moment of the patch is proof too", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") }, processes: [[DISCORD_PROCESS]] });
                h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:40:00Z"));
                expect((await h.flow.start()).detail).toMatch(/^Subline is running in Discord\. /);
            });

            it("the running line keeps the background-updates line, and Done is the only button", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") }, processes: [[DISCORD_PROCESS]] });
                h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:41:00Z"));
                const state = await h.flow.start();
                expect(state.detail).toMatch(/^Subline is running in Discord\. .*Updates are handled in the background\.$/);
                expect(state.detail).not.toMatch(/—|free|trial|VcTranslate|Plugins/i);
                expect(state.actions).toEqual(["finish"]);
            });

            it("a helper that could not be turned on still says so after the running line", async () => {
                const h = harness({
                    platform: "darwin",
                    inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") },
                    processes: [[DISCORD_PROCESS]],
                    ensureHelper: { ok: false, error: { code: "IO_ERROR", message: "no" } } as never
                });
                h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:41:00Z"));
                const detail = (await h.flow.start()).detail;
                expect(detail).toMatch(/^Subline is running in Discord\. /);
                expect(detail).not.toContain("Updates are handled in the background.");
            });

            it("a process list that cannot be read is no proof: never \"running\", the plain line instead", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") }, processes: [[DISCORD_PROCESS]] });
                h.ports.listProcesses = async () => { throw new Error("EPERM"); };
                h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:41:00Z"));
                const detail = (await h.flow.start()).detail;
                expect(detail).not.toContain("Subline is running in Discord");
                expect(detail).toContain("There is nothing left to do");
            });

            it("a load from another build in the open Discord is never \"running\"", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") }, processes: [[DISCORD_PROCESS]] });
                h.ports.readBeacon = () => ({ ok: true as const, value: { buildId: "0000000000000000", loadedAt: Date.parse("2026-10-13T15:41:00Z") } as unknown as Beacon });
                expect((await h.flow.start()).detail).not.toContain("Subline is running in Discord");
            });

            // A marker with no valid build id (marker.ts reads a malformed or
            // format-1 id as null) or no readable patch time cannot prove
            // that the open Discord loaded THIS build after the patch. Such
            // a status file is a weak proof: it never turns into "running".
            const weakMarkers: Array<[string, { pluginBuildId: string | null; patchedAt: string; }]> = [
                ["a marker with no build id and no patch time", { pluginBuildId: null, patchedAt: "" }],
                ["a marker with no build id", { pluginBuildId: null, patchedAt: "2026-10-13T15:40:00Z" }],
                ["a marker with no patch time", { pluginBuildId: BUILD_ID, patchedAt: "" }],
                ["a marker whose patch time cannot be read", { pluginBuildId: BUILD_ID, patchedAt: "not a date" }]
            ];
            for (const [name, marker] of weakMarkers) {
                for (const loaded of [BUILD_ID, "fedcba9876543210"]) {
                    it(`${name}, status file from ${loaded === BUILD_ID ? "this" : "another"} build: never "running"`, async () => {
                        const st = { ...installState("patched-by-us", "subline"), marker: marker as unknown as InstallState["marker"] };
                        const h = harness({ platform: "darwin", inspect: { ok: true, value: st }, processes: [[DISCORD_PROCESS]] });
                        h.ports.readBeacon = () => ({ ok: true as const, value: { buildId: loaded, loadedAt: Date.parse("2026-10-13T15:41:00Z") } as unknown as Beacon });
                        const state = await h.flow.start();
                        expect(state.step).toBe("already-installed");
                        expect(state.detail).not.toContain("Subline is running in Discord");
                    });
                }
            }

            it("Discord closed: nothing left to do, whatever the status file says", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: sameBuild() }, processes: [[]] });
                h.ports.readBeacon = () => ({ ok: true, value: null });
                expect((await h.flow.start()).detail).toContain("There is nothing left to do");
            });

            it("Discord closed with a fresh status file: never \"running\" (nothing is running now)", async () => {
                const h = harness({ platform: "darwin", inspect: { ok: true, value: patched("2026-10-13T15:40:00Z") }, processes: [[]] });
                h.ports.readBeacon = () => loadedAtBeacon(Date.parse("2026-10-13T15:41:00Z"));
                const detail = (await h.flow.start()).detail;
                expect(detail).not.toContain("Subline is running in Discord");
                expect(detail).toContain("Open Discord and messages in other languages will have a translation underneath them.");
            });
        });
    });

    it("still shows Welcome when there is nothing installed yet", async () => {
        // The narrowness matters: only an install that is already OURS skips
        // the explanation. Everyone else is genuinely at the start.
        const h = harness({ inspect: { ok: true, value: installState("unpatched") } });
        expect((await h.flow.start()).step).toBe("welcome");
    });

    it("still shows Welcome when another mod is installed", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "vencord") } });
        expect((await h.flow.start()).step).toBe("welcome");
    });

    it("says so and stops, instead of walking the whole install again", async () => {
        // Found by running the real app. macOS's App Management prompt offers
        // "Quit & Reopen" — and offers it whether or not the install already
        // succeeded. Reopening therefore sent the user back through quitting
        // Discord, the language picker and the permission step to redo work
        // that was already done. `patched-by-us` had no branch at all: it fell
        // through to checkRunning() with every other outcome.
        const h = harness({ inspect: { ok: true, value: installState("patched-by-us", "subline") } });
        const state = await toDetection(h);

        expect(state.step).toBe("already-installed");
        expect(h.patchCalls).toHaveLength(0);
        expect(state.actions).toEqual(["finish"]);
    });

    it("checks the helper registration on the way to already-set-up, and logs it", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-us", "subline") } });
        const state = await h.flow.start();

        expect(state.step).toBe("already-installed");
        expect(h.helperEnsures).toBe(1);
        expect(state.detail).toContain("Updates are handled in the background.");
        expect(h.logged.find(line => line.event === "helper.ensure")?.fields).toMatchObject({ action: "unchanged" });
    });

    it("logs a repair, with where the helper pointed and where it points now", async () => {
        const h = harness({
            inspect: { ok: true, value: installState("patched-by-us", "subline") },
            ensureHelper: {
                ok: true,
                value: {
                    action: "repaired",
                    reason: "points-elsewhere",
                    registered: "/Users/x/Downloads/Subline.app/Contents/MacOS/Subline",
                    expected: "/Applications/Subline.app/Contents/MacOS/Subline"
                }
            }
        });
        await h.flow.start();
        expect(h.logged.find(line => line.event === "helper.ensure")?.fields).toEqual({
            action: "repaired",
            reason: "points-elsewhere",
            registered: "/Users/x/Downloads/Subline.app/Contents/MacOS/Subline",
            expected: "/Applications/Subline.app/Contents/MacOS/Subline"
        });
    });

    it("says so, and still shows the screen, when the helper cannot be repaired", async () => {
        const h = harness({
            inspect: { ok: true, value: installState("patched-by-us", "subline") },
            ensureHelper: { ok: false, error: fail("HELPER_REGISTRATION_FAILED", "launchctl refused.") }
        });
        const state = await h.flow.start();
        expect(state.step).toBe("already-installed");
        expect(state.detail).toContain("Background updates could not be turned on.");
        expect(state.detail).not.toContain("—");
        expect(h.logged.some(line => line.event === "helper.ensure-failed" && line.level === "error")).toBe(true);
    });

    it("never re-patches a working install", async () => {
        // Re-applying a good patch is a write to somebody else's application in
        // exchange for nothing, and the helper already repairs the one case
        // that needs it. So there is no action here that patches.
        const h = harness({ inspect: { ok: true, value: installState("patched-by-us", "subline") } });
        await toDetection(h);

        const after = await h.flow.send({ type: "finish" });
        expect(h.patchCalls).toHaveLength(0);
        expect(after.step).toBe("already-installed");
    });
});

/* ------------------------------------------------------------------------ *
 * Vencord / Equicord — detect, explain, let them choose
 * ------------------------------------------------------------------------ */

describe("an existing Vencord install", () => {
    it("explains what would happen and offers a choice", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "vencord") } });
        const state = await toDetection(h);
        expect(state.step).toBe("mod-conflict");
        expect(state.modName).toBe("Vencord");
        expect(state.detail).toContain("Vencord");
        expect(state.detail).toContain("stop loading");
        // 0.2.9 copy rules: no "plugin" on screen, also for another mod's add-ons.
        expect(state.detail).toBe(
            "Vencord is already installed in this Discord. If you continue, Subline replaces it, and any add-ons "
            + "and themes you set up there will stop loading. Discord's original files stay backed up either way."
        );
        expect(state.detail).not.toMatch(/\bplugins?\b/i);
        expect(state.actions).toEqual(["proceed-over-mod", "cancel"]);
    });

    it("does not patch unless the user says so", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "vencord") } });
        await toDetection(h);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("passes overwriteForeignMod only after the user agreed", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "equicord") } });
        await toDetection(h);
        await h.flow.send({ type: "proceed-over-mod" });
        await setLanguage(h.flow, "tr");
        expect(h.patchCalls[0]?.overwriteForeignMod).toBe(true);
    });

    it("cancelling changes nothing", async () => {
        const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "vencord") } });
        await toDetection(h);
        const state = await h.flow.send({ type: "cancel" });
        expect(state.step).toBe("cancelled");
        expect(state.detail).toContain("Discord is exactly as it was");
        expect(h.patchCalls).toHaveLength(0);
    });
});

/* ------------------------------------------------------------------------ *
 * Broken install / our own broken bundle
 * ------------------------------------------------------------------------ */

describe("a broken Discord install", () => {
    it("reports it with its own state and does not patch on top", async () => {
        const h = harness({ inspect: { ok: true, value: installState("broken") } });
        const state = await toDetection(h);
        expect(state.step).toBe("broken-install");
        expect(state.error?.code).toBe("BROKEN_INSTALL");
        expect(state.detail).toContain("Reinstall Discord");
        expect(h.patchCalls).toHaveLength(0);
    });

    it("reports an unreadable install path as broken rather than throwing", async () => {
        const h = harness({ inspect: { ok: false, error: fail("NOT_A_DISCORD_INSTALL", "not a Discord installation") } });
        const state = await toDetection(h);
        expect(state.step).toBe("broken-install");
    });
});

describe("our own mod bundle being broken", () => {
    it("is caught before the user is asked for anything", async () => {
        const h = harness({ bundle: { ok: false, error: fail("MOD_BUNDLE_INVALID", "The Subline mod bundle is not usable: renderer.js missing.") } });
        const state = await toDetection(h);
        expect(state.step).toBe("mod-bundle-invalid");
        expect(state.detail).toContain("Re-download Subline");
        expect(h.settingsOpened).toBe(0);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("is also caught if the copy into place fails later", async () => {
        const h = harness({
            installBundle: { ok: false, error: fail("MOD_BUNDLE_INVALID", "The Subline mod did not survive being copied.") }
        });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("patch-failed");
        expect(state.error?.code).toBe("MOD_BUNDLE_INVALID");
        expect(h.patchCalls).toHaveLength(0);
    });
});

/* ------------------------------------------------------------------------ *
 * §3 step 5 — Discord running
 * ------------------------------------------------------------------------ */

const DISCORD_PROCESS = { pid: 100, command: "/Applications/Discord.app/Contents/MacOS/Discord" };

describe("Discord running", () => {
    it("offers to quit it rather than patching underneath it", async () => {
        const h = harness({ processes: [[DISCORD_PROCESS]] });
        const state = await toQuitGate(h);
        expect(state.step).toBe("discord-running");
        expect(state.actions).toContain("quit-discord");
        expect(state.processes).toHaveLength(1);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("keeps process ids out of the screen and in the log (field test F4)", async () => {
        const h = harness({ processes: [[DISCORD_PROCESS, { ...DISCORD_PROCESS, pid: 12224 }]] });
        const state = await toQuitGate(h);
        expect(state.step).toBe("discord-running");
        expect(state.detail).not.toMatch(/\d{3,}/);
        expect(h.logged.find(line => line.event === "flow.discord-running")?.fields).toMatchObject({ pids: "100,12224" });
        // The renderer no longer draws a process line at all.
        const renderer = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "renderer", "renderer.ts"), "utf8");
        expect(renderer).not.toMatch(/Running as process|\.pid\b/);
    });

    it("continues once Discord has quit", async () => {
        const h = harness({ processes: [[DISCORD_PROCESS], [DISCORD_PROCESS], []] });
        await toQuitGate(h);
        const state = await h.flow.send({ type: "quit-discord" });
        expect(state.step).not.toBe("discord-running");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("forces the close in the SAME press when asking does not work", async () => {
        // CHANGED: this used to assert a second button and `forced === 0`. The
        // button says "Quit Discord for me", so closing Discord is what the user
        // already agreed to — a second screen to grant permission they just
        // gave is friction, not consent. On Windows the polite request nearly
        // always fails (closing the window only hides Discord in the tray), so
        // that second screen was the common path, not the rare one.
        let forced = 0;
        const h = harness({ forceQuit: async () => { forced += 1; } });
        let call = 0;
        // Present through the polite attempt, gone once it has been forced.
        h.ports.listProcesses = async () => (++call <= 5 ? [DISCORD_PROCESS] : []);
        await toQuitGate(h);

        const state = await h.flow.send({ type: "quit-discord" });
        expect(forced).toBe(1);
        expect(state.step).not.toBe("discord-running");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("asks before forcing — a Discord that quits politely is never killed", async () => {
        // The escalation is unchanged in substance: force is a fallback, not
        // the first move.
        let forced = 0;
        const h = harness({
            processes: [[DISCORD_PROCESS], [DISCORD_PROCESS], []],
            forceQuit: async () => { forced += 1; }
        });
        await toQuitGate(h);

        const state = await h.flow.send({ type: "quit-discord" });
        expect(state.step).not.toBe("discord-running");
        expect(h.patchCalls).toHaveLength(1);
        expect(forced).toBe(0);
    });

    it("stops after the forced close also fails, rather than looping", async () => {
        let forced = 0;
        const h = harness({ processes: [[DISCORD_PROCESS]], forceQuit: async () => { forced += 1; } });
        await toQuitGate(h);

        const state = await h.flow.send({ type: "quit-discord" });
        expect(state.step).toBe("quit-blocked");
        expect(state.quit?.forced).toBe(true);
        // Tried once. Something other than a cooperative Discord is holding
        // those files, and a button proven not to work is a dead end wearing a
        // way out.
        expect(forced).toBe(1);
        expect(state.actions).toEqual(["recheck", "cancel"]);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("recovers when the user quits Discord themselves", async () => {
        // Present until the blocked screen is reached, then gone — the user
        // quit it by hand while looking at it. A flag rather than a call count,
        // because the number of polls is an implementation detail and pinning
        // it made this test fail for a change that did not affect it.
        let stillRunning = true;
        const h = harness();
        h.ports.listProcesses = async () => (stillRunning ? [DISCORD_PROCESS] : []);
        await toQuitGate(h);

        const blocked = await h.flow.send({ type: "quit-discord" });
        expect(blocked.step).toBe("quit-blocked");

        stillRunning = false;
        const state = await h.flow.send({ type: "recheck" });
        expect(state.step).not.toBe("discord-running");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("escalates when the quit request itself fails, rather than stopping there", async () => {
        // CHANGED: this used to assert the run ended on `quit-failed`. A refused
        // request is exactly the case where the forced close is worth trying —
        // stopping at the refusal is what left Windows users at a dead end.
        let forced = 0;
        const h = harness({
            processes: [[DISCORD_PROCESS]],
            requestQuit: async () => { throw new Error("osascript refused"); },
            forceQuit: async () => { forced += 1; }
        });
        await toQuitGate(h);
        const state = await h.flow.send({ type: "quit-discord" });

        expect(forced).toBe(1);
        expect(state.step).toBe("quit-blocked");
        expect(state.quit?.forced).toBe(true);
    });

    it("ignores a Discord helper process — it is not the app", async () => {
        const helper = {
            pid: 101,
            command: "/Applications/Discord.app/Contents/Frameworks/Discord Helper (Renderer)"
        };
        const h = harness({ processes: [[helper]] });
        const state = await toQuitGate(h);
        expect(state.step).not.toBe("discord-running");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("catches a Discord that came back while the user was choosing a language", async () => {
        // Clear at step 5, running again by the time we write. Discord is in
        // Startup on most Windows machines and relaunches itself after an
        // update, and picking a language is not instant.
        const h = harness({ processes: [[], [DISCORD_PROCESS]] });
        const language = await toDetection(h);
        expect(language.step).toBe("choose-language");

        const state = await setLanguage(h.flow, "tr");
        // Back to the screen that explains what to do — not a write failure
        // that surfaces as an unexplained IO error on Windows.
        expect(state.step).toBe("discord-running");
        expect(h.patchCalls).toHaveLength(0);
    });
});

/* ------------------------------------------------------------------------ *
 * An update never asks the user to close Discord
 * ------------------------------------------------------------------------ */

const WINDOWS_DISCORD_PROCESS = {
    pid: 200,
    command: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.9044\\Discord.exe"
};

/** An install of ours carrying an older build id, which is what makes a run an update. */
function updatedInstallState(): InstallState {
    const marker = { pluginBuildId: "0000000000000000" } as unknown as InstallState["marker"];
    return { ...installState("patched-by-us", "subline"), marker };
}

describe("an update while Discord is running", () => {
    /**
     * The product rule, from the maker: an update must never ask the user to
     * quit Discord and must never quit it for them. "We do not control when
     * they want to quit." Someone updating already has a working Subline, and
     * interrupting their conversation to deliver an improvement they did not
     * ask for is the installer putting its schedule ahead of theirs.
     */
    it("macOS: applies it under the running Discord, with no quit screen and no launch", async () => {
        let quitRequests = 0;
        let forced = 0;
        const h = harness({
            platform: "darwin",
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true,
            processes: [[DISCORD_PROCESS]],
            requestQuit: async () => { quitRequests += 1; },
            forceQuit: async () => { forced += 1; }
        });
        const seen: FlowStep[] = [];
        h.flow.onChange = next => seen.push(next.step);

        const done = await h.flow.start();

        // The screen that asks is never reached, so the buttons that close
        // Discord are never even on offer.
        expect(seen).not.toContain("discord-running");
        expect(seen).not.toContain("quit-blocked");
        expect(quitRequests).toBe(0);
        expect(forced).toBe(0);

        // macOS lets the archive be renamed underneath a live Discord, so the
        // new build really is installed now.
        expect(h.patchCalls).toHaveLength(1);
        expect(h.helperInstalls).toBe(1);

        // Nothing to launch, and verifying would read the OLD build's beacon
        // and report a working install as somebody else's copy.
        expect(h.launched).toBe(0);
        expect(h.verifyCalls).toEqual([]);

        expect(done.step).toBe("done");
        expect(done.detail).toContain("next time you open Discord");
        expect(done.detail).toContain("No need to close Discord now");
        expect(done.actions).toEqual(["finish"]);
    });

    /**
     * Windows will not rename a file a running process holds open, so the
     * patch genuinely cannot happen now. It does not have to: `helper.ts`
     * compares the installed bundle against the marker Discord carries, gets
     * `build-changed`, and re-patches once `requireDiscordClosed` is satisfied.
     */
    it("Windows: stages the bundle and leaves the patch to the helper", async () => {
        let quitRequests = 0;
        let forced = 0;
        const h = harness({
            platform: "win32",
            permission: ["not-required"],
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true,
            processes: [[WINDOWS_DISCORD_PROCESS]],
            requestQuit: async () => { quitRequests += 1; },
            forceQuit: async () => { forced += 1; }
        });
        const seen: FlowStep[] = [];
        h.flow.onChange = next => seen.push(next.step);

        const done = await h.flow.start();

        expect(seen).not.toContain("discord-running");
        expect(quitRequests).toBe(0);
        expect(forced).toBe(0);

        // The bundle IS in place. That is what the helper acts on.
        expect(h.bundleInstalls).toBe(1);
        expect(h.patchCalls).toHaveLength(0);
        expect(h.helperInstalls).toBe(1);

        expect(h.launched).toBe(0);
        expect(h.verifyCalls).toEqual([]);

        expect(done.step).toBe("done");
        expect(done.detail).toContain("finishes on its own after you close Discord");
        expect(done.detail).toContain("No need to close Discord now");
        // Closing the window only hides Discord on Windows (field test 2026-10-12).
        expect(done.detail).toContain("right-click the Discord icon near the clock, choose Quit Discord");
        expect(done.actions).toEqual(["finish"]);
    });

    it("still launches and verifies when Discord is closed", async () => {
        // The skip belongs to a running Discord alone. With nothing open there
        // is something to launch and a beacon the new build will write, so the
        // update finishes exactly as it always did.
        const h = harness({
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true,
            processes: [[]]
        });

        const done = await h.flow.start();
        const settled = await h.flow.settled();

        expect(done.step).toBe("done");
        expect(h.patchCalls).toHaveLength(1);
        expect(h.launched).toBe(1);
        expect(h.verifyCalls).toHaveLength(1);
        expect(settled.detail).not.toContain("No need to close Discord now");
    });

    it("a FRESH install with Discord running still asks, because it has nothing to fall back on", async () => {
        const h = harness({ inspect: { ok: true, value: installState("unpatched") }, processes: [[DISCORD_PROCESS]] });
        const state = await toQuitGate(h);
        expect(state.step).toBe("discord-running");
        expect(state.actions).toContain("quit-discord");
        expect(h.patchCalls).toHaveLength(0);
    });
});

/* ------------------------------------------------------------------------ *
 * §4 — App Management
 * ------------------------------------------------------------------------ */

describe("the order: find Discord, language, quit Discord, patch", () => {
    it("saves the language and the install id BEFORE closing Discord", async () => {
        const h = harness({ processes: [[DISCORD_PROCESS]] });
        const language = await toDetection(h);
        expect(language.step).toBe("choose-language");
        const running = await h.flow.send({ type: "set-language", code: "tr" });
        expect(running.step).toBe("discord-running");
        expect(h.languageWrites).toEqual(["tr"]);
        expect(h.installIdWrites).toBe(1);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("a language that cannot be saved stays on the language screen, Discord untouched and unpatched", async () => {
        const h = harness({ processes: [[DISCORD_PROCESS]], setLanguage: { ok: false, error: fail("IO_ERROR", "settings are read-only") } });
        await toDetection(h);
        const state = await h.flow.send({ type: "set-language", code: "tr" });
        expect(state.step).toBe("choose-language");
        expect(state.error?.code).toBe("IO_ERROR");
        expect(h.steps).not.toContain("discord-running");
        expect(h.installIdWrites).toBe(0);
        expect(h.patchCalls).toHaveLength(0);
    });
});

describe("the installer only installs (0.2.8)", () => {
    it("a fresh install goes from the language straight to the install: no code screen, no purchase, no relay", async () => {
        const h = harness();
        await toDetection(h);
        const done = await setLanguage(h.flow, "tr");
        expect(done.step).toBe("done");
        expect(h.steps).toEqual(expect.not.arrayContaining(["choose-code", "activation-waiting", "activation-check-failed", "confirm-code"]));
        // The flow has no port that could reach the relay at all.
        expect(Object.keys(h.ports)).toEqual(expect.not.arrayContaining(["relay", "openCheckout", "setSublineCode", "savedSublineCode"]));
        expect(h.patchCalls).toHaveLength(1);
    });

    it("seeds the install id exactly once on a fresh install, after the language", async () => {
        const h = harness();
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(h.installIdWrites).toBe(1);
        const saved = h.logged.findIndex(entry => entry.event === "language.saved");
        const seeded = h.logged.findIndex(entry => entry.event === "install-id.ready");
        expect(saved).toBeGreaterThanOrEqual(0);
        expect(seeded).toBeGreaterThan(saved);
        // Never the id itself in the log.
        expect(JSON.stringify(h.logged)).not.toContain(TEST_INSTALL_ID);
    });

    it("an install id that cannot be written is logged with its cause and never stops the install", async () => {
        const h = harness({ ensureInstallId: { ok: false, error: { code: "IO_ERROR", message: "Could not save", path: "/s.json", cause: "EACCES" } } });
        await toDetection(h);
        const done = await setLanguage(h.flow, "tr");
        expect(done.step).toBe("done");
        const warned = h.logged.find(entry => entry.event === "install-id.failed");
        expect(warned?.level).toBe("warn");
        expect(warned?.fields.cause).toBe("EACCES");
        expect(warned?.fields.path).toBe("/s.json");
    });

    it("a double press on Continue on the language screen runs ONE install", async () => {
        const h = harness();
        const list = h.ports.listProcesses;
        h.ports.listProcesses = async () => { await new Promise(resolve => setTimeout(resolve, 5)); return list(); };
        await toDetection(h);
        await Promise.all([h.flow.send({ type: "set-language", code: "tr" }), h.flow.send({ type: "set-language", code: "tr" })]);
        await h.flow.settled();
        expect(h.languageWrites).toEqual(["tr"]);
        expect(h.installIdWrites).toBe(1);
        expect(h.patchCalls).toHaveLength(1);
        expect(h.launched).toBe(1);
        expect(h.logged.some(l => l.event === "flow.action.rejected" && l.fields.action === "set-language")).toBe(true);
    });

    it("the last screen offers Open Discord and Done once Subline is running, and says to press Link if Discord asks", async () => {
        // A new user: Subline loads, nothing translates until the account is linked.
        const h = harness({ verify: verification({ status: "loaded-idle", loaded: true, pending: false }) });
        await toDetection(h);
        // Shown at once: checking, no button yet (0.2.7 fix B, stay until proof).
        const checking = await h.flow.send({ type: "set-language", code: "tr" });
        expect(checking.step).toBe("done");
        expect(checking.busy).toBe(true);
        expect(checking.actions).toEqual([]);
        const done = await h.flow.settled();
        expect(done.step).toBe("done");
        expect(done.busy).toBe(false);
        expect(done.actions).toEqual(["open-discord", "finish"]);
        expect(done.detail).toContain("Subline is running in Discord.");
        expect(done.detail).toContain("If Discord asks you to link your Discord account, press **Link**.");
        expect(done.detail).not.toMatch(/—|free|trial|code|VcTranslate|Plugins/i);
    });

    it("Open Discord opens it again and stays on the last screen, without a second check", async () => {
        const h = harness();
        await toDetection(h);
        const done = await setLanguage(h.flow, "tr");
        const again = await h.flow.send({ type: "open-discord" });
        expect(h.launched).toBe(2);
        expect(again.step).toBe("done");
        expect(again.actions).toEqual(["open-discord", "finish"]);
        expect(again.detail).toBe(done.detail);
        expect(again.verification).toEqual(done.verification);
        expect(h.verifyCalls).toHaveLength(1);
    });

    it("Open Discord that fails says so on the last screen and logs why", async () => {
        const h = harness({ launches: [{ ok: true, value: true }, { ok: false, error: { code: "IO_ERROR", message: "Discord could not be started.", cause: "ENOENT" } }] });
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const failed = await h.flow.send({ type: "open-discord" });
        expect(failed.step).toBe("done");
        expect(failed.detail).toBe("Discord could not be started. Open Discord yourself.");
        expect(failed.actions).toEqual(["open-discord", "finish"]);
        const warned = h.logged.find(entry => entry.event === "discord.open-failed");
        expect(warned?.fields.cause).toBe("ENOENT");
    });

    it("an update finished under a running Discord offers only Done: Discord is already open", async () => {
        const marker = { pluginBuildId: "0000000000000000" } as unknown as InstallState["marker"];
        const st = { ...installState("patched-by-us", "subline"), marker };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true, processes: [[DISCORD_PROCESS]] });
        const state = await h.flow.start();
        expect(state.step).toBe("done");
        expect(state.actions).toEqual(["finish"]);
        expect(h.launched).toBe(0);
    });
});

describe("a machine that used Subline before (treated as an update)", () => {
    it("with no code: patched without the language step and without a new install id", async () => {
        const h = harness({ priorUse: true });
        const state = await toDetection(h);
        const settled = state.step === "done" ? await h.flow.settled() : state;
        expect(h.steps).not.toContain("choose-language");
        expect(h.installIdWrites).toBe(0);
        expect(h.languageWrites).toEqual([]);
        expect(h.patchCalls).toHaveLength(1);
        expect(settled.step).toBe("done");
    });

    it("keeps a saved code in use (the relay engine is re-selected), never rewritten", async () => {
        const h = harness({ priorUse: true, hasSublineCode: true });
        await toDetection(h);
        expect(h.engineReasserts).toBeGreaterThan(0);
        expect(h.installIdWrites).toBe(0);
    });

    it("still asks Discord to quit on a fresh patch (it is not a running-Discord update)", async () => {
        const h = harness({ priorUse: true, hasSublineCode: true, processes: [[DISCORD_PROCESS]] });
        const state = await toDetection(h);
        expect(state.step).toBe("discord-running");
    });

    // I3: on Windows a "closed" Discord hides behind the ^ near the clock.
    it("Windows: the close-Discord screen says where Discord is", async () => {
        const h = harness({ priorUse: true, hasSublineCode: true, platform: "win32", processes: [[WINDOWS_DISCORD_PROCESS]] });
        const state = await toDetection(h);
        expect(state.step).toBe("discord-running");
        expect(state.detail).toContain("Discord is still open in the background, behind the ^ near the clock.");
        expect(state.actions[0]).toBe("quit-discord");
    });

    it("Mac: the close-Discord screen keeps Mac wording", async () => {
        const h = harness({ priorUse: true, hasSublineCode: true, processes: [[DISCORD_PROCESS]] });
        const state = await toDetection(h);
        expect(state.detail).not.toMatch(/\^|clock|tray/);
    });

    // Owner decision (audit 2026-10-06 #38): "Also remove my settings and
    // code" keeps the install id, so a reinstall is this computer again. The
    // settings file is the real one the uninstall left, read and written by
    // the real functions.
    it("a reinstall after an uninstall with the box ticked is a fresh install that keeps its install id", async () => {
        const ID = "fedcba9876543210fedcba9876543210";
        const dir = mkdtempSync(join(tmpdir(), "subline-flow-reinstall-"));
        const path = join(dir, "settings.json");
        writeFileSync(path, JSON.stringify({ plugins: { [PLUGIN_SETTINGS_KEY]: {
            enabled: true, installId: ID, sublineCode: "slp_paid", engine: "relay", targetLang: "tr"
        } } }));
        expect(removePluginSettings(path)).toEqual({ ok: true, value: true });
        const h = harness({ priorUse: readPriorUse(path), hasSublineCode: readSublineCode(path) !== null });
        h.ports.ensureInstallId = () => {
            h.installIdWrites += 1;
            return ensureInstallId(path, () => "00000000000000000000000000000000");
        };
        h.ports.setLanguage = code => setTargetLanguage(path, code);
        await toDetection(h);
        // A fresh install again: the language is asked (it was removed).
        expect(h.flow.state.step).toBe("choose-language");
        const done = await setLanguage(h.flow, "tr");
        expect(done.step).toBe("done");
        expect(h.installIdWrites).toBe(1);
        expect(readInstallId(path)).toBe(ID);
        expect(readSublineCode(path)).toBeNull();
    });
});

describe("macOS App Management", () => {
    it("explains BEFORE attempting, rather than reporting a failed patch", async () => {
        const h = harness({ permission: ["blocked"] });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");

        expect(state.step).toBe("permission-explain");
        // Nothing was attempted: no patch, and the user has not yet been sent anywhere.
        expect(h.patchCalls).toHaveLength(0);
        expect(h.settingsOpened).toBe(0);
        // UPDATED with the copy: the screen is now three numbered steps with
        // the words to look for in `**bold**` (rendered as <strong> by
        // src/renderer/emphasis.ts). The assertions pin the BOLD words, because
        // the emphasis is the part a skimming user acts on. The old assertions
        // pinned sentences from two paragraphs that pre-empted Apple's "update
        // or delete other applications" wording before ever saying what to
        // click; that explanation went, the instruction stayed.
        expect(state.detail).toContain("**App Management**");
        expect(state.detail).toContain("**Subline**");
        expect(state.detail).toContain("**Continue**");
        // "Later" is still the right button and is still named, in bold now.
        expect(state.detail).toContain("**Later**");
        expect(state.detail).not.toContain("do not need to quit");
    });

    it("carries the exact deep link spec §4 names", async () => {
        const h = harness({ permission: ["blocked"] });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.permissionSettingsUrl)
            .toBe("x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles");
    });

    it("polls for the grant and continues automatically — no quit, no re-run", async () => {
        const h = harness({ permission: ["blocked", "blocked", "blocked", "granted"] });
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const state = await h.flow.send({ type: "next" });

        expect(state.step).toBe("done");
        expect(h.settingsOpened).toBe(1);
        expect(h.patchCalls).toHaveLength(1);
    });

    it("lets macOS finish talking before opening Discord on top of it", async () => {
        // A real run produced three interruptions at once: Apple's permission
        // dialog, the background-activity notification from registering the
        // LaunchAgent, and Discord relaunching. Each is fine alone; together
        // they read as the machine doing things to itself.
        const h = harness({ permission: ["blocked", "granted"] });
        await toDetection(h);
        await setLanguage(h.flow, "tr");

        const before = h.ports.now();
        await h.flow.send({ type: "next" });
        const elapsed = h.ports.now() - before;

        // The injected clock only moves when the flow sleeps, so any settle
        // pause is visible here and no real time is spent.
        expect(elapsed).toBeGreaterThanOrEqual(2_500);
        expect(h.launched).toBe(1);
    });

    it("does not pause for someone who already granted permission", async () => {
        // They see none of those dialogs, so a pause would cost them time in
        // exchange for nothing.
        const h = harness({ permission: ["granted"] });
        await toDetection(h);

        const before = h.ports.now();
        await setLanguage(h.flow, "tr");
        const elapsed = h.ports.now() - before;

        expect(elapsed).toBeLessThan(2_500);
        expect(h.launched).toBe(1);
    });

    it("shows ONE waiting screen: Turn on Subline, Later, carries on by itself", async () => {
        const h = harness({ permission: ["blocked", "blocked", "granted"] });
        const seen: FlowState[] = [];
        h.flow.onChange = next => { h.steps.push(next.step); seen.push(next); };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        await h.flow.send({ type: "next" });

        const waiting = seen.filter(state => state.step === "permission-waiting");
        expect(waiting).toHaveLength(1);
        expect(waiting[0]?.detail).toBe(
            "In the window that just opened, turn on **Subline**. If macOS asks to quit, choose **Later**. "
            + "Subline carries on by itself."
        );
        // "Open it again" and Cancel. No Try again, no primary Open System Settings.
        expect(waiting[0]?.actions).toEqual(["open-permission-settings", "cancel"]);
        expect(waiting.flatMap(state => state.actions).some(action => IS_PRIMARY[action])).toBe(false);
        expect(ACTION_LABELS["open-permission-settings"]).toBe("Open it again");
    });

    it("waits with no timeout: ten minutes of blocked, then the grant, and it carries on", async () => {
        // Field log 2026-09-24: the old 2-minute limit showed an error while
        // the user was still in System Settings.
        let calls = 0;
        const h = harness();
        h.ports.probePermission = () => (++calls > 601 ? "granted" : "blocked");
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const state = await h.flow.send({ type: "next" });
        const settled = state.step === "done" && h.flow.settled ? await h.flow.settled() : state;

        expect(settled.step).toBe("done");
        expect(h.steps).not.toContain("permission-failed");
        expect(h.settingsOpened).toBe(1);
        expect(h.patchCalls).toHaveLength(1);
    });

    it("logs the first attempt and every 30th, plus the result, not one line per probe", async () => {
        let calls = 0;
        const h = harness();
        h.ports.probePermission = () => (++calls > 95 ? "granted" : "blocked");
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        await h.flow.send({ type: "next" });

        const attempts = h.logged.filter(line => line.event === "permission.attempt").map(line => line.fields.attempt);
        // Probe 1 is the explain screen's own check; the wait's attempts count from its first probe.
        expect(attempts).toEqual([1, 30, 60, 90]);
        const result = h.logged.find(line => line.event === "permission.result");
        expect(result?.fields).toMatchObject({ status: "granted", attempts: 95, cancelled: false, failed: false });
    });

    it("Cancel stops the wait and nothing is patched, even if the grant lands right after", async () => {
        let calls = 0;
        const h = harness();
        h.ports.probePermission = () => {
            calls += 1;
            // Pressed while the 5th probe is running; the 6th would say granted.
            if (calls === 5) void h.flow.send({ type: "cancel" });
            return calls >= 6 ? "granted" : "blocked";
        };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const state = await h.flow.send({ type: "next" });

        expect(state.step).toBe("cancelled");
        expect(h.patchCalls).toHaveLength(0);
        expect(calls).toBe(5);
    });

    it("Cancel pressed during the very probe that says granted still means no patch", async () => {
        let calls = 0;
        const h = harness();
        h.ports.probePermission = () => {
            calls += 1;
            if (calls === 4) { void h.flow.send({ type: "cancel" }); return "granted"; }
            return "blocked";
        };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const state = await h.flow.send({ type: "next" });

        expect(state.step).toBe("cancelled");
        expect(h.patchCalls).toHaveLength(0);
    });

    it("Open it again re-opens the pane without leaving the waiting screen", async () => {
        let calls = 0;
        const h = harness();
        const during: FlowState[] = [];
        h.ports.probePermission = () => {
            calls += 1;
            if (calls === 3) void h.flow.send({ type: "open-permission-settings" }).then(state => during.push(state));
            return calls >= 6 ? "granted" : "blocked";
        };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        await h.flow.send({ type: "next" });

        expect(during[0]?.step).toBe("permission-waiting");
        expect(h.settingsOpened).toBe(2);
        expect(h.patchCalls).toHaveLength(1);
    });

    it("a check that keeps failing for another reason is a real error, with its cause and Try again", async () => {
        const h = harness({ permission: ["unknown"], permissionProbeError: "ENOENT: no such file or directory" });
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const state = await h.flow.send({ type: "next" });

        expect(state.step).toBe("permission-failed");
        expect(state.error?.code).toBe("IO_ERROR");
        expect(state.error?.cause).toBe("ENOENT: no such file or directory");
        expect(state.error?.path).toBe(INSTALL.resourcesPath);
        expect(state.actions).toEqual(["retry", "cancel"]);
        expect(state.detail).toContain("**Try again**");
        expect(h.logged.some(line => line.event === "permission.check-failed")).toBe(true);
    });

    it("Try again after a failed check waits again and carries on once it works", async () => {
        let calls = 0;
        const h = harness({ permissionProbeError: "EIO: i/o error" });
        h.ports.probePermission = () => (++calls > 40 ? "granted" : "unknown");
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const failed = await h.flow.send({ type: "next" });
        expect(failed.step).toBe("permission-failed");

        const state = await h.flow.send({ type: "retry" });
        const settled = state.step === "done" && h.flow.settled ? await h.flow.settled() : state;
        expect(settled.step).toBe("done");
        // The language was written once. Retrying does not re-ask for anything.
        expect(h.languageWrites).toEqual(["tr"]);
    });

    it("goes back to the permission screen if a patch is refused despite the probe", async () => {
        const h = harness({
            permission: ["granted"],
            patch: { ok: false, error: fail("PERMISSION_DENIED", "Not allowed to replace app.asar.") }
        });
        await toDetection(h);
        const failed = await setLanguage(h.flow, "tr");
        expect(failed.step).toBe("patch-failed");
        expect(failed.error?.code).toBe("PERMISSION_DENIED");

        const state = await h.flow.send({ type: "retry" });
        expect(state.step).toBe("permission-explain");
    });
});

/* ------------------------------------------------------------------------ *
 * §3 step 8 — patch failures
 * ------------------------------------------------------------------------ */

describe("patch failures", () => {
    it("says the rollback happened, so a failed install does not read as a broken Discord", async () => {
        const h = harness({
            patch: { ok: false, error: fail("VERIFICATION_FAILED", "Discord's app.asar did not match after writing it.") }
        });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("patch-failed");
        expect(state.error?.code).toBe("VERIFICATION_FAILED");
        expect(state.detail).toContain("put back exactly as it was");
    });

    it("does not claim a rollback for a failure that never wrote anything", async () => {
        const h = harness({ patch: { ok: false, error: fail("READ_ONLY_VOLUME", "Cannot write: the volume is read-only.") } });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.error?.code).toBe("READ_ONLY_VOLUME");
        expect(state.detail).not.toContain("put back exactly as it was");
    });

    it("names each distinct failure rather than showing one generic error", async () => {
        const codes: PatcherErrorCode[] = ["READ_ONLY_VOLUME", "IO_ERROR", "BROKEN_INSTALL", "FOREIGN_MOD_PRESENT"];
        for (const code of codes) {
            const h = harness({ patch: { ok: false, error: fail(code, `failure: ${code}`) } });
            await toDetection(h);
            const state = await setLanguage(h.flow, "tr");
            expect(state.step).toBe("patch-failed");
            expect(state.error?.code).toBe(code);
        }
    });

    it("retries the patch itself for a non-permission failure", async () => {
        let attempt = 0;
        const h = harness({
            patch: () => (++attempt === 1
                ? { ok: false, error: fail("IO_ERROR", "transient") }
                : { ok: true, value: patchReport() })
        });
        await toDetection(h);
        const failed = await setLanguage(h.flow, "tr");
        expect(failed.step).toBe("patch-failed");
        const state = await h.flow.send({ type: "retry" });
        expect(state.step).toBe("done");
    });

    it("never reaches done on a failed patch", async () => {
        const h = harness({ patch: { ok: false, error: fail("IO_ERROR", "nope") } });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).not.toBe("done");
        expect(isConfirmedSuccess(state)).toBe(false);
        expect(h.launched).toBe(0);
    });
});

/* ------------------------------------------------------------------------ *
 * §7 — verification that refuses to lie
 * ------------------------------------------------------------------------ */

describe("verification", () => {
    it("confirms only when a translation actually rendered", async () => {
        const h = harness({ verify: verification({ status: "translating-approx", confirmed: true, loaded: true, tier: "approx" }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(isConfirmedSuccess(state)).toBe(true);
    });

    it("does NOT claim success when the mod never reported in", async () => {
        const h = harness({ verify: verification({ status: "not-loaded", summary: "…never reported in from Discord…" }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("done");
        expect(isConfirmedSuccess(state)).toBe(false);
        expect(state.verification?.status).toBe("not-loaded");
    });

    it("distinguishes 'nothing to translate yet' from 'loaded and erroring'", async () => {
        const idle = harness({ verify: verification({ status: "loaded-idle", loaded: true }) });
        await toDetection(idle);
        const idleState = await setLanguage(idle.flow, "tr");
        expect(idleState.verification?.status).toBe("loaded-idle");
        expect(idleState.verification?.loaded).toBe(true);
        expect(isConfirmedSuccess(idleState)).toBe(false);

        const erroring = harness({ verify: verification({ status: "loaded-erroring", loaded: true, errorCode: "engine-error" }) });
        await toDetection(erroring);
        const erroringState = await setLanguage(erroring.flow, "tr");
        expect(erroringState.verification?.status).toBe("loaded-erroring");
        expect(erroringState.verification?.errorCode).toBe("engine-error");
        expect(isConfirmedSuccess(erroringState)).toBe(false);
    });

    it("does not confirm somebody else's copy of the plugin", async () => {
        const h = harness({ verify: verification({ status: "foreign-beacon", identity: "mismatch" }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(isConfirmedSuccess(state)).toBe(false);
        expect(state.verification?.identity).toBe("mismatch");
    });

    it("does not confirm a beacon that names no build at all", async () => {
        const h = harness({ verify: verification({ status: "unidentified-beacon", identity: "absent" }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(isConfirmedSuccess(state)).toBe(false);
    });

    it("does not confirm a stale beacon from a previous install", async () => {
        const h = harness({ verify: verification({ status: "stale-beacon", stale: true }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(isConfirmedSuccess(state)).toBe(false);
    });

    it("does not confirm a mod that translates but renders nothing", async () => {
        const h = harness({ verify: verification({ status: "translating-not-rendering", loaded: true }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(isConfirmedSuccess(state)).toBe(false);
    });

    it("shows verifyOnce's own sentence, unedited, once Subline is running", async () => {
        const summary = "Subline is running, but its last translation failed.";
        const h = harness({ verify: verification({ status: "loaded-erroring", loaded: true, summary }) });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.detail).toBe(summary);
    });

    it("treats reaching the last screen as success only when confirmed is true", async () => {
        for (const confirmed of [true, false]) {
            const h = harness({ verify: verification({ confirmed, loaded: true }) });
            await toDetection(h);
            const state = await setLanguage(h.flow, "tr");
            expect(state.step).toBe("done");
            expect(isConfirmedSuccess(state)).toBe(confirmed);
        }
    });
});

describe("Discord failing to launch", () => {
    it("is its own state, and still lets verification proceed", async () => {
        const h = harness({ launch: { ok: false, error: fail("IO_ERROR", "Could not start Discord.") } });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("launch-failed");
        expect(state.detail).toContain("Subline is installed");
        expect(state.actions).toContain("skip-launch");

        const done = await h.flow.send({ type: "skip-launch" });
        expect(done.step).toBe("done");
    });

    it("does not confirm success merely because the patch succeeded", async () => {
        const h = harness({ launch: { ok: false, error: fail("IO_ERROR", "Could not start Discord.") } });
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(isConfirmedSuccess(state)).toBe(false);
    });
});

/* ------------------------------------------------------------------------ *
 * The machine itself
 * ------------------------------------------------------------------------ */

describe("the machine", () => {
    it("ignores an action the current state did not offer", async () => {
        const h = harness();
        const before = h.flow.state;
        const after = await setLanguage(h.flow, "tr");
        expect(after.step).toBe(before.step);
        expect(h.logged.some(entry => entry.event === "flow.action.rejected")).toBe(true);
    });

    it("can be cancelled from every state that offers it, and patches nothing", async () => {
        const h = harness();
        await toDetection(h);
        const state = await h.flow.send({ type: "cancel" });
        expect(state.step).toBe("cancelled");
        // CHANGED: was toEqual([]). A terminal screen with no action at all
        // left the window's title bar as the only exit, which on a screen whose
        // job is reassurance reads as being stuck.
        expect(state.actions).toEqual(["finish"]);
    });

    it("notifies a subscriber on every transition", async () => {
        const h = harness();
        const seen: string[] = [];
        h.flow.onChange = next => seen.push(next.step);
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(seen).toContain("detecting");
        expect(seen).toContain("choose-language");
        expect(seen).toContain("patching");
        // No "verifying" screen any more: the last screen shows at once and the
        // confirmation arrives as a second "done" transition (see settled()).
        expect(seen).not.toContain("verifying");
        expect(seen.filter(step => step === "done").length).toBeGreaterThanOrEqual(2);
    });

    it("logs every state and never logs anything resembling message text", async () => {
        const h = harness();
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const events = h.logged.map(entry => entry.event);
        expect(events).toContain("flow.state");
        expect(events).toContain("patch.ok");
        expect(events).toContain("verify.result");
        for (const entry of h.logged) {
            for (const key of Object.keys(entry.fields)) {
                expect(["text", "content", "message", "translation"]).not.toContain(key);
            }
        }
    });

    it("shows a busy state while long operations run", async () => {
        const h = harness();
        const seen: FlowState[] = [];
        h.flow.onChange = next => seen.push({ ...next });
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(seen.some(s => s.step === "patching" && s.busy)).toBe(true);
        // The last screen is busy only while it checks that Subline started
        // (fix B, 2026-10-13: stay until proof), and never once it has proof.
        expect(seen.some(s => s.step === "done" && s.busy && s.detail.includes("Checking"))).toBe(true);
        expect(seen.at(-1)?.busy).toBe(false);
        expect(seen.at(-1)?.actions).toEqual(["open-discord", "finish"]);
    });
});

describe("every screen the flow can reach", () => {
    /**
     * Drives the flow into as many states as the scripted ports allow and
     * checks a property of each one, rather than of a table in isolation.
     */
    async function statesReached(): Promise<FlowState[]> {
        const seen: FlowState[] = [];
        const record = (h: Harness) => { for (const s of h.steps) void s; };

        const runs: Array<() => Promise<void>> = [
            async () => { const h = harness(); seen.push(await h.flow.start()); },
            async () => { const h = harness(); seen.push(await toDetection(h)); },
            async () => { const h = harness({ installs: { ok: false, error: fail("DISCORD_NOT_FOUND") } });
                          seen.push(await toDetection(h)); },
            async () => { const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "betterdiscord") } });
                          seen.push(await toDetection(h)); },
            async () => { const h = harness({ inspect: { ok: true, value: installState("patched-by-other", "vencord") } });
                          seen.push(await toDetection(h)); },
            async () => { const h = harness({ processes: [[DISCORD_PROCESS]] });
                          seen.push(await toDetection(h));
                          seen.push(await h.flow.send({ type: "quit-discord" })); },
            // The raw answer is the last screen while it checks (busy, no
            // button, fix B); what the user is left with is the settled one.
            async () => { const h = harness(); await toDetection(h);
                          const sent = await h.flow.send({ type: "set-language", code: "tr" });
                          seen.push(sent.step === "done" ? await h.flow.settled() : sent); },
            async () => { const h = harness({ permission: ["blocked"] }); await toDetection(h);
                          seen.push(await setLanguage(h.flow, "tr")); },
            async () => { const h = harness({ patch: { ok: false, error: fail("IO_ERROR") } });
                          await toDetection(h); seen.push(await setLanguage(h.flow, "tr")); },
            async () => { const h = harness({ installHelper: [{ ok: false, error: fail("HELPER_REGISTRATION_FAILED") }] });
                          await toDetection(h); seen.push(await setLanguage(h.flow, "tr")); },
            async () => { const h = harness({ launch: { ok: false, error: fail("IO_ERROR") } });
                          await toDetection(h); seen.push(await setLanguage(h.flow, "tr")); },
            async () => { const h = harness(); await toDetection(h);
                          seen.push(await setLanguage(h.flow, "tr")); },
            async () => { const h = harness(); seen.push(await h.flow.send({ type: "cancel" })); },
            async () => { const h = harness({ permission: ["unknown"] }); await toDetection(h);
                          await setLanguage(h.flow, "tr"); seen.push(await h.flow.send({ type: "next" })); },
            async () => { const h = harness({ permission: ["blocked", "blocked", "granted"] });
                          h.flow.onChange = state => { if (state.step === "permission-waiting") seen.push(state); };
                          await toDetection(h); await setLanguage(h.flow, "tr"); await h.flow.send({ type: "next" }); }
        ];
        for (const run of runs) await run();
        void record;
        return seen;
    }

    it("offers at most one filled button", async () => {
        // The rule the renderer only stated in a comment. Two primaries on one
        // screen means two recommended actions, which is none.
        for (const state of await statesReached()) {
            const primaries = state.actions.filter(action => IS_PRIMARY[action]);
            expect(primaries.length, `${state.step}: ${primaries.join(", ")}`).toBeLessThanOrEqual(1);
        }
    });

    it("gives every offered action a label", async () => {
        for (const state of await statesReached()) {
            for (const action of state.actions) {
                expect(ACTION_LABELS[action], `${state.step}/${action}`).toBeTruthy();
            }
        }
    });

    it("always leaves a way out", async () => {
        // No screen may be a dead end: every one offers at least one action, and
        // the terminal ones offer the way to close.
        for (const state of await statesReached()) {
            expect(state.actions.length, state.step).toBeGreaterThan(0);
        }
    });
});

/* ------------------------------------------------------------------------ *
 * Worst cases (the 0.2.1 pass): each test fails on the code before its fix.
 * ------------------------------------------------------------------------ */

describe("worst cases", () => {
    const tick = () => new Promise(resolve => setImmediate(resolve));

    it("Windows: a PERMISSION_DENIED patch failure never leads to the macOS permission screen", async () => {
        let attempt = 0;
        const h = harness({
            platform: "win32",
            permission: ["not-required"],
            patch: () => (++attempt === 1
                ? { ok: false, error: fail("PERMISSION_DENIED", "Not allowed") }
                : { ok: true, value: patchReport() })
        });
        await toDetection(h);
        const failed = await setLanguage(h.flow, "tr");
        expect(failed.step).toBe("patch-failed");
        const next = await h.flow.send({ type: "retry" });
        expect(next.step).not.toBe("permission-explain");
        expect(h.steps).not.toContain("permission-explain");
        expect(h.settingsOpened).toBe(0);
        expect(attempt).toBe(2);
    });

    it("macOS: a Discord this account cannot write ends on an error with Try again at once, never a wait", async () => {
        let probes = 0;
        const h = harness({ permission: ["not-writable"] });
        const probe = h.ports.probePermission;
        h.ports.probePermission = install => { probes += 1; return probe(install); };
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("permission-failed");
        expect(state.actions).toEqual(["retry", "cancel"]);
        expect(state.detail).toContain("Mac account");
        expect(probes).toBe(1);
        expect(h.steps).not.toContain("permission-waiting");
        expect(h.settingsOpened).toBe(0);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("abort() during the permission wait: the grant that arrives next starts no patch and no helper", async () => {
        const h = harness();
        let probes = 0;
        h.ports.probePermission = () => {
            probes += 1;
            if (probes === 3) void h.flow.abort();
            return probes >= 4 ? "granted" : "blocked";
        };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(h.flow.state.step).toBe("permission-explain");
        const pending = h.flow.send({ type: "next" });
        await pending;
        await h.flow.abort();
        expect(h.patchCalls).toHaveLength(0);
        expect(h.helperInstalls).toBe(0);
        expect(h.flow.state.step).toBe("cancelled");
    });

    it("abort() while the helper is being registered waits for it, and Discord is not launched after", async () => {
        const h = harness();
        let release!: () => void;
        h.ports.installHelper = () => {
            h.helperInstalls += 1;
            return new Promise(resolve => {
                release = () => resolve({ ok: true, value: { applicable: true, installed: true, label: "x", path: "x" } });
            });
        };
        await toDetection(h);
        const pending = h.flow.send({ type: "set-language", code: "tr" });
        for (let i = 0; i < 200 && h.helperInstalls === 0; i++) await tick();
        expect(h.helperInstalls).toBe(1);
        let aborted = false;
        const abort = h.flow.abort().then(() => { aborted = true; });
        await tick();
        expect(aborted).toBe(false);
        release();
        await abort;
        await pending;
        expect(aborted).toBe(true);
        expect(h.launched).toBe(0);
    });

    it("a Discord another Mac account set up is never \"already set up\", and is not patched from here", async () => {
        const otherLoader = "/Users/other/Library/Application Support/Subline/mod/patcher.js";
        const patched: InstallState = {
            ...installState("patched-by-us"),
            mod: "subline",
            loaderPath: otherLoader,
            marker: { loaderPath: otherLoader, pluginBuildId: BUILD_ID } as InstallState["marker"]
        };
        const h = harness({ inspect: { ok: true, value: patched } });
        h.ports.isOtherAccountLoader = path => path.startsWith("/Users/other/");
        expect((await h.flow.start()).step).toBe("welcome");
        const state = await toDetection(h);
        expect(state.step).toBe("other-account");
        expect(state.actions).toEqual(["recheck", "cancel"]);
        expect(state.detail).toBe("Another account on this Mac set up Subline for this Discord. Only that account can change it.");
        expect(h.patchCalls).toHaveLength(0);
        expect(h.helperEnsures).toBe(0);
    });

    it("remembers every Discord it patches, so Uninstall and the helper can find a hand-picked one", async () => {
        const h = harness();
        const remembered: string[] = [];
        h.ports.rememberPatchedInstall = install => { remembered.push(install.rootPath); };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(remembered).toEqual([INSTALL.rootPath]);
    });
});

/* ------------------------------------------------------------------------ *
 * Audit 2026-10-06 #24: Subline opened straight off the .dmg (or a
 * translocated copy) registers a helper that dies when the image is ejected.
 * The flow asks for a move to Applications BEFORE anything is written.
 * ------------------------------------------------------------------------ */
describe("running from the disk image", () => {
    const TEMPORARY = { ok: true as const, value: { stable: false, path: "/Volumes/Subline/Subline.app", reason: "disk-image" } };
    const STABLE = { ok: true as const, value: { stable: true, path: "/Applications/Subline.app", reason: null } };

    it("stops on the move screen before anything is patched, and Try again re-checks", async () => {
        const h = harness();
        let answer: Result<{ stable: boolean; path: string; reason: string | null }> = TEMPORARY;
        let checks = 0;
        h.ports.appLocation = async () => { checks++; return answer; };
        await toDetection(h);
        const state = await setLanguage(h.flow, "tr");
        expect(state.step).toBe("move-to-applications");
        expect(state.actions).toEqual(["move-to-applications", "retry", "cancel"]);
        expect(state.detail).toBe(
            "Subline is running from the disk image. It can only keep Discord repaired from your Applications folder. "
            + "Move it there, then open it again."
        );
        expect(state.detail).not.toContain("—");
        expect(h.patchCalls).toHaveLength(0);
        expect(h.helperInstalls).toBe(0);

        // Still on the disk image: the same screen, nothing written, no loop.
        const again = await h.flow.send({ type: "retry" });
        expect(again.step).toBe("move-to-applications");
        expect(h.patchCalls).toHaveLength(0);
        expect(checks).toBe(2);

        answer = STABLE;
        const done = await h.flow.send({ type: "retry" });
        expect(done.step).not.toBe("move-to-applications");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("the move button asks to move the app; a refused move says so and stays", async () => {
        const h = harness();
        h.ports.appLocation = async () => TEMPORARY;
        let moves = 0;
        let moved: Result<boolean> = { ok: true, value: false };
        h.ports.moveToApplications = async () => { moves++; return moved; };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        const refused = await h.flow.send({ type: "move-to-applications" });
        expect(moves).toBe(1);
        expect(refused.step).toBe("move-to-applications");
        expect(refused.detail).toBe(
            "Subline could not move itself. Drag Subline from the disk image into your Applications folder, then open it from there."
        );
        expect(h.patchCalls).toHaveLength(0);

        moved = { ok: true, value: true };
        const moving = await h.flow.send({ type: "move-to-applications" });
        expect(moves).toBe(2);
        expect(moving.step).toBe("move-to-applications");
        expect(moving.busy).toBe(true);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("is a macOS question only", async () => {
        const h = harness({ platform: "win32" });
        let checks = 0;
        h.ports.appLocation = async () => { checks++; return TEMPORARY; };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(checks).toBe(0);
        expect(h.patchCalls).toHaveLength(1);
    });

    it("already set up, but run from the disk image: says background repair is off", async () => {
        const h = harness({
            inspect: { ok: true, value: installState("patched-by-us", "subline") },
            ensureHelper: {
                ok: true,
                value: { action: "skipped", reason: "running-from-temporary-location", registered: null, expected: "/Volumes/Subline/Subline.app" }
            }
        });
        const state = await h.flow.start();
        expect(state.step).toBe("already-installed");
        expect(state.detail).not.toContain("Updates are handled in the background.");
        expect(state.detail).toContain(
            "Background repair is off because Subline is running from the disk image. Move Subline to your Applications folder and open it from there."
        );
    });
});

/* ------------------------------------------------------------------------ *
 * Install audit 2026-10-06, ownership family: states the flow must not call
 * "already set up" or "broken" when the install can be repaired.
 * ------------------------------------------------------------------------ */

describe("audit: repairable states are repaired, not reported", () => {
    it("#26/#44: an interrupted patch (app.asar gone, original in _app.asar) takes the install path and is patched", async () => {
        const st = { ...installState("broken"), reason: "asar-missing-backup-present" as const };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const seen: string[] = [];
        h.flow.onChange = next => seen.push(next.step);
        const after = await toDetection(h);
        expect(seen).not.toContain("broken-install");
        // The normal install path: a fresh user is asked the language next.
        expect(after.step).toBe("choose-language");
    });

    it("#26/#44: a broken install that cannot be repaired still stops on its own screen", async () => {
        const st = { ...installState("broken"), reason: "our-patch-without-backup" as const };
        const h = harness({ inspect: { ok: true, value: st } });
        const state = await toDetection(h);
        expect(state.step).toBe("broken-install");
        expect(h.patchCalls).toHaveLength(0);
    });

    it("#4: Subline's files missing behind our stub is an update, not 'already set up'", async () => {
        const st = { ...installState("patched-by-us", "subline"), warnings: ["loader-missing" as const] };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const first = await h.flow.start();
        expect(first.step).not.toBe("already-installed");
        expect(h.patchCalls.length).toBeGreaterThan(0);
    });

    it("#4: an older stub form is an update, so the stub is rewritten while Discord is closed", async () => {
        const st = { ...installState("patched-by-us", "subline"), stubForm: "legacy" as const };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const first = await h.flow.start();
        expect(first.step).not.toBe("already-installed");
        expect(h.patchCalls.length).toBeGreaterThan(0);
    });

    it("#9: our stub shadowed by BetterDiscord shows the blocked screen saying Subline is installed, and patches nothing", async () => {
        const st = { ...installState("patched-by-us", "subline"), warnings: ["shadowed-by-unpacked-app" as const], shadowedBy: "betterdiscord" as const };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const first = await h.flow.start();
        expect(first.step).toBe("betterdiscord-blocked");
        expect(first.detail).toContain("Subline is installed");
        expect(first.detail).toContain("uninstall Subline");
        expect(h.patchCalls).toHaveLength(0);
    });

    it("#30: a stale marker is an update (the patch rewrites only the marker)", async () => {
        const st = { ...installState("patched-by-us", "subline"), warnings: ["marker-stale" as const] };
        const h = harness({ inspect: { ok: true, value: st }, hasSublineCode: true });
        const first = await h.flow.start();
        expect(first.step).not.toBe("already-installed");
        expect(h.patchCalls.length).toBeGreaterThan(0);
    });
});

// Audit #49: the helper's first run must already know the Discord is ours.
describe("the helper's memory is seeded before the helper is registered", () => {
    it("rememberPatchedInstall gets the patch's Discord version and build, before installHelper", async () => {
        const h = harness();
        const order: string[] = [];
        let seen: { discordVersion: string | null; buildId: string } | undefined;
        h.ports.rememberPatchedInstall = (_install, patched) => { order.push("remember"); seen = patched; };
        const realInstall = h.ports.installHelper;
        h.ports.installHelper = async () => { order.push("installHelper"); return realInstall(); };
        await toDetection(h);
        await setLanguage(h.flow, "tr");
        expect(order.indexOf("remember")).toBeGreaterThanOrEqual(0);
        expect(order.indexOf("remember")).toBeLessThan(order.indexOf("installHelper"));
        expect(seen?.buildId).toBe(BUILD_ID);
    });
});

/* ------------------------------------------------------------------------ *
 * Part 2 of the 0.2.3 installer fixes (audit 2026-10-06, field test I5-I7)
 * ------------------------------------------------------------------------ */

const WIN_OLD: DiscordInstall = {
    branch: "stable",
    rootPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.1",
    stableId: "C:\\Users\\x\\AppData\\Local\\Discord",
    resourcesPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.1\\resources",
    asarPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.1\\resources\\app.asar",
    backupPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.1\\resources\\_app.asar",
    buildInfoPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.1\\resources\\build_info.json",
    fromExplicitPath: false
};
const WIN_NEW: DiscordInstall = {
    ...WIN_OLD,
    rootPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.2",
    resourcesPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.2\\resources",
    asarPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.2\\resources\\app.asar",
    backupPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.2\\resources\\_app.asar",
    buildInfoPath: "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.2\\resources\\build_info.json"
};

describe("an older installer over a newer Subline (audit #12)", () => {
    const older: ModBundle = { ...BUNDLE, buildId: "aaaaaaaaaaaaaaaa", pluginVersion: "0.2.0" };
    const newerOnDisk: ModBundle = { ...BUNDLE, buildId: "bbbbbbbbbbbbbbbb", pluginVersion: "0.2.1" };

    it("never downgrades: says so, patches nothing, installs nothing", async () => {
        const h = harness({
            bundle: { ok: true, value: older },
            installedBundle: { ok: true, value: newerOnDisk },
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true
        });
        const first = await h.flow.start();
        expect(first.step).toBe("already-installed");
        expect(first.detail).toContain("A newer Subline (0.2.1) is already installed.");
        expect(first.actions).toEqual(["finish"]);
        expect(h.patchCalls).toHaveLength(0);
        expect(h.bundleInstalls).toBe(0);
        expect(h.helperInstalls).toBe(0);
        expect(h.helperEnsures).toBe(0);
        expect(h.logged.some(line => line.event === "flow.newer-installed" && line.fields.installed === "0.2.1" && line.fields.shipped === "0.2.0")).toBe(true);
    });

    it("also when the marker is gone (the stub still names the loader)", async () => {
        const state: InstallState = { ...installState("patched-by-us", "subline"), marker: null, warnings: ["marker-missing"] };
        const h = harness({
            bundle: { ok: true, value: older },
            installedBundle: { ok: true, value: newerOnDisk },
            inspect: { ok: true, value: state },
            hasSublineCode: true
        });
        expect((await h.flow.start()).step).toBe("already-installed");
        expect(h.patchCalls).toHaveLength(0);
    });

    it("an unreadable installed bundle is 'cannot say': the update goes ahead", async () => {
        const h = harness({
            bundle: { ok: true, value: older },
            installedBundle: { ok: false, error: fail("MOD_BUNDLE_INVALID") },
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true
        });
        await h.flow.start();
        await h.flow.settled();
        expect(h.patchCalls).toHaveLength(1);
    });

    it("the same version with another build id (a dogfood build) updates", async () => {
        const h = harness({
            bundle: { ok: true, value: { ...older, pluginVersion: "0.2.1" } },
            installedBundle: { ok: true, value: newerOnDisk },
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true
        });
        await h.flow.start();
        await h.flow.settled();
        expect(h.patchCalls).toHaveLength(1);
    });
});

/*
 * FIELD BUG 2026-12-11 (owner's Mac): a new Subline.app shipped a new
 * patcher.js under the SAME build id (701801aba4790db3). The flow compared
 * build ids only, said "already set up", and the old patcher.js stayed;
 * Discord's desktop_core loader ran it and Discord started without Subline.
 */
describe("the same build id with other bytes is an update (field bug 2026-12-11)", () => {
    const digest = (c: string) => ({ bytes: 1000, sha256: c.repeat(64) });
    const manifestWith = (patcher: string): ModBundle["manifest"] => ({
        format: 1,
        product: "subline",
        buildId: BUILD_ID,
        pluginVersion: "0.1.0",
        vencord: { repository: "r", commit: "1a8c3b71bbfaeb195a7f402458b6b68b0ccea7ef", version: "1.15.0" },
        builtAt: "",
        entries: { "patcher.js": digest(patcher), "preload.js": digest("b"), "renderer.js": digest("c") }
    });
    const shippedNew: ModBundle = { ...BUNDLE, manifest: manifestWith("e") };
    const installedOld: ModBundle = { ...BUNDLE, manifest: manifestWith("0") };
    const sameIdState = (): InstallState => ({
        ...installState("patched-by-us", "subline"),
        marker: { pluginBuildId: BUILD_ID, loaderPath: `${RUNTIME_MOD_DIR}/patcher.js` } as InstallState["marker"]
    });

    it("another patcher.js under the same build id: not 'already set up', the bundle is copied and patched", async () => {
        const h = harness({
            bundle: { ok: true, value: shippedNew },
            installedBundle: { ok: true, value: installedOld },
            inspect: { ok: true, value: sameIdState() },
            hasSublineCode: true
        });
        const first = await h.flow.start();
        await h.flow.settled();
        expect(first.step).not.toBe("already-installed");
        expect(h.bundleInstalls).toBe(1);
        expect(h.patchCalls).toHaveLength(1);
        expect(h.logged.some(line => line.event === "flow.update-detected" && line.fields.reason === "content")).toBe(true);
    });

    it("the same bytes: 'already set up', nothing copied or patched", async () => {
        const h = harness({
            bundle: { ok: true, value: shippedNew },
            installedBundle: { ok: true, value: { ...BUNDLE, manifest: manifestWith("e") } },
            inspect: { ok: true, value: sameIdState() }
        });
        expect((await h.flow.start()).step).toBe("already-installed");
        expect(h.bundleInstalls).toBe(0);
        expect(h.patchCalls).toHaveLength(0);
    });

    it("the bundle Discord loads is unusable (a file missing or not its digest): the update repairs it", async () => {
        const h = harness({
            bundle: { ok: true, value: shippedNew },
            installedBundle: { ok: false, error: fail("MOD_BUNDLE_INVALID") },
            inspect: { ok: true, value: sameIdState() },
            hasSublineCode: true
        });
        const first = await h.flow.start();
        await h.flow.settled();
        expect(first.step).not.toBe("already-installed");
        expect(h.bundleInstalls).toBe(1);
        expect(h.logged.some(line => line.event === "flow.update-detected" && line.fields.reason === "unusable")).toBe(true);
    });

    it("an older shipped version with other bytes is still never a downgrade", async () => {
        const h = harness({
            bundle: { ok: true, value: { ...shippedNew, pluginVersion: "0.0.9" } },
            installedBundle: { ok: true, value: installedOld },
            inspect: { ok: true, value: sameIdState() }
        });
        const first = await h.flow.start();
        expect(first.step).toBe("already-installed");
        expect(first.detail).toContain("A newer Subline (0.1.0) is already installed.");
        expect(h.bundleInstalls).toBe(0);
    });
});

describe("every patched Discord is remembered (audit #15)", () => {
    it("already set up: remembered on the way to the screen", async () => {
        const state: InstallState = { ...installState("patched-by-us", "subline"), marker: { pluginBuildId: BUILD_ID } as InstallState["marker"] };
        const h = harness({ inspect: { ok: true, value: state } });
        expect((await h.flow.start()).step).toBe("already-installed");
        expect(h.remembered).toEqual([INSTALL.rootPath]);
    });

    it("another account's Discord is never remembered", async () => {
        const state: InstallState = { ...installState("patched-by-us", "subline"), loaderPath: "/Users/other/Library/Application Support/Subline/mod/patcher.js" };
        const h = harness({ inspect: { ok: true, value: state } });
        h.ports.isOtherAccountLoader = () => true;
        await h.flow.start();
        await toDetection(h);
        expect(h.remembered).toEqual([]);
    });

    it("Windows staged update: remembered, and the marker written at once when the stub already loads this bundle (audit #11)", async () => {
        const h = harness({
            platform: "win32",
            permission: ["not-required"],
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true,
            processes: [[WINDOWS_DISCORD_PROCESS]],
            adopt: { ok: true, value: { pluginBuildId: BUILD_ID, discordVersion: "1.0.9044" } }
        });
        const done = await h.flow.start();
        expect(h.remembered).toContain(INSTALL.rootPath);
        expect(h.adoptCalls).toBe(1);
        expect(h.patchCalls).toHaveLength(0);
        expect(done.step).toBe("done");
        expect(done.detail).toContain("It starts the next time you open Discord");
        expect(done.detail).not.toContain("after you close Discord");
    });

    it("Windows staged update where the stub loads another Subline path: stays staged, never fails", async () => {
        const h = harness({
            platform: "win32",
            permission: ["not-required"],
            inspect: { ok: true, value: updatedInstallState() },
            hasSublineCode: true,
            processes: [[WINDOWS_DISCORD_PROCESS]],
            adopt: { ok: false, error: fail("NOT_ADOPTABLE") }
        });
        const done = await h.flow.start();
        expect(done.step).toBe("done");
        expect(done.detail).toContain("finishes on its own after you close Discord");
        expect(h.helperInstalls).toBe(1);
    });
});

describe("Discord moved while the installer waited (audit #23)", () => {
    it("patches and launches the folder Discord runs now, same stable id", async () => {
        const h = harness({
            platform: "win32",
            permission: ["not-required"],
            installs: [{ ok: true, value: [WIN_OLD] }, { ok: true, value: [WIN_OLD] }, { ok: true, value: [WIN_NEW] }]
        });
        await h.flow.start();
        await toDetection(h);
        await setLanguage(h.flow);
        expect(h.patchTargets).toEqual([WIN_NEW.rootPath]);
        expect(h.remembered).toContain(WIN_NEW.rootPath);
        expect(h.launchedTargets).toEqual([WIN_NEW.rootPath]);
        expect(h.logged.some(line => line.event === "patch.target-moved")).toBe(true);
    });

    it("that Discord is gone: a named failure, never a patch of the old folder", async () => {
        const h = harness({
            platform: "win32",
            permission: ["not-required"],
            installs: [{ ok: true, value: [WIN_OLD] }, { ok: true, value: [WIN_OLD] }, { ok: true, value: [] }]
        });
        await h.flow.start();
        await toDetection(h);
        const failed = await setLanguage(h.flow);
        expect(failed.step).toBe("patch-failed");
        expect(failed.error?.code).toBe("DISCORD_MOVED");
        expect(h.patchCalls).toHaveLength(0);
        expect(h.bundleInstalls).toBe(0);
    });
});

describe("patch-failed names the remedy (audit #13, #16)", () => {
    it("FILE_IN_USE right after Discord was seen closed: a scan, not Discord", async () => {
        const h = harness({ platform: "win32", permission: ["not-required"], patch: { ok: false, error: fail("FILE_IN_USE", "Cannot install the new app.asar: another program still has Discord's files open.") } });
        await toDetection(h);
        const failed = await setLanguage(h.flow);
        expect(failed.step).toBe("patch-failed");
        expect(failed.detail).toBe("Another program, often antivirus, is still scanning Discord's files. Wait a few seconds and press Try again.");
    });

    it("a verification failure on the backup says reinstall Discord, not 'report this'", async () => {
        const h = harness({ patch: { ok: false, error: { code: "VERIFICATION_FAILED", message: "The preserved _app.asar is not Discord's original archive. Discord was restored to how it was before.", path: INSTALL.backupPath } } });
        await toDetection(h);
        const failed = await setLanguage(h.flow);
        expect(failed.detail).toContain("Reinstall Discord from discord.com, then run Subline again.");
        expect(failed.detail).not.toContain("Please report this");
    });
});

describe("Discord's own updater is waited for before the patch (audit #23)", () => {
    it("still unpacking for a few looks: waits, then patches", async () => {
        const h = harness({ platform: "win32", permission: ["not-required"], updaterRunning: [true, true, false] });
        await toDetection(h);
        const done = await setLanguage(h.flow);
        expect(done.step).toBe("done");
        expect(h.patchCalls).toHaveLength(1);
    });

    it("still running after a minute: nothing is written, and Try again is offered", async () => {
        const h = harness({ platform: "win32", permission: ["not-required"], updaterRunning: [true] });
        await toDetection(h);
        const failed = await setLanguage(h.flow);
        expect(failed.step).toBe("patch-failed");
        expect(failed.detail).toBe("Discord is still installing an update. Wait a minute and press Try again.");
        expect(failed.actions).toContain("retry");
        expect(h.patchCalls).toHaveLength(0);
        expect(h.bundleInstalls).toBe(0);
    });
});

/* ------------------------------------------------------------------------ *
 * A setup is finished only when Subline is seen running in Discord
 * (first customer, 2026-10-13: fixes A and B)
 * ------------------------------------------------------------------------ */

describe("a setup is finished only when Subline is seen running in Discord", () => {
    const patchedByUs = () => ({
        ...installState("patched-by-us", "subline"),
        marker: { pluginBuildId: BUILD_ID, patchedAt: "2026-10-13T15:39:13Z" } as unknown as InstallState["marker"]
    });
    /** Wires the unfinished-setup ports to an in-memory record, and counts writes. */
    function withUnfinished(h: Harness, initial: string | null) {
        const record = { stableId: initial, writes: [] as string[], clears: 0 };
        h.ports.unfinishedInstall = () => record.stableId === null ? null : { stableId: record.stableId, at: 1 };
        h.ports.rememberUnfinishedInstall = id => { record.stableId = id; record.writes.push(id); };
        h.ports.clearUnfinishedInstall = () => { record.stableId = null; record.clears++; };
        return record;
    }
    const loaded = () => verification({ status: "loaded-idle", loaded: true, pending: false });
    const notLoaded = () => verification({ status: "not-loaded", loaded: false, pending: false, summary: "never reported" });

    describe("A: a run cut off before Subline was seen carries on", () => {
        it("Discord closed: no 'already set up'; it starts Discord, checks, and the setup is finished", async () => {
            const h = harness({ inspect: { ok: true, value: patchedByUs() }, verify: loaded() });
            const record = withUnfinished(h, INSTALL.stableId);
            const first = await h.flow.start();
            expect(first.step).not.toBe("already-installed");
            const final = await h.flow.settled();
            expect(h.launched).toBe(1);
            expect(h.verifyCalls).toHaveLength(1);
            expect(final.step).toBe("done");
            expect(final.detail).toContain("Subline is running in Discord");
            expect(final.actions).toEqual(["open-discord", "finish"]);
            expect(record.stableId).toBeNull();
            expect(h.logged.some(l => l.event === "flow.resume-unfinished")).toBe(true);
        });

        it("Discord open (started without Subline): asks to restart it, then starts it and checks", async () => {
            // One look for the proof (resume), one at the quit gate, then closed.
            const h = harness({ inspect: { ok: true, value: patchedByUs() }, processes: [[DISCORD_PROCESS], [DISCORD_PROCESS], []], verify: loaded() });
            withUnfinished(h, INSTALL.stableId);
            const gate = await h.flow.start();
            expect(gate.step).toBe("discord-running");
            expect(gate.detail).toContain("started without it");
            expect(gate.actions).toContain("quit-discord");
            expect(h.launched).toBe(0);
            await h.flow.send({ type: "quit-discord" });
            const final = await h.flow.settled();
            expect(h.launched).toBe(1);
            expect(final.detail).toContain("Subline is running in Discord");
        });

        it("Discord open and Subline already proven running in it: the setup is finished, no restart", async () => {
            const h = harness({ inspect: { ok: true, value: patchedByUs() }, processes: [[DISCORD_PROCESS]] });
            const record = withUnfinished(h, INSTALL.stableId);
            h.ports.readBeacon = () => ({ ok: true, value: { buildId: BUILD_ID, loadedAt: Date.parse("2026-10-13T15:40:00Z") } as unknown as Beacon });
            const state = await h.flow.start();
            expect(state.step).toBe("already-installed");
            expect(state.detail).toMatch(/^Subline is running in Discord\. /);
            expect(state.detail).not.toContain("Open Discord");
            expect(record.stableId).toBeNull();
            expect(h.launched).toBe(0);
        });

        it("Discord open, Subline's report is from BEFORE the patch: asks to restart it", async () => {
            const h = harness({ inspect: { ok: true, value: patchedByUs() }, processes: [[DISCORD_PROCESS]] });
            const record = withUnfinished(h, INSTALL.stableId);
            h.ports.readBeacon = () => ({ ok: true, value: { buildId: BUILD_ID, loadedAt: Date.parse("2026-10-13T15:00:00Z") } as unknown as Beacon });
            const state = await h.flow.start();
            expect(state.step).toBe("discord-running");
            expect(state.detail).toContain("started without it");
            expect(record.stableId).toBe(INSTALL.stableId);
        });

        it("a Discord update already removed Subline: patches it again, starts Discord, checks", async () => {
            const h = harness({ inspect: { ok: true, value: installState("unpatched") }, verify: loaded() });
            withUnfinished(h, INSTALL.stableId);
            await h.flow.start();
            const final = await h.flow.settled();
            expect(h.patchCalls).toHaveLength(1);
            expect(h.launched).toBe(1);
            expect(final.detail).toContain("Subline is running in Discord");
        });

        it("an unfinished setup of ANOTHER Discord does not change this one's screen", async () => {
            const h = harness({ inspect: { ok: true, value: patchedByUs() } });
            withUnfinished(h, "/Applications/Some Other Discord.app");
            expect((await h.flow.start()).step).toBe("already-installed");
            expect(h.launched).toBe(0);
        });

        it("a fresh install marks the setup unfinished right after the patch", async () => {
            const h = harness({ verify: notLoaded() });
            const record = withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            await h.flow.settled();
            expect(record.writes[0]).toBe(INSTALL.stableId);
            // Never seen running: the mark stays, so the next run carries on.
            expect(record.stableId).toBe(INSTALL.stableId);
        });
    });

    describe("B: the installer stays until proof, and repairs a Discord that started without Subline", () => {
        it("says 'checking' and offers no Finish until Subline reports from Discord", async () => {
            const h = harness({ verify: loaded() });
            withUnfinished(h, null);
            const seen: FlowState[] = [];
            h.flow.onChange = next => seen.push({ ...next });
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            await h.flow.settled();
            const checking = seen.find(s => s.step === "done" && s.detail.includes("Checking"));
            expect(checking?.actions).toEqual([]);
            expect(seen.at(-1)?.detail).toContain("Subline is running in Discord");
            expect(seen.at(-1)?.actions).toEqual(["open-discord", "finish"]);
        });

        it("not running after the first start: patches again, restarts Discord, and then it runs", async () => {
            const h = harness();
            const record = withUnfinished(h, null);
            const reports = [notLoaded(), loaded()];
            h.ports.verify = async options => {
                const report = reports.shift() ?? loaded();
                options.onProgress?.(report);
                return report;
            };
            const seen: FlowState[] = [];
            h.flow.onChange = next => seen.push({ ...next });
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            const final = await h.flow.settled();
            expect(seen.some(s => s.detail.includes("Adding Subline to Discord again"))).toBe(true);
            expect(h.patchCalls).toHaveLength(2);
            expect(h.launched).toBe(2);
            expect(final.detail).toContain("Subline is running in Discord");
            expect(record.stableId).toBeNull();
            expect(h.logged.some(l => l.event === "verify.recover")).toBe(true);
        });

        it("never running: two repairs, then one plain instruction with the support address, and the mark stays", async () => {
            const h = harness({ verify: notLoaded() });
            const record = withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            const final = await h.flow.settled();
            expect(h.launched).toBe(3);
            expect(h.patchCalls).toHaveLength(3);
            expect(final.step).toBe("done");
            expect(final.busy).toBe(false);
            expect(final.actions).toEqual(["open-discord", "finish"]);
            expect(final.detail).toContain("did not start in Discord");
            expect(final.detail).toContain("support@subline.page");
            expect(final.detail).not.toContain("running in Discord");
            expect(record.stableId).toBe(INSTALL.stableId);
        });

        it("a repair never quits Discord behind the user's back: it asks with the quit gate", async () => {
            const h = harness({ processes: [[], [], [DISCORD_PROCESS]], verify: notLoaded() });
            withUnfinished(h, null);
            const quits: string[] = [];
            h.ports.requestQuit = async () => { quits.push("asked"); };
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            const gate = await h.flow.settled();
            expect(gate.step).toBe("discord-running");
            expect(gate.detail).toContain("started without it");
            expect(gate.actions).toContain("quit-discord");
            expect(quits).toEqual([]);
        });

        it("an UPDATE whose Discord started without Subline: the repair asks to restart, never 'no need to close Discord'", async () => {
            const older = { ...installState("patched-by-us", "subline"), marker: { pluginBuildId: "0000000000000000" } as unknown as InstallState["marker"] };
            const h = harness({ inspect: { ok: true, value: older }, hasSublineCode: true, processes: [[], [], [DISCORD_PROCESS]], verify: notLoaded() });
            withUnfinished(h, null);
            await h.flow.start();
            const final = await h.flow.settled();
            expect(h.launched).toBe(1);
            expect(final.step).toBe("discord-running");
            expect(final.detail).toContain("started without it");
            expect(final.detail).not.toContain("No need to close Discord");
        });

        it("Subline running as a NEWER build (the helper updated meanwhile) is running: no repair", async () => {
            const h = harness({ verify: verification({ status: "foreign-beacon", loaded: false, identity: "foreign" as never }) });
            const record = withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            const final = await h.flow.settled();
            expect(h.launched).toBe(1);
            expect(final.detail).toContain("Subline is running in Discord");
            expect(record.stableId).toBeNull();
        });

        it("Cancel after the patch never says 'nothing was changed'", async () => {
            const h = harness({ processes: [[], [], [DISCORD_PROCESS]], verify: notLoaded() });
            withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            await h.flow.settled();
            const cancelled = await h.flow.send({ type: "cancel" });
            expect(cancelled.detail).toContain("setup did not finish");
            expect(cancelled.detail).not.toContain("Nothing was changed");
        });

        // 0.2.8: a new user buys inside Discord, after the installer. "Your
        // purchase is safe" is said only where there can be a purchase.
        it("a new user is never told their purchase is safe: there is none yet", async () => {
            const h = harness({ verify: notLoaded() });
            withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            const final = await h.flow.settled();
            expect(final.detail).toContain("did not start in Discord");
            expect(final.detail).not.toContain("purchase");
        });

        for (const [name, script] of [
            ["settings show Subline was used here", { priorUse: true }],
            ["a code is saved", { hasSublineCode: true }]
        ] as const) {
            it(`${name}: the never-started screen says the purchase is safe`, async () => {
                const h = harness({ ...script, verify: notLoaded() });
                withUnfinished(h, null);
                await toDetection(h);
                await setLanguage(h.flow, "tr");
                const final = await h.flow.settled();
                expect(final.detail).toContain("did not start in Discord");
                expect(final.detail).toContain("Your purchase is safe.");
            });
        }

        it("the settings cannot be read: the purchase line stays (a payer is never left without it)", async () => {
            const h = harness({ verify: notLoaded() });
            withUnfinished(h, null);
            await toDetection(h);
            h.ports.priorSublineUse = () => { throw new Error("EACCES"); };
            await setLanguage(h.flow, "tr");
            const final = await h.flow.settled();
            expect(final.detail).toContain("Your purchase is safe.");
        });

        it("while it checks, Open Discord is not offered and a stale press is ignored", async () => {
            const h = harness();
            withUnfinished(h, null);
            let report: (r: VerificationReport) => void = () => {};
            h.ports.verify = () => new Promise<VerificationReport>(resolve => { report = resolve; });
            await toDetection(h);
            const checking = await h.flow.send({ type: "set-language", code: "tr" });
            expect(checking.busy).toBe(true);
            expect(checking.actions).toEqual([]);
            const ignored = await h.flow.send({ type: "open-discord" });
            expect(h.launched).toBe(1);
            expect(ignored.step).toBe("done");
            expect(ignored.actions).toEqual([]);
            expect(h.logged.some(l => l.event === "flow.action.rejected" && l.fields.action === "open-discord")).toBe(true);
            report(loaded());
            const final = await h.flow.settled();
            expect(final.actions).toEqual(["open-discord", "finish"]);
        });

        it("never started: Open Discord is offered next to Done and opens it without a new check", async () => {
            const h = harness({ verify: notLoaded() });
            withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            const final = await h.flow.settled();
            expect(final.actions).toEqual(["open-discord", "finish"]);
            const calls = h.verifyCalls.length;
            const again = await h.flow.send({ type: "open-discord" });
            expect(h.launched).toBe(4);
            expect(again.detail).toBe(final.detail);
            expect(h.verifyCalls).toHaveLength(calls);
        });

        it("Windows: the instruction names the icon near the clock", async () => {
            const h = harness({ platform: "win32", verify: notLoaded() });
            withUnfinished(h, null);
            await toDetection(h);
            await setLanguage(h.flow, "tr");
            expect((await h.flow.settled()).detail).toContain("near the clock");
        });
    });
});
