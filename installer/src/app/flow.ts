/**
 * The install flow (spec §3), as an explicit state machine.
 *
 * ## Why a machine, and why every failure is a state
 *
 * Spec §3: "every step below is a screen with a state, because every one of them
 * can fail and each failure needs its own explanation." Spec §7 goes further and
 * requires a NAMED error per failure, not a generic thrown one, because the
 * remedies genuinely differ — App Management has a deep link and a poll, a
 * read-only volume has neither, and BetterDiscord has no remedy we can offer at
 * all.
 *
 * So there is no `throw` in this file. Every outcome, including every disaster,
 * is a `FlowState` with a `step`, a sentence, and the list of things the user
 * may do next. The renderer draws that list; it does not decide it. That is what
 * makes "BetterDiscord offers no way to proceed" a property this module can be
 * TESTED for rather than a button somebody remembered not to add.
 *
 * ## Testable without Electron
 *
 * Everything the flow does to the machine — locating, inspecting, probing
 * permission, listing processes, patching, launching, verifying — arrives
 * through `FlowPorts`. The machine itself does no I/O. A flow that could only be
 * exercised by hand would not be exercised.
 *
 * ## The two orderings that are not arbitrary
 *
 *  1. **Permission is explained before it is attempted** (§4). Discovering App
 *     Management by failing a patch is what turned one step into a dead end
 *     three times during development.
 *  2. **Verification is the last step, and its answer is allowed to be "we
 *     cannot confirm"** (§7). `done` is reached with whatever the beacon
 *     honestly supports. Nothing in this file sets a success flag; it carries
 *     `verifyOnce`'s report, and that module's rule is that only a painted
 *     subtitle confirms.
 */

import type { InstalledModBundle } from "./modInstall.js";
import type { AppManagementReport, AppManagementStatus } from "./appManagement.js";
import { appManagementSummary, awaitAppManagement, isLoggedAttempt } from "./appManagement.js";
import type { QuitReport, RunningProcess } from "./discordProcess.js";
import { findDiscordProcesses, quitDiscord } from "./discordProcess.js";
import { defaultLanguage, endonymOf, languageOptions } from "./language.js";
import type { EnsureRelayEngineReport, LanguageOption, SetTargetLanguageReport } from "./language.js";
import type { ModBundle } from "../bundle/bundle.js";
import { bundleContentIdOf, sameBundleBytes } from "../bundle/bundle.js";
import { compareVersions } from "../patcher/compareVersions.js";
import type { DiscordBranch, DiscordInstall } from "../patcher/locate.js";
import type { PatchReport } from "../patcher/patch.js";
import type { PatcherError, Result } from "../patcher/result.js";
import type { InstallState } from "../patcher/state.js";
import type { Beacon } from "../verify/beacon.js";
import type { AwaitVerifyOptions, VerificationReport } from "../verify/verify.js";

/**
 * How long to let macOS finish talking before opening Discord (see `launch`).
 *
 * Long enough that Apple's permission dialog and the background-activity
 * notification are not still arriving when a Discord window appears; short
 * enough that nobody reads it as the installer having hung. Only applied to
 * users who actually went through the permission step.
 */
const SETTLE_BEFORE_LAUNCH_MS = 2_500;
/** Repairs after Subline did not start in the Discord we opened, before the screen says what to do (fix B). */
const MAX_RECOVERY_ROUNDS = 2;
/** After quitting Discord to repair it: time for Discord's own updater to finish replacing its files. */
const RECOVERY_SETTLE_MS = 5_000;


/**
 * Everything a `PatcherError` knows, as log fields.
 *
 * One function rather than a hand-written object at each call site, because the
 * hand-written ones all drifted the same way: they logged `code` and dropped
 * `path` and `cause`. `cause` is where Node's errno lives, so a real Windows
 * install failed with `IO_ERROR` on screen AND `IO_ERROR` in the diagnostics
 * bundle — the log knew no more than the screenshot, and the actual reason took
 * three rounds and a PowerShell probe to find.
 *
 * Every failure log in this file goes through here. Adding a new one that does
 * not is the regression to watch for.
 */
function errorFields(error: PatcherError): Record<string, string | null> {
    return {
        code: error.code,
        message: error.message,
        path: error.path ?? null,
        cause: error.cause ?? null
    };
}

/* ------------------------------------------------------------------------ *
 * States
 * ------------------------------------------------------------------------ */

export type FlowStep =
    /*
     * §3 step 1: what this is. 0.2.9 is AI only: the second screen, the two
     * plans (the old fast tier with Automatic, ✦ on top), is gone. The plan is shown
     * inside Discord, on the ✦ button.
     */
    | "welcome"
    /* §3 step 3–4: find Discord, work out what is already there. */
    | "detecting"
    | "discord-not-found"
    | "choose-install"
    | "mod-bundle-invalid"
    | "broken-install"
    | "betterdiscord-blocked"
    | "mod-conflict"
    /**
     * Already ours, and working. Reached by simply opening the app again — most
     * often right after macOS's App Management prompt makes Subline quit and
     * reopen, which it does whether or not the install already succeeded.
     * Without this the flow walked the whole install again: quit Discord,
     * pick a language, ask for permission, re-patch. All of it pointless, and
     * all of it asking the user to redo work that was already done.
     */
    | "already-installed"
    /**
     * Discord carries Subline, but pointing at ANOTHER Mac account's copy of
     * it. Patching it again from this account would point it here and break
     * Discord for the other account (it cannot read this home folder). So this
     * is a refusal with a recheck, like BetterDiscord.
     */
    | "other-account"
    /* §3 step 5. */
    | "discord-running"
    | "quit-blocked"
    /* §3 step 6 / §3a. */
    | "choose-language"
    /* §3 step 7 / §4. */
    | "permission-explain"
    /** One waiting screen, no timeout: it lasts until the grant or a Cancel. */
    | "permission-waiting"
    /**
     * The permission CHECK itself kept failing (not "macOS is still blocking
     * us", which is just waiting). The only error the permission step has.
     */
    | "permission-failed"
    /** macOS: Subline runs off the .dmg or a translocated copy; asked to move first (audit #24). */
    | "move-to-applications"
    /* §3 step 8. */
    | "patching"
    | "patch-failed"
    /* §3 step 8b: the background helper. */
    | "installing-helper"
    | "helper-failed"
    /* §3 step 9 / §7. */
    | "launching"
    | "launch-failed"
    | "verifying"
    | "done"
    /* The user stopped. Not a failure. */
    | "cancelled"
    /** Something threw that nobody expected (app/failure.ts). Done is the only action. */
    | "failed";

export type FlowActionType =
    | "next"
    | "cancel"
    | "pick-path"
    | "choose-install"
    | "proceed-over-mod"
    | "quit-discord"
    | "force-quit-discord"
    | "recheck"
    | "set-language"
    | "open-permission-settings"
    | "move-to-applications"
    | "retry"
    | "skip-helper"
    | "skip-launch"
    /** The last screen: open Discord (again). Never repeats the install or the check. */
    | "open-discord"
    | "finish";

export type FlowAction =
    | { type: "next" }
    | { type: "cancel" }
    | { type: "pick-path"; path: string }
    | { type: "choose-install"; rootPath: string }
    | { type: "proceed-over-mod" }
    | { type: "quit-discord" }
    | { type: "force-quit-discord" }
    | { type: "recheck" }
    | { type: "set-language"; code: string }
    | { type: "open-permission-settings" }
    | { type: "move-to-applications" }
    | { type: "retry" }
    | { type: "skip-helper" }
    | { type: "skip-launch" }
    | { type: "open-discord" }
    | { type: "finish" };

export interface FlowState {
    step: FlowStep;
    /** One sentence the UI shows verbatim. */
    detail: string;
    /** Exactly what the user may do from here. The UI renders this; it never invents a button. */
    actions: FlowActionType[];
    /** True while an operation is in flight and the UI should show progress. */
    busy: boolean;
    /** The named failure, when this state is one. */
    error: PatcherError | null;

    /* Per-step payloads. Optional rather than a strict union so the renderer can
     * read them without narrowing on every field it might want to show. */
    installs?: DiscordInstall[];
    install?: DiscordInstall;
    installState?: InstallState;
    /** Which foreign mod was found, for `mod-conflict` / `betterdiscord-blocked`. */
    modName?: string;
    processes?: RunningProcess[];
    quit?: QuitReport;
    languages?: LanguageOption[];
    /** The pre-filled reading language (§3a) — a bare code. */
    language?: string;
    languageEndonym?: string;
    permission?: AppManagementReport;
    permissionStatus?: AppManagementStatus;
    /** Deep link to the exact System Settings pane (§4). */
    permissionSettingsUrl?: string;
    bundle?: ModBundle;
    patch?: PatchReport;
    /** What happened to the background helper (§3 step 8b). */
    helper?: HelperInstallOutcome;
    verification?: VerificationReport;
    searchedPaths?: string[];
}

/**
 * The result of §3 step 8b — installing the thing that keeps the install alive.
 *
 * `applicable: false` is the honest answer on a platform where Subline has no
 * background helper yet. Spec §5's Windows Scheduled Task is not built, and
 * reporting "installed" for something that does not exist there would make the
 * one screen that could tell a user their install will not repair itself say the
 * opposite.
 */
export interface HelperInstallOutcome {
    applicable: boolean;
    /** True when a background agent is registered right now — confirmed, not assumed. */
    installed: boolean;
    label: string | null;
    /** The LaunchAgent plist, for the diagnostics view. */
    path: string | null;
}

/** What `ensureHelper` found and did. */
export interface HelperEnsureReport {
    /** `unchanged`: already runs this app. `repaired`: re-registered. `skipped`: nothing to check here. */
    action: "unchanged" | "repaired" | "skipped";
    /** Why it was re-registered or skipped: `missing`, `points-elsewhere`, `not-loaded`, ... */
    reason: string | null;
    /** The executable the registration named before, when it could be read. */
    registered: string | null;
    /** The executable it should name: the one running now. */
    expected: string | null;
}

/* ------------------------------------------------------------------------ *
 * Ports — every piece of I/O, injected
 * ------------------------------------------------------------------------ */

export interface FlowLogger {
    info(event: string, fields?: Record<string, string | number | boolean | null | undefined>): void;
    warn(event: string, fields?: Record<string, string | number | boolean | null | undefined>): void;
    error(event: string, fields?: Record<string, string | number | boolean | null | undefined>): void;
}

/** patch-failed lines that replace the raw error (audit 2026-10-06 #13, #16). */
export const PATCH_FAILED_COPY = {
    scanning: "Another program, often antivirus, is still scanning Discord's files. Wait a few seconds and press Try again.",
    reinstall: "Reinstall Discord from discord.com, then run Subline again.",
    updating: "Discord is still installing an update. Wait a minute and press Try again."
} as const;

/** The move-to-Applications screen (audit 2026-10-06 #24). Plain sentences, no dashes. */
export const MOVE_COPY = {
    title: "Move Subline to Applications first",
    body: "Subline is running from the disk image. It can only keep Discord repaired from your Applications folder. "
        + "Move it there, then open it again.",
    moving: "Moving Subline to your Applications folder. It opens again from there.",
    moveFailed: "Subline could not move itself. Drag Subline from the disk image into your Applications folder, "
        + "then open it from there.",
    helperOff: "Background repair is off because Subline is running from the disk image. Move Subline to your "
        + "Applications folder and open it from there."
} as const;

export interface FlowPorts {
    platform: NodeJS.Platform;
    productVersion: string;
    log: FlowLogger;
    now(): number;
    sleep(ms: number): Promise<void>;

    /** Validate the bundle we ship, before anything else is promised. */
    inspectShippedBundle(): Result<ModBundle>;
    /** Copy it to its runtime location and report what is now there. */
    installModBundle(): Result<InstalledModBundle>;

    locate(explicitPaths?: readonly string[]): Result<DiscordInstall[]>;
    inspect(install: DiscordInstall): Result<InstallState>;

    listProcesses(): Promise<readonly RunningProcess[]>;
    requestQuit(branch: DiscordBranch): Promise<void>;
    /** Only ever reached from the explicit force-quit-discord action. */
    forceQuit(branch: DiscordBranch): Promise<void>;

    probePermission(install: DiscordInstall): AppManagementStatus;
    /** Why the last probe came back `unknown` (errno and message), for the error screen. */
    lastPermissionProbeError?(): string | null;
    openPermissionSettings(): Promise<void>;
    permissionSettingsUrl: string;

    discordLocale(): string | null;
    systemLocale(): string | null;
    setLanguage(code: string): Result<SetTargetLanguageReport>;
    /** Whether the saved settings already hold a Subline code (from an earlier version). Read only. */
    hasSublineCode(): boolean;
    /** Select the relay engine if something else (or nothing) is selected (0.2.9: always). Never touches the code. */
    ensureRelayEngine(): Result<EnsureRelayEngineReport>;

    /*
     * THE INSTALLER ONLY INSTALLS (spec 0.2.8). Linking the Discord account and
     * the plan both happen inside Discord, so nothing here talks to the relay:
     * the flow has no port that could. It seeds the settings the plugin reads
     * (the language with `enabled`, the install id) and nothing else.
     */
    /**
     * Whether the settings show Subline was used here before (language.ts
     * readPriorUse). Such a machine is an update: no language question, and
     * never a new install id. Read only.
     */
    priorSublineUse(): boolean;
    /**
     * The install id, created and written into the settings if there is none.
     * Every Discord account here uses it until a confirmed link binds it to
     * one account; the others then get fresh ids (installId.ts, no takeover).
     */
    ensureInstallId(): Result<string>;

    patch(install: DiscordInstall, options: { modBundleDir: string; overwriteForeignMod: boolean }): Result<PatchReport>;
    /**
     * Remember a Discord this run patched (patched-installs.json), so Uninstall
     * and the helper find it again even when it is not where detection looks
     * (a hand-picked PTB, Canary or unusual folder). Never fails the install.
     */
    rememberPatchedInstall?(install: DiscordInstall, patched?: { discordVersion: string | null; buildId: string }): void;
    /**
     * True when a loader path lives in ANOTHER user's home folder: the Discord
     * was set up by another account on this computer.
     */
    isOtherAccountLoader?(loaderPath: string): boolean;
    /**
     * §3 step 8b. REQUIRED, and that is the entire point of this port existing.
     *
     * Before this, `helper:install` was an IPC handler no flow state ever called,
     * so a real install got no helper at all — and spec §6 says a product with no
     * helper dies quietly the first time Discord updates. A port the flow always
     * calls is the difference between "the feature exists" and "the feature runs".
     */
    installHelper(): Promise<Result<HelperInstallOutcome>>;
    /**
     * Make sure the registered helper runs THIS app, and re-register it if not.
     *
     * Field evidence: a LaunchAgent pointing at an app path that no longer
     * existed, and "Subline is already set up" leaving it that way, so the
     * helper could never run. Called on every launch that reaches that screen.
     */
    ensureHelper(): Promise<Result<HelperEnsureReport>>;
    /**
     * macOS: is Subline running from somewhere the helper can keep using?
     * Not from the mounted .dmg or a Gatekeeper-translocated copy: a helper
     * registered there runs once and then never again (audit 2026-10-06 #24).
     * Absent: always stable (Windows, tests that do not care).
     */
    appLocation?(): Promise<Result<{ stable: boolean; path: string; reason: string | null }>>;
    /** Electron's app.moveToApplicationsFolder(). True: the move worked and the app is relaunching. */
    moveToApplications?(): Promise<Result<boolean>>;
    launchDiscord(install: DiscordInstall): Promise<Result<true>>;
    verify(options: AwaitVerifyOptions): Promise<VerificationReport>;
    /**
     * The status file the RUNNING plugin writes (its build id). Lets "already
     * set up" say when Discord still runs an older build than the one on disk
     * (field test 2026-10-12). Absent or unreadable: no claim either way.
     */
    readBeacon?(): Result<Beacon | null>;

    /**
     * Read the Subline bundle a patched Discord loads (the folder its loader
     * lives in), for the version it carries (audit 2026-10-06 #12). An error
     * means "cannot say", never a reason to block.
     */
    inspectInstalledBundle?(dir: string): Result<ModBundle>;
    /**
     * Windows: is Discord's own updater (its Update.exe) running for this
     * Discord right now? A forced quit can land while it is still unpacking
     * a new app folder (audit 2026-10-06 #23). Absent: never.
     */
    discordUpdaterRunning?(install: DiscordInstall): Promise<boolean>;
    /**
     * Write the marker beside our stub when the stub already loads this
     * bundle (patch.ts adoptPatch). Writes nothing in app.asar, so it works
     * while Discord runs on Windows (audit 2026-10-06 #11).
     */
    adoptPatch?(install: DiscordInstall, modBundleDir: string): Result<{ pluginBuildId: string; discordVersion: string | null }>;

    /**
     * A setup that patched Discord and has not yet seen Subline start in it
     * (see unfinishedInstall.ts): the Discord's stable id, or null.
     */
    unfinishedInstall?(): { stableId: string; at: number } | null;
    rememberUnfinishedInstall?(stableId: string): void;
    clearUnfinishedInstall?(): void;

    /** Timings, injected so tests do not wait. */
    permissionPollIntervalMs?: number;
    permissionSlowPollIntervalMs?: number;
    permissionSlowAfterMs?: number;
    quitGracePeriodMs?: number;
    verifyTimeoutMs?: number;
    verifyPollIntervalMs?: number;
}

/* ------------------------------------------------------------------------ */

function state(partial: Partial<FlowState> & { step: FlowStep; detail: string }): FlowState {
    return { actions: [], busy: false, error: null, ...partial };
}

/**
 * The install flow.
 *
 * `send` is the only entry point after `start`, and both return the state that
 * resulted, so a test reads as a transcript of what the user did.
 */
export class InstallFlow {
    private current: FlowState = state({
        step: "welcome",
        detail: "Subline adds a translation underneath messages written in another language, inside the Discord you already use.",
        actions: ["next", "cancel"]
    });

    /** Set by the UI layer; called on every transition. */
    onChange: ((state: FlowState) => void) | null = null;

    /** Answers carried between steps. */
    private chosenInstall: DiscordInstall | null = null;
    private overwriteForeignMod = false;
    private chosenLanguage: string | null = null;
    private installedBundle: InstalledModBundle | null = null;
    private helperOutcome: HelperInstallOutcome | null = null;
    private patchReport: PatchReport | null = null;
    private patchedAt = 0;
    private launchedAt = 0;
    /** The background confirmation, once the last screen is up. See `verify`. */
    private verifying: Promise<FlowState> | null = null;
    /**
     * True once the macOS permission step was actually shown this run.
     *
     * Only those users get the settle pause before Discord is launched (see
     * `launch`). Someone who already had the grant sees no dialogs, so pausing
     * for them would be delay in exchange for nothing.
     */
    private permissionPrompted = false;
    private explicitPaths: string[] = [];

    constructor(private readonly ports: FlowPorts) {}

    get state(): FlowState {
        return this.current;
    }

    /**
     * Set by abort(): the flow is finished, whatever it was waiting for. Every
     * write below (bundle, patch, helper, launch, saved code) checks it first,
     * so a poll or a probe answer already in flight cannot act on Discord after
     * the user pressed Uninstall.
     */
    private aborted = false;
    /** Every dispatch still running, so abort() can wait for the ones that write. */
    private readonly inflight = new Set<Promise<FlowState>>();

    /**
     * Stop this flow for good, and resolve once nothing it started is still
     * running.
     *
     * Field worst case: the user is on "Turn on Subline" and presses the
     * footer Uninstall. Without this, the flow's poll kept going, and the
     * grant they gave FOR the uninstall started a patch and a helper
     * registration interleaved with the uninstall's own restore. Moving to a
     * terminal state ends the poll (it watches for the screen to change); the
     * flag stops any answer already in flight from writing.
     */
    async abort(): Promise<void> {
        if (!this.aborted) {
            this.aborted = true;
            this.onChange = null;
            this.current = state({ step: "cancelled", detail: "Stopped.", actions: [] });
            this.ports.log.info("flow.aborted", {});
        }
        await Promise.allSettled([...this.inflight]);
    }

    /**
     * Busy, with nothing to press, while a process check or a launch that a
     * user action started is in flight. Keeps the step (and its heading).
     *
     * THIS IS THE SERIALIZER. send() refuses any action the current state does
     * not offer, so a double click, an Enter plus a click, or a second press
     * after a slow answer is refused instead of running the whole chain twice
     * (two patches, two helper registrations, two Discord launches).
     */
    private hold(detail?: string): void {
        this.set({ ...this.current, detail: detail ?? this.current.detail, busy: true, actions: [], error: null });
    }

    private set(next: FlowState): FlowState {
        if (this.aborted) return this.current;
        this.current = next;
        this.ports.log.info("flow.state", {
            step: next.step,
            code: next.error?.code ?? null,
            busy: next.busy
        });
        this.onChange?.(next);
        return next;
    }

    /**
     * Show the first screen — but check for an existing install BEFORE showing
     * it.
     *
     * Reopening the app is the normal way to arrive here: macOS's App
     * Management prompt offers Quit & Reopen, and the helper's own diagnostics
     * bring people back too. Detection used to happen only after Welcome and
     * the two-tiers page (gone in 0.2.9), so someone whose Discord was already
     * set up had to read and dismiss two screens of first-run explanation
     * before being told there was nothing to do.
     *
     * Deliberately narrow: it looks for an install that is already OURS and
     * nothing else. Every other outcome — unpatched, a foreign mod, broken —
     * falls through to Welcome, because those users genuinely are at the start
     * of an install and the explanation is for them.
     *
     * Never throws and never blocks on anything but the filesystem: any failure
     * here simply means Welcome, which is exactly where the normal flow would
     * have taken them anyway.
     */
    async start(): Promise<FlowState> {
        const running = this.resume();
        this.inflight.add(running);
        void running.finally(() => this.inflight.delete(running)).catch(() => {});
        return running;
    }

    private async resume(): Promise<FlowState> {
        try {
            const installs = this.ports.locate(this.explicitPaths);
            if (installs.ok) {
                const unfinished = this.ports.unfinishedInstall?.() ?? null;
                for (const install of installs.value) {
                    const inspected = this.ports.inspect(install);
                    // A SETUP THAT NEVER SAW SUBLINE START (first customer,
                    // 2026-10-13): carry it on, never "already set up". Also
                    // when a Discord update has already removed Subline again.
                    if (
                        unfinished !== null && unfinished.stableId === install.stableId && inspected.ok
                        && (inspected.value.kind === "patched-by-us" || inspected.value.kind === "unpatched")
                        && !this.otherAccount(inspected.value)
                    ) {
                        return this.resumeUnfinished(install, inspected.value);
                    }
                    if (inspected.ok && inspected.value.kind === "patched-by-us" && !this.otherAccount(inspected.value)) {
                        this.chosenInstall = install;
                        return this.alreadyInstalled(install, inspected.value);
                    }
                }
            }
        } catch (cause) {
            this.ports.log.warn("flow.resume-check-failed", { cause: String(cause) });
        }
        return this.current;
    }

    /**
     * CARRY ON A SETUP THAT NEVER SAW SUBLINE START (fix A, 2026-10-13). The
     * first customer's installer quit at "Starting Discord" (macOS "Quit &
     * Reopen"); reopened, it said "already set up" and never started Discord.
     * Now the run goes on from the quit gate: Discord, if open, started
     * without Subline and has to restart (the user presses Quit, never a quit
     * behind their back: they may be in a call). Then the usual permission
     * check, patch (a no-op over our own patch, or a repair after a Discord
     * update), launch and check.
     */
    private async resumeUnfinished(install: DiscordInstall, installState: InstallState): Promise<FlowState> {
        this.chosenInstall = install;
        // PROVEN ALREADY: Subline reported from the open Discord after the
        // patch (the run was cut off after Discord started, before the check
        // saw it). The setup is finished; never "started without it" then.
        if (installState.kind === "patched-by-us" && await this.provenRunning(install, installState)) {
            this.ports.log.info("flow.resume-unfinished-proven", { stableId: install.stableId });
            this.sawSublineRunning();
            return this.alreadyInstalled(install, installState);
        }
        // The same refusals "already set up" makes: never install this older
        // build over a newer one (the helper may have updated meanwhile), and
        // never repair a Discord another mod now loads in front of Subline.
        const newer = this.newerInstalled(installState);
        if (newer !== null) return newer;
        if (installState.warnings.includes("shadowed-by-unpacked-app")) return this.alreadyInstalled(install, installState);
        this.resuming = true;
        this.ports.log.info("flow.resume-unfinished", { stableId: install.stableId });
        return this.checkRunning();
    }

    /** Discord is open, and Subline reported from it after the patch (the same proof discordNeedsRestart asks for). */
    private async provenRunning(install: DiscordInstall, installState: InstallState): Promise<boolean> {
        try {
            const running = findDiscordProcesses(await this.ports.listProcesses(), install.branch, this.ports.platform).length;
            if (running === 0) return false;
            return this.beaconVerdict(installState, installState.marker?.pluginBuildId ?? null, running) === null;
        } catch {
            return false;
        }
    }

    async send(action: FlowAction): Promise<FlowState> {
        // A button the current state did not offer is ignored rather than
        // obeyed. The UI is generated from `actions`, so this only fires for a
        // stale click or a bug — and "obey it anyway" is how a refusal state
        // acquires an override nobody meant to add.
        if (!this.current.actions.includes(action.type)) {
            this.ports.log.warn("flow.action.rejected", { step: this.current.step, action: action.type });
            return this.current;
        }
        this.ports.log.info("flow.action", { step: this.current.step, action: action.type });
        const running = this.dispatch(action);
        this.inflight.add(running);
        void running.finally(() => this.inflight.delete(running)).catch(() => {});
        return running;
    }

    private async dispatch(action: FlowAction): Promise<FlowState> {
        if (action.type === "cancel") {
            // After a patch (this run's, or a setup being carried on or
            // repaired), something WAS changed: say what is left, never
            // "nothing was changed". The unfinished mark stays, so opening
            // Subline again carries on.
            const changed = this.patchReport !== null || this.resuming || this.recoveryRounds > 0;
            return this.set(state({
                step: "cancelled",
                detail: changed
                    ? "Subline is installed, but setup did not finish. Open Subline again to finish it."
                    : "Nothing was changed. Discord is exactly as it was.",
                // A way to close, like every other terminal state. It offered
                // NOTHING — the only exit was the window's own title bar, which
                // on a screen that exists to reassure reads as being stuck.
                // Found by the property test that walks every reachable state.
                actions: ["finish"]
            }));
        }

        switch (this.current.step) {
            case "welcome":
                return this.detect();

            case "discord-not-found":
                if (action.type === "pick-path") {
                    this.explicitPaths = [action.path];
                    return this.detect();
                }
                return this.detect();

            case "choose-install": {
                if (action.type !== "choose-install") return this.current;
                const picked = (this.current.installs ?? []).find(install => install.rootPath === action.rootPath);
                if (picked === undefined) return this.current;
                // inspectChosen can await (the helper check, the process list)
                // before it shows anything: nothing to press twice meanwhile.
                this.hold();
                return this.inspectChosen(picked);
            }

            case "other-account":
                return this.chosenInstall === null ? this.detect() : this.inspectChosen(this.chosenInstall);

            // Nothing to do but close. Deliberately offers no "install again":
            // re-patching a working install is a write to somebody else's
            // application in exchange for nothing, and the helper already
            // repairs the one case that needs it.
            case "already-installed":
                return this.current;

            case "mod-conflict":
                if (action.type === "proceed-over-mod") {
                    this.overwriteForeignMod = true;
                    this.ports.log.warn("flow.overwrite-foreign-mod", {
                        mod: this.current.modName ?? null
                    });
                    return this.beforeQuit();
                }
                return this.current;

            case "broken-install":
            case "mod-bundle-invalid":
                return this.detect();

            // `recheck` here is the whole path out of a refusal: the user goes
            // and uninstalls BetterDiscord, comes back, and presses it. Falling
            // through to the default would leave the only button on the screen
            // doing nothing, which is a dead end wearing a way out.
            case "betterdiscord-blocked":
                return this.chosenInstall === null ? this.detect() : this.inspectChosen(this.chosenInstall);

            case "discord-running":
                if (action.type === "quit-discord") return this.quit();
                this.hold();
                return this.checkRunning();

            case "quit-blocked":
                if (action.type === "force-quit-discord") return this.quit(true);
                this.hold();
                return this.checkRunning();

            case "choose-language":
                if (action.type !== "set-language") return this.current;
                return this.applyLanguage(action.code);

            case "permission-explain":
                return this.waitForPermission();

            case "permission-failed":
                // A Discord this account cannot write is not waiting for a
                // toggle: Try again checks again, it does not reopen Settings.
                if (this.current.permissionStatus === "not-writable") return this.permissionStep();
                return this.waitForPermission();

            case "move-to-applications":
                if (action.type === "move-to-applications") return this.moveToApplications();
                // Try again: the same check, so it cannot loop past a disk image.
                return this.permissionStep();

            case "permission-waiting":
                if (action.type === "open-permission-settings") {
                    await this.ports.openPermissionSettings();
                    return this.current;
                }
                return this.current;

            case "patch-failed":
                // A permission failure that survived the probe goes back to the
                // permission screen rather than retrying the same blocked write.
                // macOS ONLY: App Management does not exist anywhere else, and
                // on Windows that screen opened an x-apple: link into a "get an
                // app to open this" prompt. Elsewhere, patch again: applyPatch
                // checks for a running Discord first and sends the user to the
                // close-Discord screen when one is back.
                if (this.current.error?.code === "PERMISSION_DENIED" && this.ports.platform === "darwin") {
                    return this.explainPermission("blocked");
                }
                // The Discord that was chosen is gone: find Discord again.
                if (this.current.error?.code === "DISCORD_MOVED") return this.detect();
                return this.patchStep();

            // Discord is ALREADY PATCHED by the time this screen can appear, so
            // retry re-runs only the helper — never the patch. Repeating a
            // successful write to another application because a background agent
            // would not register is a much worse failure than the one being
            // retried.
            case "helper-failed":
                if (action.type === "skip-helper") return this.afterHelper();
                return this.installHelper();

            case "launch-failed":
                if (action.type === "skip-launch") return this.verify();
                return this.launch();

            case "done":
                if (action.type === "open-discord") return this.openDiscord();
                return this.set(state({
                    step: "done",
                    detail: this.current.detail,
                    actions: [],
                    verification: this.current.verification,
                    patch: this.current.patch,
                    helper: this.current.helper,
                    error: this.current.error
                }));

            default:
                return this.current;
        }
    }

    /* -------------------------------------------------------------------- *
     * §3 steps 3–4: detection
     * -------------------------------------------------------------------- */

    private async detect(): Promise<FlowState> {
        this.set(state({ step: "detecting", detail: "Looking for Discord…", busy: true, actions: [] }));

        // Our own artefact first. Asking for App Management and then failing on
        // a bundle we shipped broken would spend the user's one hard step on
        // our mistake.
        const bundle = this.ports.inspectShippedBundle();
        if (!bundle.ok) {
            this.ports.log.error("bundle.invalid", errorFields(bundle.error));
            return this.set(state({
                step: "mod-bundle-invalid",
                detail: `${bundle.error.message} Re-download Subline.`,
                error: bundle.error,
                actions: ["retry", "cancel"]
            }));
        }

        const located = this.ports.locate(this.explicitPaths.length > 0 ? this.explicitPaths : undefined);
        if (!located.ok || located.value.length === 0) {
            const error: PatcherError = located.ok
                ? { code: "DISCORD_NOT_FOUND", message: "No Discord installation was found." }
                : located.error;
            this.ports.log.warn("discord.not-found", errorFields(error));
            return this.set(state({
                step: "discord-not-found",
                detail: `${error.message} If Discord is installed somewhere unusual, choose it by hand.`,
                error,
                actions: ["pick-path", "retry", "cancel"],
                searchedPaths: [...this.explicitPaths]
            }));
        }

        const installs = located.value;
        if (installs.length > 1) {
            return this.set(state({
                step: "choose-install",
                detail: "More than one Discord is installed. Which one should Subline add translation to?",
                installs,
                actions: ["choose-install", "cancel"]
            }));
        }

        return this.inspectChosen(installs[0] as DiscordInstall);
    }

    private async inspectChosen(install: DiscordInstall): Promise<FlowState> {
        this.chosenInstall = install;
        const inspected = this.ports.inspect(install);
        if (!inspected.ok) {
            return this.set(state({
                step: "broken-install",
                detail: inspected.error.message,
                error: inspected.error,
                install,
                actions: ["retry", "cancel"]
            }));
        }
        const installState = inspected.value;
        this.ports.log.info("discord.state", {
            kind: installState.kind,
            mod: installState.mod ?? null,
            branch: install.branch
        });

        // AN INTERRUPTED PATCH (audit 2026-10-06 #26, #44): app.asar gone,
        // Discord's original in _app.asar. Discord cannot start like this, and
        // the patch itself now finishes it (patchInstall puts the original back
        // first, then patches). So it takes the normal install path, Discord
        // quit gate included, instead of a screen whose only button re-checked
        // the same state. A _app.asar that is not Discord's original is still
        // refused there, by name.
        if (installState.kind === "broken" && installState.reason === "asar-missing-backup-present") {
            this.ports.log.warn("flow.resume-interrupted-patch", { path: install.rootPath });
            return this.beforeQuit();
        }

        if (installState.kind === "broken") {
            return this.set(state({
                step: "broken-install",
                detail: installState.summary,
                error: { code: "BROKEN_INSTALL", message: installState.summary, path: install.rootPath },
                install,
                installState,
                actions: ["retry", "cancel"]
            }));
        }

        if (installState.kind === "patched-by-other") {
            // §3b: BetterDiscord is a REFUSAL, not a choice. It loads an
            // unpacked resources/app directory which Electron prefers over
            // app.asar, so our patch would apply, verify byte-perfect, and do
            // absolutely nothing. There is no version of proceeding that works,
            // so there is no action here that proceeds.
            if (installState.mod === "betterdiscord") {
                this.ports.log.warn("mod.betterdiscord.refused", { path: install.resourcesPath });
                return this.set(state({
                    step: "betterdiscord-blocked",
                    detail:
                        "BetterDiscord is installed. Subline cannot work alongside it: BetterDiscord replaces the folder "
                        + "Discord loads its code from, so Subline's changes would be installed correctly and then ignored "
                        + "completely. Uninstall BetterDiscord with its own uninstaller first, then run Subline again.",
                    error: {
                        code: "FOREIGN_MOD_PRESENT",
                        message: "BetterDiscord must be uninstalled before Subline can be installed.",
                        path: install.resourcesPath
                    },
                    install,
                    installState,
                    modName: installState.modName ?? "BetterDiscord",
                    // No "proceed anyway". Deliberately. See §3b.
                    actions: ["recheck", "cancel"]
                }));
            }

            // Vencord / Equicord / something unrecognised: detect, explain, let
            // them choose (§1, §3 step 4).
            return this.set(state({
                step: "mod-conflict",
                detail:
                    `${installState.modName ?? "Another client mod"} is already installed in this Discord. `
                    + "If you continue, Subline replaces it, and any add-ons and themes you set up there will stop loading. "
                    + "Discord's original files stay backed up either way.",
                install,
                installState,
                modName: installState.modName ?? "another client mod",
                actions: ["proceed-over-mod", "cancel"]
            }));
        }

        if (installState.kind === "patched-by-us") {
            return this.alreadyInstalled(install, installState);
        }

        return this.beforeQuit();
    }

    /**
     * Everything that is asked BEFORE Discord is closed: the reading language.
     * Order: find Discord, language, quit Discord, patch. Discord is closed
     * only once the language is saved, so someone who stops on the language
     * screen keeps a working Discord the whole time.
     *
     * THE INSTALLER ONLY INSTALLS (spec 0.2.8). There is no code screen, no
     * Buy and no "patch only after Automatic": linking the Discord account and
     * the plan both happen inside Discord, and the installer asks the relay
     * nothing, before or after installing.
     *
     * A machine whose settings show Subline was used before is an UPDATE (see
     * `priorSublineUse`): no language question and no new install id.
     */
    private beforeQuit(): FlowState | Promise<FlowState> {
        if (this.ports.priorSublineUse()) {
            this.priorUse = true;
            this.ports.log.info("flow.prior-use", { reason: "settings show Subline was used here before" });
            return this.updateGate();
        }
        return this.languageStep();
    }

    /**
     * An update goes straight to the quit gate. The language is never asked
     * again (it is the user's saved setting), and no install id is made: the
     * plugin keeps the one it already has. The relay engine is seeded once
     * Discord is closed (afterDiscordClosed); the plugin checks a code itself.
     */
    private updateGate(): Promise<FlowState> {
        return this.checkRunning();
    }

    /**
     * Nothing to do — Discord is already set up with this build.
     *
     * Reached two ways, which is why it lives here rather than inline: from
     * `start()` before Welcome is ever shown, and from inspection partway
     * through a run. Sending someone back through quitting Discord, the
     * language picker and the permission step to redo work that is already done
     * is how a one-click installer earns a reputation for being tedious.
     *
     * Deliberately offers no "install again": re-patching a working install is
     * a write to somebody else's application in exchange for nothing, and the
     * helper already repairs the one case that needs it.
     */
    /** Patched by Subline, but for another account on this computer (see "other-account"). */
    private otherAccount(installState: InstallState): boolean {
        const loader = installState.marker?.loaderPath ?? installState.loaderPath;
        return loader !== null && loader !== undefined && this.ports.isOtherAccountLoader?.(loader) === true;
    }

    private alreadyInstalled(install: DiscordInstall, installState: InstallState): FlowState | Promise<FlowState> {
        // NEVER "already set up" for a Discord another account set up. Its
        // loader lives in that account's home folder, which this account
        // cannot read; patching it again from here would point it at THIS
        // home folder and stop Discord starting for the other account.
        if (this.otherAccount(installState)) {
            this.ports.log.warn("flow.other-account", { path: install.rootPath });
            return this.set(state({
                step: "other-account",
                detail: "Another account on this Mac set up Subline for this Discord. Only that account can change it.",
                install,
                installState,
                actions: ["recheck", "cancel"]
            }));
        }
        // REMEMBERED, ONCE, after the other-account check (audit #15): a
        // Discord patched before patched-installs.json existed, or one only
        // ever updated, is found again by Uninstall and the helper. Upserted
        // by stable id, so a second write is harmless.
        this.remember(install);
        // AN OLDER INSTALLER IS NOT AN UPDATE (audit #12). Compared by the
        // plugin version of the bundle Discord actually loads, never by the
        // marker (a feed update rewrites the marker with an older product
        // version). An unreadable bundle means "cannot say": the update goes
        // ahead, since it is also the repair for a missing Subline folder.
        const newer = this.newerInstalled(installState);
        if (newer !== null) return newer;
        // AN OLDER BUILD IS NOT "ALREADY SET UP". Observed 2026-09-03: a new
        // installer run over an existing install landed on "nothing left to
        // do" while Discord kept running the previous plugin build - with the
        // fixes the new installer existed to deliver. The old reasoning was
        // "the helper handles updates in the background", which is false
        // until the release feed ships (RELEASE_FEED_ENABLED=false): today
        // THIS installer is the only updater there is. Same id: done.
        // Different id: continue as an update - straight to the quit gate,
        // skipping the language step, whose answer is the user's saved setting
        // and must not be asked twice.
        // ANOTHER MOD'S resources/app IN FRONT OF OUR STUB (audit #9): Subline
        // is installed and Discord ignores it. Never "already set up".
        if (installState.warnings.includes("shadowed-by-unpacked-app")) {
            const mod = installState.shadowedBy === "betterdiscord" ? "BetterDiscord" : "Another client mod";
            this.ports.log.warn("flow.shadowed", { path: install.rootPath, mod });
            return this.set(state({
                step: "betterdiscord-blocked",
                detail:
                    `Subline is installed, but ${mod} was installed after it and loads in front of it, so Discord ignores Subline. `
                    + `Remove ${mod === "BetterDiscord" ? "BetterDiscord" : "that mod"} with its own uninstaller, or uninstall Subline.`,
                error: {
                    code: "FOREIGN_MOD_PRESENT",
                    message: installState.summary,
                    path: install.resourcesPath
                },
                install,
                installState,
                modName: mod,
                actions: ["recheck", "cancel"]
            }));
        }
        // SUBLINE'S FILES ARE GONE (audit #4): the stub fails open, so Discord
        // starts without translation. Continue as an update, which puts the
        // files back and rewrites the stub.
        if (installState.warnings.includes("loader-missing")) {
            this.ports.log.warn("flow.loader-missing", { path: install.rootPath, loader: installState.loaderPath ?? null });
            this.updating = true;
            return this.updateGate();
        }
        // AN OLDER STUB FORM (audit #4): continue as an update; Discord is
        // closed before the patch, so the stub is rewritten safely.
        if (installState.stubForm !== undefined && installState.stubForm !== null && installState.stubForm !== "current") {
            this.ports.log.info("flow.stub-outdated", { path: install.rootPath, form: installState.stubForm });
            this.updating = true;
            return this.updateGate();
        }
        // OUR STUB WITHOUT OUR MARKER (Windows: a Discord update copied the
        // stub into a new app folder and left the marker behind). Not "already
        // set up": continue as an update, whose patch rewrites the marker.
        if (installState.warnings.includes("marker-missing") || installState.warnings.includes("marker-mismatch") || installState.warnings.includes("marker-stale")) {
            this.ports.log.info("flow.marker-rewrite", { path: install.rootPath, warnings: installState.warnings.join(",") });
            this.updating = true;
            return this.updateGate();
        }

        const installedId = installState.marker?.pluginBuildId ?? null;
        const shipped = this.ports.inspectShippedBundle();
        if (shipped.ok && installedId !== null && shipped.value.buildId !== installedId) {
            this.ports.log.info("flow.update-detected", { from: installedId, to: shipped.value.buildId });
            this.updating = true;
            return this.updateGate();
        }
        // THE SAME BUILD ID IS NOT THE SAME BUNDLE (field bug 2026-12-11, see
        // bundle/spec.ts sameBundleContent): a new Subline whose patcher.js
        // changed and whose plugin did not kept the old patcher.js here, and
        // Discord started without Subline. The bytes Discord loads decide.
        if (shipped.ok) {
            const drift = this.installedBundleDrift(installState, shipped.value);
            if (drift !== null) {
                this.ports.log.info("flow.update-detected", { reason: drift.reason, from: drift.installed, to: bundleContentIdOf(shipped.value) });
                this.updating = true;
                return this.updateGate();
            }
        }

        // "Already set up" must include the thing that KEEPS it set up. Field
        // evidence: the LaunchAgent named an app path that no longer existed,
        // this screen said all was well, and the helper could never run.
        return Promise.all([this.ensureHelper(), this.discordNeedsRestart(install, installState, installedId)]).then(([helper, restart]) => this.set(state({
            step: "already-installed",
            detail:
                (restart === "older"
                    // Field test 2026-10-12: an update staged under an open
                    // Discord, then this screen said "nothing left to do" while
                    // Discord still ran the old build. Say what is left.
                    ? "Subline is updated, but Discord is still running the earlier version. " + this.restartSteps()
                    : restart === "not-loaded"
                        // First customer, 2026-10-13: a first install left
                        // Discord open without Subline, and this screen said
                        // "nothing left to do". Subline was not in Discord.
                        ? "Subline is installed, but the Discord that is open now started without it. " + this.restartSteps()
                        : restart === "running"
                            // 0.2.7 release test step 4, 2026-10-14: Discord was
                            // open with Subline proven in it, and this screen
                            // said "Open Discord and...". Say what is true.
                            ? this.runningDetail()
                            : "Subline is installed and Discord is set up to use it. There is nothing left to do. Open Discord "
                                + "and messages in other languages will have a translation underneath them. ")
                + (helper === "ok"
                    ? "Updates are handled in the background."
                    : helper === "temporary-location"
                        ? MOVE_COPY.helperOff
                        : "Background updates could not be turned on. Open Subline again later to retry."),
            install,
            installState,
            actions: ["finish"]
        })));
    }

    /** How to restart Discord, per platform. */
    private restartSteps(): string {
        return this.ports.platform === "win32"
            ? "Right-click the Discord icon near the clock, choose Quit Discord, then open Discord again. "
            : "Quit Discord completely (Discord menu, Quit Discord) and open it again. ";
    }

    /**
     * Does the Discord that is open now need a restart to run this build?
     *
     * RULE (owner, 2026-10-13, after the first customer saw "nothing left to
     * do" with no Subline in Discord): when Discord is running, "nothing left
     * to do" needs PROOF that Subline is loaded in it: a status file from this
     * build, written by a load at or after the patch. Anything less while
     * Discord runs (no file, an unreadable file, no build id, another build, a
     * load before the patch) asks for a restart. The worst result is one
     * restart too many; the old rule's worst result was a paid user with no
     * Subline and a screen saying all is well.
     *
     * Discord closed, or the process list unreadable: null (it starts with
     * Subline next time; a restart cannot be asked of a Discord we cannot see).
     * "running" only with that proof, so the screen can say Subline is
     * running in Discord rather than ask the user to open it.
     *
     * "running" is a claim, so it needs the FULL proof: the marker names this
     * build (a valid id) and its patch time reads. beaconVerdict lets a
     * marker with no id, or no readable patch time, pass (it asks for a
     * restart only on positive evidence of a stale load); that weaker answer
     * gives the plain line, never "running".
     */
    private async discordNeedsRestart(install: DiscordInstall, installState: InstallState, installedId: string | null): Promise<"older" | "not-loaded" | "running" | null> {
        let running: number;
        try {
            running = findDiscordProcesses(await this.ports.listProcesses(), install.branch, this.ports.platform).length;
        } catch (cause) {
            this.ports.log.warn("flow.discord-needs-restart-failed", { cause: String(cause) });
            return null;
        }
        if (running === 0) return null;
        const verdict = this.beaconVerdict(installState, installedId, running);
        if (verdict !== null) return verdict;
        const fullProof = installedId !== null && Number.isFinite(Date.parse(installState.marker?.patchedAt ?? ""));
        if (!fullProof) this.ports.log.info("flow.running-unproven", { hasBuildId: installedId !== null });
        return fullProof ? "running" : null;
    }

    /**
     * With Discord known to be open: does the status file prove Subline is
     * loaded in it with this build, at or after the patch? null = proven.
     */
    private beaconVerdict(installState: InstallState, installedId: string | null, running: number): "older" | "not-loaded" | null {
        let beacon: Beacon | null = null;
        try {
            const read = this.ports.readBeacon?.();
            beacon = read !== undefined && read.ok ? read.value : null;
        } catch (cause) {
            this.ports.log.warn("flow.beacon-unreadable", { cause: String(cause) });
        }
        const patchedAt = Date.parse(installState.marker?.patchedAt ?? "");
        let verdict: "older" | "not-loaded" | null;
        if (beacon === null || beacon.buildId === null) verdict = "not-loaded";
        else if (installedId !== null && beacon.buildId !== installedId) verdict = "older";
        else if (Number.isFinite(patchedAt) && beacon.loadedAt < patchedAt) verdict = "not-loaded";
        else verdict = null;
        this.ports.log.info("flow.discord-needs-restart", { running, verdict: verdict ?? "no", loaded: beacon?.buildId ?? null, installed: installedId });
        return verdict;
    }

    /** Remember this Discord for Uninstall and the helper. Never fails the install. */
    private remember(install: DiscordInstall, patched?: { discordVersion: string | null; buildId: string }): void {
        try {
            this.ports.rememberPatchedInstall?.(install, patched);
        } catch (cause) {
            this.ports.log.warn("patch.remember-failed", { cause: String(cause) });
        }
    }

    /**
     * Why the bundle this Discord loads is not byte-for-byte the shipped one,
     * or null when it is (or when nothing can be read to compare: the port is
     * absent, or no loader is named). Reached only after newerInstalled said
     * this installer is not older, so replacing it is never a downgrade.
     *
     *  - "content": a readable bundle whose file digests differ (the field
     *    bug: same build id, another patcher.js);
     *  - "unusable": the bundle Discord loads fails inspection (a file
     *    missing, truncated or not matching its digest). Replacing it is the
     *    repair; leaving it is a Discord without Subline.
     */
    private installedBundleDrift(installState: InstallState, shipped: ModBundle): { reason: "content" | "unusable"; installed: string | null } | null {
        const loader = installState.marker?.loaderPath ?? installState.loaderPath;
        if (loader === null || loader === undefined || this.ports.inspectInstalledBundle === undefined) return null;
        const dir = loader.replace(/[\\/][^\\/]+$/, "");
        let installed: Result<ModBundle>;
        try {
            installed = this.ports.inspectInstalledBundle(dir);
        } catch (cause) {
            this.ports.log.warn("flow.installed-bundle-unreadable", { dir, cause: String(cause) });
            return { reason: "unusable", installed: null };
        }
        if (!installed.ok) {
            this.ports.log.info("flow.installed-bundle-unreadable", { dir, code: installed.error.code });
            return { reason: "unusable", installed: null };
        }
        if (sameBundleBytes(installed.value, shipped)) return null;
        return { reason: "content", installed: bundleContentIdOf(installed.value) };
    }

    /** The "newer Subline already installed" screen, or null when this installer is not older. */
    private newerInstalled(installState: InstallState): FlowState | null {
        const loader = installState.marker?.loaderPath ?? installState.loaderPath;
        if (loader === null || loader === undefined || this.ports.inspectInstalledBundle === undefined) return null;
        const shipped = this.ports.inspectShippedBundle();
        if (!shipped.ok || shipped.value.pluginVersion === null) return null;
        const dir = loader.replace(/[\\/][^\\/]+$/, "");
        let installed: Result<ModBundle>;
        try {
            installed = this.ports.inspectInstalledBundle(dir);
        } catch (cause) {
            this.ports.log.warn("flow.installed-bundle-unreadable", { dir, cause: String(cause) });
            return null;
        }
        if (!installed.ok || installed.value.pluginVersion === null) {
            this.ports.log.info("flow.installed-bundle-unreadable", { dir, code: installed.ok ? "no-version" : installed.error.code });
            return null;
        }
        if (compareVersions(shipped.value.pluginVersion, installed.value.pluginVersion) >= 0) return null;
        this.ports.log.warn("flow.newer-installed", {
            installed: installed.value.pluginVersion,
            shipped: shipped.value.pluginVersion
        });
        const detail = `A newer Subline (${installed.value.pluginVersion}) is already installed. This installer is older (${shipped.value.pluginVersion}). `
            + (this.ports.platform === "win32"
                ? "Get the latest Subline from subline.page and run it."
                : "Nothing was changed. Get the latest Subline from subline.page.");
        return this.set(state({
            step: "already-installed",
            detail,
            install: installState.install,
            installState,
            actions: ["finish"]
        }));
    }

    /**
     * Re-point the helper at this app if it points anywhere else. "ok" when it
     * is in place. A copy run off the .dmg is "temporary-location": the helper
     * was not re-pointed at it, so background repair is not working from here
     * (audit 2026-10-06 #24), and the screen must not say it is.
     */
    private async ensureHelper(): Promise<"ok" | "failed" | "temporary-location"> {
        try {
            const result = await this.ports.ensureHelper();
            if (!result.ok) {
                this.ports.log.error("helper.ensure-failed", errorFields(result.error));
                return "failed";
            }
            this.ports.log.info("helper.ensure", {
                action: result.value.action,
                reason: result.value.reason,
                registered: result.value.registered,
                expected: result.value.expected
            });
            if (result.value.action === "skipped" && result.value.reason === "running-from-temporary-location") {
                return "temporary-location";
            }
            return "ok";
        } catch (cause) {
            this.ports.log.error("helper.ensure-failed", { cause: String(cause) });
            return "failed";
        }
    }

    /* -------------------------------------------------------------------- *
     * §3 step 5: Discord must not be running
     * -------------------------------------------------------------------- */

    private async checkRunning(): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        const processes = await this.ports.listProcesses();
        const running = findDiscordProcesses(processes, install.branch, this.ports.platform);

        if (running.length > 0) {
            // AN UPDATE NEVER ASKS THE USER TO CLOSE DISCORD, and never closes
            // it for them. The maker's rule, verbatim in spirit: "we do not
            // control when they want to quit." Someone who already has a
            // working Subline is mid-conversation; interrupting that to deliver
            // an improvement they did not ask for is the installer putting its
            // own schedule ahead of theirs.
            //
            // There is a real way to finish on both platforms without the quit
            // gate, which is why this is a skip and not a postponement. macOS
            // lets the archive be renamed underneath a running Discord, so the
            // new build is written now and picked up at the next launch.
            // Windows will not rename a file a live process holds, so the
            // bundle is staged and the background helper re-patches once the
            // user closes Discord in their own time.
            //
            // A FRESH install is unchanged: there is no working translation to
            // protect, and nothing to fall back on if the write cannot happen.
            if (this.updating) {
                this.updatingWithDiscordOpen = true;
                this.ports.log.info("flow.update-under-running-discord", {
                    branch: install.branch,
                    platform: this.ports.platform,
                    processes: running.length
                });
                return this.afterDiscordClosed();
            }

            // The process ids go to the log, never on screen (field test F4).
            this.ports.log.info("flow.discord-running", {
                branch: install.branch,
                platform: this.ports.platform,
                pids: running.map(found => found.pid).join(",")
            });
            return this.set(state({
                step: "discord-running",
                // Windows: closing Discord's window only hides it, behind the ^
                // near the clock (field test 2026-10-08), so say where it is.
                detail: this.resuming
                    ? "Subline is installed, but the Discord that is open started without it. Discord has to restart "
                      + (this.ports.platform === "win32"
                          ? "to start Subline. It may be behind the ^ near the clock. Subline can quit it for you and open it again."
                          : "to start Subline. Subline can quit it for you and open it again.")
                    : this.ports.platform === "win32"
                    ? "Discord is still open in the background, behind the ^ near the clock. It has to close before "
                      + "Subline can change it. Subline can quit it for you."
                    : "Discord is running and has to close before it can be changed. Subline can ask it to quit for you.",
                install,
                processes: running,
                actions: ["quit-discord", "recheck", "cancel"]
            }));
        }

        this.updatingWithDiscordOpen = false;
        return this.afterDiscordClosed();
    }

    /**
     * Where the flow goes once Discord is closed: the permission step, then
     * the patch. The language was settled before Discord was closed (see
     * beforeQuit and updateGate); an update never asks it.
     */
    private afterDiscordClosed(): FlowState | Promise<FlowState> {
        // Every install and every update (0.2.9, AI only): after the language,
        // so a fresh install's block is already there to write into.
        this.seedRelayEngine();
        // Carrying on a setup, or repairing one that did not start: the
        // language was settled on the first pass.
        if (this.resuming) return this.recoveryRounds > 0 ? this.settleThenPermission() : this.permissionStep();
        if (this.updating || this.priorUse) {
            this.ports.log.info("flow.update-continues", { withCode: this.ports.hasSublineCode(), priorUse: this.priorUse });
        }
        return this.permissionStep();
    }

    /**
     * Ask Discord to quit, and force it if asking did not work.
     *
     * ONE PRESS. The button says "Quit Discord for me", so closing Discord is
     * what the user has already agreed to — sending them to a second screen to
     * grant permission they just gave is friction, not consent. On Windows the
     * polite request nearly always fails, because closing Discord's window only
     * hides it in the system tray, so that second screen was the common path
     * rather than the rare one.
     *
     * The escalation itself is unchanged: nothing is force-closed that would
     * have closed politely. `escalate: false` is how the caller says "this WAS
     * the forced attempt", so a failure there does not loop.
     */
    private async quit(force = false): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        this.set(state({
            step: "discord-running",
            detail: force
                ? "Closing Discord. Its window disappears first, then Subline waits a few quiet seconds to be sure it has fully stopped…"
                : "Asking Discord to close. Its window disappears first, then Subline waits a few quiet seconds to be sure it has fully stopped…",
            busy: true,
            actions: []
        }));
        const report = await quitDiscord({
            branch: install.branch,
            platform: this.ports.platform,
            listProcesses: () => this.ports.listProcesses(),
            requestQuit: () => this.ports.requestQuit(install.branch),
            forceQuit: () => this.ports.forceQuit(install.branch),
            force,
            // One press. The button said "Quit Discord for me", so closing it is
            // what the user already agreed to — see quitDiscord, which owns the
            // escalation now rather than each caller re-deciding it.
            escalate: !force,
            sleep: ms => this.ports.sleep(ms),
            clock: () => this.ports.now(),
            ...(this.ports.quitGracePeriodMs === undefined ? {} : { gracePeriodMs: this.ports.quitGracePeriodMs })
        });
        this.ports.log.info("discord.quit", { outcome: report.outcome, clear: report.clear, forced: report.forced });

        if (report.clear) return this.afterDiscordClosed();

        // Only reached when the forced close ALSO failed, which means something
        // other than a cooperative Discord is holding those files. Offering the
        // button again would invite a press already proven not to work.
        return this.set(state({
            step: "quit-blocked",
            detail: report.summary,
            install,
            quit: report,
            actions: ["recheck", "cancel"]
        }));
    }

    /* -------------------------------------------------------------------- *
     * §3 step 6 / §3a: the reading language
     * -------------------------------------------------------------------- */

    private languageStep(error: PatcherError | null = null): FlowState {
        const code = this.chosenLanguage ?? defaultLanguage({
            discordLocale: this.ports.discordLocale(),
            systemLocale: this.ports.systemLocale()
        });
        const endonym = endonymOf(code) ?? code;
        return this.set(state({
            step: "choose-language",
            detail: `Subline will translate messages into ${endonym}. Change it if that is not the language you read.`,
            languages: languageOptions(),
            language: code,
            languageEndonym: endonym,
            install: this.chosenInstall ?? undefined,
            error,
            actions: ["set-language", "cancel"]
        }));
    }

    /**
     * Save the language (with `enabled`), seed the install id, then close
     * Discord and patch. Saved BEFORE Discord is closed: a settings file that
     * refuses the write keeps the user on this screen with a working Discord.
     */
    private async applyLanguage(code: string): Promise<FlowState> {
        // Nothing to press twice while the process list is read (see hold).
        this.hold();
        // Kept even if the save fails: the screen comes back on the reader's choice.
        this.chosenLanguage = code;
        this.ports.log.info("language.chosen", { lang: code });
        const saved = this.ports.setLanguage(code);
        if (!saved.ok) {
            this.ports.log.error("language.save-failed", errorFields(saved.error));
            return this.languageStep(saved.error);
        }
        this.chosenLanguage = saved.value.code;
        this.ports.log.info("language.saved", { lang: saved.value.code, created: saved.value.created });
        this.seedInstallId();
        return this.checkRunning();
    }

    /**
     * The install id every Discord account here uses until a confirmed link
     * binds it to one account (installId.ts, spec 0.2.8, no takeover). A
     * fresh install only: an update keeps the plugin's own.
     * NEVER STOPS THE INSTALL: the plugin makes its own id when there is none.
     * The id itself is never logged.
     */
    private seedInstallId(): void {
        let id: Result<string>;
        try {
            id = this.ports.ensureInstallId();
        } catch (cause) {
            id = { ok: false, error: { code: "IO_ERROR", message: "Could not save the install id.", cause: String(cause) } };
        }
        if (id.ok) this.ports.log.info("install-id.ready", {});
        else this.ports.log.warn("install-id.failed", errorFields(id.error));
    }

    /**
     * Select the relay engine (0.2.9, AI only: the one engine, code or not).
     *
     * An earlier version may have saved another engine ("google"); the code,
     * if any, is never touched. NEVER STOPS THE INSTALL: a failure is logged
     * with its cause, not shown, because the plugin moves an old engine to
     * the relay by itself when it starts (settings.ts).
     */
    private seedRelayEngine(): void {
        let engine: Result<EnsureRelayEngineReport>;
        try {
            engine = this.ports.ensureRelayEngine();
        } catch (cause) {
            engine = { ok: false, error: { code: "IO_ERROR", message: "Could not save the engine.", cause: String(cause) } };
        }
        if (!engine.ok) {
            this.ports.log.warn("engine.seed-failed", errorFields(engine.error));
            return;
        }
        if (engine.value.changed) this.ports.log.info("engine.seeded", { previous: engine.value.previous });
    }

    /* -------------------------------------------------------------------- *
     * §3 step 7 / §4: App Management
     * -------------------------------------------------------------------- */

    private async permissionStep(): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        // BEFORE ANYTHING IS WRITTEN (audit 2026-10-06 #24): Subline run off the
        // .dmg or a translocated copy would register a helper that dies when
        // the disk image is ejected. Discord stays untouched until it moves.
        const moved = await this.checkAppLocation();
        if (moved !== null) return moved;

        const status = this.ports.probePermission(install);
        this.ports.log.info("permission.probe", { status });
        if (status === "granted" || status === "not-required") return this.patchStep();
        if (status === "not-writable") return this.notWritable(install);

        // EXPLAIN BEFORE ATTEMPTING (§4). We already know the write would be
        // refused, so the user meets this as a step rather than as a failure.
        return this.explainPermission(status);
    }

    /**
     * The write was refused with EACCES: file ownership, not App Management.
     * Turning Subline on in System Settings cannot fix that, so there is no
     * wait (it used to poll forever on "Turn on Subline"). Try again checks again.
     */
    private notWritable(install: DiscordInstall): FlowState {
        const message = appManagementSummary("not-writable");
        const cause = this.ports.lastPermissionProbeError?.() ?? undefined;
        this.ports.log.error("permission.not-writable", { path: install.resourcesPath, cause: cause ?? null });
        return this.set(state({
            step: "permission-failed",
            detail: message,
            permissionStatus: "not-writable",
            error: {
                code: "NOT_WRITABLE",
                message,
                path: install.resourcesPath,
                ...(cause === undefined ? {} : { cause })
            },
            install,
            actions: ["retry", "cancel"]
        }));
    }

    /** macOS only. The move screen, or null when Subline runs from a place the helper can keep using. */
    private async checkAppLocation(): Promise<FlowState | null> {
        if (this.ports.platform !== "darwin" || this.ports.appLocation === undefined) return null;
        let location: Result<{ stable: boolean; path: string; reason: string | null }>;
        try {
            location = await this.ports.appLocation();
        } catch (cause) {
            this.ports.log.warn("flow.app-location-unknown", { cause: String(cause) });
            return null;
        }
        if (!location.ok) {
            // The check itself failed. The helper registration runs the same
            // check and refuses on its own, so the install is not blocked here.
            this.ports.log.warn("flow.app-location-unknown", errorFields(location.error));
            return null;
        }
        if (location.value.stable) return null;
        this.ports.log.warn("flow.app-location-temporary", { path: location.value.path, reason: location.value.reason });
        return this.set(state({
            step: "move-to-applications",
            detail: MOVE_COPY.body,
            actions: ["move-to-applications", "retry", "cancel"]
        }));
    }

    private async moveToApplications(): Promise<FlowState> {
        let moved: Result<boolean>;
        try {
            moved = this.ports.moveToApplications === undefined
                ? { ok: true, value: false }
                : await this.ports.moveToApplications();
        } catch (cause) {
            moved = { ok: false, error: { code: "IO_ERROR", message: String(cause) } };
        }
        if (moved.ok && moved.value) {
            // Electron quits this copy and opens the one in Applications.
            this.ports.log.info("flow.moved-to-applications");
            return this.set(state({ step: "move-to-applications", detail: MOVE_COPY.moving, busy: true, actions: [] }));
        }
        this.ports.log.warn("flow.move-to-applications-failed", moved.ok ? { moved: false } : errorFields(moved.error));
        return this.set(state({
            step: "move-to-applications",
            detail: MOVE_COPY.moveFailed,
            actions: ["move-to-applications", "retry", "cancel"]
        }));
    }

    private explainPermission(status: AppManagementStatus): FlowState {
        // Remember that this user saw the permission path, so `launch` knows to
        // let macOS's own interruptions finish before opening Discord on top of
        // them.
        this.permissionPrompted = true;
        return this.set(state({
            step: "permission-explain",
            // THREE NUMBERED LINES, and the words to look for are bold.
            //
            // This screen used to be two paragraphs that explained macOS's own
            // wording before saying what to click. It was accurate and nobody
            // read it: the thing a person has to DO was the fourth clause of
            // the second sentence. Steps first, one action each, with the
            // control named in bold so it can be found by skimming.
            //
            // "Later" survives from the old copy and is a measured claim: on
            // the run that copy was written from, the patch completed while the
            // app was still running. Apple's dialog is about FUTURE
            // modifications, not the one that already happened. Earlier copy
            // said to choose Quit & Reopen, which sent the user through the
            // whole flow again for no reason.
            //
            // The last line is the reassurance the deleted paragraph was really
            // for. Apple's sentence says Subline "will not be able to update or
            // delete other applications"; one short line of ours saying what
            // Subline does touch answers that without reciting it first.
            //
            // The `**` is emphasis for the renderer (src/renderer/emphasis.ts).
            // `state.detail` stays a plain string: this module knows nothing
            // about a DOM, and the tests read it as text.
            detail:
                "Discord can only be changed with your permission.\n\n"
                + "1. Click **Continue**. System Settings opens.\n"
                + "2. Turn **Subline** on under **App Management**.\n"
                + "3. If macOS asks to quit Subline, choose **Later**.\n\n"
                + "Subline only ever changes Discord.",
            permissionStatus: status,
            permissionSettingsUrl: this.ports.permissionSettingsUrl,
            install: this.chosenInstall ?? undefined,
            actions: ["next", "cancel"]
        }));
    }

    private async waitForPermission(): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        const waiting = this.set(state({
            step: "permission-waiting",
            // ONE waiting screen, and it waits for as long as it takes. The
            // pane path is already on screen as the note under this line
            // (renderer.ts renders it whenever `permissionSettingsUrl` is set).
            // "Later" is measured: field log 2026-09-24, the user chose Later
            // and the very next probe returned granted.
            detail: "In the window that just opened, turn on **Subline**. If macOS asks to quit, choose **Later**. "
                + "Subline carries on by itself.",
            busy: true,
            permissionSettingsUrl: this.ports.permissionSettingsUrl,
            actions: ["open-permission-settings", "cancel"]
        }));

        // Open the exact pane for them (§4's deep link), then poll.
        await this.ports.openPermissionSettings();

        const report = await awaitAppManagement({
            probe: () => this.ports.probePermission(install),
            sleep: ms => this.ports.sleep(ms),
            clock: () => this.ports.now(),
            // Cancel moves the flow off this screen; the poll stops at its next
            // tick and never patches after a Cancel.
            isCancelled: () => this.current !== waiting,
            onAttempt: (status, attempt) => {
                if (isLoggedAttempt(attempt)) this.ports.log.info("permission.attempt", { status, attempt });
            },
            ...(this.ports.permissionPollIntervalMs === undefined ? {} : { pollIntervalMs: this.ports.permissionPollIntervalMs }),
            ...(this.ports.permissionSlowPollIntervalMs === undefined ? {} : { slowPollIntervalMs: this.ports.permissionSlowPollIntervalMs }),
            ...(this.ports.permissionSlowAfterMs === undefined ? {} : { slowAfterMs: this.ports.permissionSlowAfterMs })
        });
        this.ports.log.info("permission.result", {
            status: report.status,
            attempts: report.attempts,
            cancelled: report.cancelled,
            failed: report.failed
        });

        // Also when the screen changed under a probe that said granted: a
        // Cancel pressed during the last probe must still mean no patch.
        if (report.cancelled || this.current !== waiting || this.aborted) return this.current;
        if (report.permitted) return this.patchStep();
        if (report.status === "not-writable") return this.notWritable(install);

        // The only way here: the CHECK kept failing for a reason that is not
        // a permission refusal. That is a real failure with a real cause, so
        // it gets an error screen and keeps its diagnostics.
        const cause = this.ports.lastPermissionProbeError?.() ?? undefined;
        this.ports.log.error("permission.check-failed", { attempts: report.attempts, cause: cause ?? null });
        return this.set(state({
            step: "permission-failed",
            detail: `${report.summary} Press **Try again**. Nothing you chose is lost.`,
            permission: report,
            permissionStatus: report.status,
            error: {
                code: "IO_ERROR",
                message: report.summary,
                path: install.resourcesPath,
                ...(cause === undefined ? {} : { cause })
            },
            actions: ["retry", "cancel"]
        }));
    }

    /* -------------------------------------------------------------------- *
     * §3 step 8: patch
     * -------------------------------------------------------------------- */

    /**
     * Write the update, or stage it where writing is impossible.
     *
     * One place decides, because three callers used to call `applyPatch`
     * directly and a rule that holds on only two of them is not a rule.
     * Windows cannot rename Discord's archive while Discord holds it open, so
     * an update over a running Discord copies the bundle into place and stops
     * there; everything else patches as it always did.
     */
    private async patchStep(): Promise<FlowState> {
        if (this.aborted) return this.current;
        if (this.updatingWithDiscordOpen && this.ports.platform === "win32") return this.stageUpdate();
        return this.applyPatch();
    }

    /**
     * Windows, updating, Discord open: put the new bundle in place and leave.
     *
     * The patch itself is the one thing that cannot happen here, and it is also
     * the one thing that does not have to happen now. `helper.ts` compares the
     * installed bundle's build id against the marker Discord carries, gets
     * `build-changed`, and re-patches on its own schedule once
     * `requireDiscordClosed` is satisfied. So the write is not skipped, it is
     * handed to the process that can wait, which is the one thing the user
     * should never be asked to do.
     */
    private async stageUpdate(): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        this.set(state({ step: "patching", detail: "Getting the update ready…", busy: true, actions: [] }));

        const installed = this.ports.installModBundle();
        if (!installed.ok) {
            this.ports.log.error("bundle.install-failed", errorFields(installed.error));
            return this.failPatch(installed.error);
        }
        this.installedBundle = installed.value;
        this.remember(install);
        // THE MARKER NOW, NOT AFTER DISCORD CLOSES (audit #11). When Discord's
        // stub already loads this bundle, the update is only a marker rewrite,
        // which Windows allows while Discord runs. Without it the helper waited
        // for a quit and, 30 minutes later, said "Discord updated, quit
        // Discord", which was not true. Anything else (a stub that loads
        // another Subline path, a damaged one) stays staged for the helper.
        const adopted = this.adopt(install, installed.value.dir);
        this.updateStaged = !adopted;
        this.ports.log.info("bundle.staged", {
            build: installed.value.buildId,
            replaced: installed.value.replaced,
            dir: installed.value.dir,
            markerWritten: adopted,
            reason: adopted
                ? "Discord is open on Windows; the stub already loads this bundle, so only the marker was written"
                : "Discord is open on Windows, so the helper applies this after it closes"
        });
        return this.installHelper();
    }

    /** adoptPatch through its port. True when the marker now names this build. Never fails the update. */
    private adopt(install: DiscordInstall, modBundleDir: string): boolean {
        if (this.ports.adoptPatch === undefined) return false;
        try {
            const adopted = this.ports.adoptPatch(install, modBundleDir);
            if (!adopted.ok) {
                this.ports.log.info("bundle.adopt-skipped", errorFields(adopted.error));
                return false;
            }
            this.ports.log.info("bundle.adopted", { build: adopted.value.pluginBuildId });
            return true;
        } catch (cause) {
            this.ports.log.warn("bundle.adopt-skipped", { cause: String(cause) });
            return false;
        }
    }

    private async applyPatch(): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        this.set(state({ step: "patching", detail: "Adding Subline to Discord…", busy: true, actions: [] }));

        // Discord is checked for at step 5, but the user then picks a language
        // and may grant permission — minutes, in a slow case. Discord is in
        // Startup on most machines and relaunches itself after an update, so by
        // the time we write it can be back. On macOS that costs nothing;
        // Windows refuses to rename a file anything holds open, and the user
        // gets an unexplained write failure instead of the screen that tells
        // them to close Discord. Checking here is cheap; the failure is not.
        const stillRunning = await this.ports.listProcesses();
        // The one await before the writes: an abort (Uninstall) that landed
        // meanwhile means nothing below may run.
        if (this.aborted) return this.current;
        if (findDiscordProcesses(stillRunning, install.branch, this.ports.platform).length > 0) {
            // An UPDATE must not bounce back to the quit screen, whether Discord
            // was open all along or came back while the user was reading. On
            // macOS the write works anyway, so this is a note and not a detour;
            // on Windows it cannot, so the bundle is staged instead.
            if (this.updating) {
                this.updatingWithDiscordOpen = true;
                this.ports.log.info("patch.discord-open-during-update", {
                    branch: install.branch,
                    platform: this.ports.platform
                });
                if (this.ports.platform === "win32") return this.stageUpdate();
            } else {
                this.ports.log.warn("patch.discord-reappeared", { branch: install.branch });
                return this.checkRunning();
            }
        }

        // DISCORD MAY HAVE MOVED (audit #23). On Windows, Discord's updater
        // lays down a new app-1.0.x folder while Discord runs, and the user may
        // have spent minutes paying or granting permission since detection.
        // Discord is closed now (checked just above), so the folder it will run
        // next is settled: patch that one, never a folder it has left.
        // DISCORD'S OWN UPDATER FIRST (audit #23): a new app folder that is
        // still being unpacked can already look like Discord. Wait up to a
        // minute for it; then say so and let the user try again.
        if (!await this.updaterSettled(install)) {
            return this.failPatch({
                code: "DISCORD_UPDATING",
                message: PATCH_FAILED_COPY.updating,
                path: install.stableId
            });
        }
        if (this.aborted) return this.current;
        const target = this.relocate(install);
        if (!target.ok) return this.failPatch(target.error);
        if (target.value !== install) {
            const moved = this.ports.inspect(target.value);
            if (!moved.ok || (moved.value.kind !== "unpatched" && moved.value.kind !== "patched-by-us")) {
                return this.inspectChosen(target.value);
            }
        }
        const patchTarget = target.value;

        // The bundle goes to its runtime location FIRST, and the patch points at
        // that copy — never at a path inside our own app bundle. See
        // `modInstall.ts`: the wrong path here breaks Discord's ability to start.
        const installed = this.ports.installModBundle();
        if (!installed.ok) {
            this.ports.log.error("bundle.install-failed", errorFields(installed.error));
            return this.failPatch(installed.error);
        }
        this.installedBundle = installed.value;
        this.ports.log.info("bundle.installed", {
            build: installed.value.buildId,
            replaced: installed.value.replaced,
            dir: installed.value.dir
        });

        const patched = this.ports.patch(patchTarget, {
            modBundleDir: installed.value.dir,
            overwriteForeignMod: this.overwriteForeignMod
        });
        if (!patched.ok) {
            this.ports.log.error("patch.failed", errorFields(patched.error));
            return this.failPatch(patched.error);
        }

        this.patchReport = patched.value;
        this.patchedAt = this.ports.now();
        // BEFORE the helper is registered: macOS starts it at once, and its
        // first run must already know this Discord is ours.
        this.remember(patchTarget, {
            discordVersion: patched.value.discordVersion,
            buildId: patched.value.pluginBuildId
        });
        this.ports.log.info("patch.ok", {
            build: patched.value.pluginBuildId,
            discord: patched.value.discordVersion ?? null,
            alreadyPatched: patched.value.alreadyPatched,
            replacedMod: patched.value.replacedMod ?? null
        });
        // Until Subline reports from inside Discord, the setup is not done: a
        // run cut off from here on carries on next time (see resume).
        if (!this.updatingWithDiscordOpen) {
            try {
                this.ports.rememberUnfinishedInstall?.(patchTarget.stableId);
            } catch (cause) {
                this.ports.log.warn("setup.unfinished-save-failed", { cause: String(cause) });
            }
        }
        return this.installHelper();
    }

    /* -------------------------------------------------------------------- *
     * §3 step 8b: the background helper
     * -------------------------------------------------------------------- */

    /**
     * Install the LaunchAgent, between patching and launching.
     *
     * **The ordering is not arbitrary.** After the patch, because there is no
     * point registering a re-patcher for an install that does not exist and the
     * agent would fire once at load against nothing. Before the launch and the
     * verification, because those two steps can take minutes of a user watching
     * Discord start — and a step placed after the last screen is a step that gets
     * skipped by everyone who closes the window when they see the tick.
     *
     * A failure here is NOT fatal and does not roll anything back. Translation
     * works; what is missing is the repair after Discord's next update. So the
     * screen says exactly that and offers to carry on, because refusing to finish
     * an install that is working would be a worse answer than a named warning.
     */
    /** True once Discord's updater is not running for this Discord (or cannot be seen). Waits up to 60 s. */
    private async updaterSettled(install: DiscordInstall): Promise<boolean> {
        if (this.ports.discordUpdaterRunning === undefined) return true;
        for (let look = 0; look <= 30; look++) {
            let running: boolean;
            try {
                running = await this.ports.discordUpdaterRunning(install);
            } catch (cause) {
                this.ports.log.warn("patch.updater-check-failed", { cause: String(cause) });
                return true;
            }
            if (!running) return true;
            if (look === 0) this.ports.log.info("patch.waiting-for-discord-updater", { stableId: install.stableId });
            if (look < 30) await this.ports.sleep(2_000);
        }
        this.ports.log.warn("patch.discord-updater-still-running", { stableId: install.stableId });
        return false;
    }

    /**
     * The install to patch now: the same Discord (stable id) as the one
     * chosen, as it is on disk now. Unchanged when nothing moved or the
     * search cannot say; DISCORD_MOVED when that Discord is gone.
     */
    private relocate(install: DiscordInstall): Result<DiscordInstall> {
        let located: Result<DiscordInstall[]>;
        try {
            located = this.ports.locate(this.explicitPaths.length > 0 ? this.explicitPaths : undefined);
        } catch (cause) {
            this.ports.log.warn("patch.relocate-failed", { cause: String(cause) });
            return { ok: true, value: install };
        }
        if (!located.ok) {
            this.ports.log.warn("patch.relocate-failed", errorFields(located.error));
            return { ok: true, value: install };
        }
        const same = located.value.find(candidate => candidate.stableId === install.stableId);
        if (same === undefined) {
            // A hand-picked folder outside the search can be missing from it;
            // only a folder that is really gone is refused.
            if (located.value.some(candidate => candidate.rootPath === install.rootPath)) return { ok: true, value: install };
            if (install.fromExplicitPath) return { ok: true, value: install };
            this.ports.log.error("patch.target-gone", { path: install.rootPath, stableId: install.stableId });
            return {
                ok: false,
                error: {
                    code: "DISCORD_MOVED",
                    message: "Discord changed while Subline was waiting, so Subline did not change anything. Press Try again.",
                    path: install.rootPath
                }
            };
        }
        if (same.rootPath !== install.rootPath) {
            this.ports.log.info("patch.target-moved", { from: install.rootPath, to: same.rootPath });
            this.chosenInstall = same;
            return { ok: true, value: same };
        }
        return { ok: true, value: install };
    }

    private async installHelper(): Promise<FlowState> {
        if (this.aborted) return this.current;
        this.set(state({
            step: "installing-helper",
            detail: "Setting Subline up to repair itself after Discord updates…",
            busy: true,
            actions: []
        }));

        const result = await this.ports.installHelper();
        if (this.aborted) return this.current;
        if (!result.ok) {
            this.ports.log.error("helper.install-failed", errorFields(result.error));
            return this.set(state({
                step: "helper-failed",
                detail:
                    `${result.error.message} Translation itself is installed and will work. What is missing is the `
                    + "background check that puts Subline back after Discord updates itself. Without it, translation "
                    + "will stop working at some point and you would need to run Subline again to restore it.",
                error: result.error,
                install: this.chosenInstall ?? undefined,
                actions: ["retry", "skip-helper", "cancel"]
            }));
        }

        this.helperOutcome = result.value;
        this.ports.log.info("helper.installed", {
            applicable: result.value.applicable,
            installed: result.value.installed,
            label: result.value.label
        });
        return this.afterHelper();
    }

    /**
     * Launch and verify, unless Discord is already open under an update.
     *
     * There is nothing to launch, and a verification would read the beacon the
     * OLD build is still writing and report a foreign build: a working install
     * told it is somebody else's. Silence is the honest answer until the user
     * opens Discord themselves.
     */
    private afterHelper(): FlowState | Promise<FlowState> {
        if (this.updatingWithDiscordOpen) return this.finishWithoutLaunch();
        return this.launch();
    }

    private finishWithoutLaunch(): FlowState {
        return this.set(state({
            step: "done",
            detail: (this.updateStaged
                ? "Update ready. It finishes on its own after you close Discord, and starts the next time you open it."
                    + "\n\nNo need to close Discord now."
                : "Update installed. It starts the next time you open Discord.\n\nNo need to close Discord now.")
                // Windows: closing the window only hides Discord, so "the next
                // time you open it" never comes (field test 2026-10-12).
                + (this.ports.platform === "win32"
                    ? " When you want it, right-click the Discord icon near the clock, choose Quit Discord, then open Discord again."
                    : ""),
            install: this.chosenInstall ?? undefined,
            patch: this.patchReport ?? undefined,
            bundle: this.installedBundle ?? undefined,
            helper: this.helperOutcome ?? undefined,
            actions: ["finish"]
        }));
    }

    private failPatch(error: PatcherError): FlowState {
        // VERIFICATION_FAILED means the patcher already rolled Discord back. The
        // user must be told that, or "the install failed" reads as "my Discord
        // is now broken" — which is the state they would then try to fix by
        // hand, on a Discord that is already fine.
        const rolledBack = error.code === "VERIFICATION_FAILED";
        // A damaged backup another tool left is not ours to report: name the
        // remedy (audit #13). A file held open right after Discord was seen
        // closed is a scan, usually antivirus (audit #16), not Discord.
        const backupDamaged = error.code === "BACKUP_CORRUPT"
            || (rolledBack && this.chosenInstall !== null && error.path === this.chosenInstall.backupPath);
        const detail = backupDamaged
            ? `${error.message}${rolledBack ? ` Discord has been put back as it was. ${PATCH_FAILED_COPY.reinstall}` : ""}`
            : rolledBack
                ? `${error.message} Discord has been put back exactly as it was, so nothing is broken. Please report this.`
                : error.code === "FILE_IN_USE" && !this.updatingWithDiscordOpen
                    ? PATCH_FAILED_COPY.scanning
                    : error.message;
        return this.set(state({
            step: "patch-failed",
            detail,
            error,
            install: this.chosenInstall ?? undefined,
            actions: ["retry", "cancel"]
        }));
    }

    /* -------------------------------------------------------------------- *
     * §3 step 9 / §7: launch and verify honestly
     * -------------------------------------------------------------------- */

    private async launch(): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.detect();

        // Let macOS finish talking before opening a window on top of it.
        //
        // A real run produced three interruptions at once: Apple's "cannot
        // update or delete other applications" dialog, the background-activity
        // notification from registering the LaunchAgent, and Discord
        // relaunching. Individually each is fine; simultaneously they read as a
        // machine doing things to itself, which is the last impression a tool
        // that modifies another app should give.
        //
        // Only for users who actually went through the permission step —
        // someone who already had the grant sees no dialogs, so a pause would
        // cost them time for nothing. Awaited through `ports.sleep`, which is
        // the injected clock, so this is deterministic in tests rather than a
        // real delay.
        if (this.permissionPrompted) {
            this.set(state({
                step: "launching",
                detail: "Finishing up. macOS may still be showing you a prompt. Discord opens in a moment.",
                busy: true,
                actions: []
            }));
            await this.ports.sleep(SETTLE_BEFORE_LAUNCH_MS);
        }

        if (this.aborted) return this.current;
        this.set(state({ step: "launching", detail: "Starting Discord…", busy: true, actions: [] }));
        const launched = await this.ports.launchDiscord(install);
        this.launchedAt = this.ports.now();

        if (!launched.ok) {
            this.ports.log.warn("discord.launch-failed", errorFields(launched.error));
            return this.set(state({
                step: "launch-failed",
                detail:
                    `${launched.error.message} Subline is installed. Open Discord yourself and Subline will check whether `
                    + "translation is working.",
                error: launched.error,
                install,
                actions: ["retry", "skip-launch", "cancel"]
            }));
        }
        return this.verify();
    }

    /** The settings show Subline was used here before: an update. */
    private priorUse = false;

    /**
     * This run is an update over an existing install. Language and key steps
     * are skipped (their answers are the user's saved settings), and verify's
     * advice treats the engine configuration as the user's standing choice.
     */
    private updating = false;

    /**
     * This update found Discord open, and is finishing without touching it.
     * Set on an update only: it is what suppresses the quit gate, the launch
     * and the verification, none of which a fresh install may skip.
     */
    private updatingWithDiscordOpen = false;

    /**
     * The bundle is in place but Discord has not been patched with it yet
     * (Windows, Discord open). Decides which of the two last sentences is true.
     */
    private updateStaged = false;

    /** Carrying on an unfinished setup, or repairing one: skip language and plan (see afterDiscordClosed). */
    private resuming = false;
    /** Repair rounds run after Subline did not start in the Discord we opened. */
    private recoveryRounds = 0;
    /** Subline has reported from inside Discord on this run's latest check. */
    private runningSeen = false;

    private async verify(): Promise<FlowState> {
        const patch = this.patchReport;
        if (patch === null) return this.detect();

        // STAY UNTIL PROOF (fix B, 2026-10-13). The last screen shows at once,
        // but it says "checking" and offers no Finish until Subline reports
        // from inside Discord (`loaded`, which takes seconds, not a translation,
        // which can take minutes). Then it says Subline is running. If Subline
        // never reports, the installer repairs and restarts Discord itself
        // (recover), up to MAX_RECOVERY_ROUNDS, and only then says what to do.
        this.runningSeen = false;
        const done = this.set(state({
            step: "done",
            detail: this.checkingDetail(),
            patch,
            bundle: this.installedBundle ?? undefined,
            // Carried to the last screen so "installed, but it will not repair
            // itself" is visible where the user actually looks, rather than only
            // in the log.
            helper: this.helperOutcome ?? undefined,
            // No way on until the check ends (see doneActions).
            busy: true,
            actions: []
        }));

        this.verifying = this.ports.verify({
            // The build id comes from the patch we just made, so a beacon
            // written by somebody else's copy of the plugin cannot confirm this
            // install. Never a guess, in either direction.
            expectedBuildId: patch.pluginBuildId,
            patchedAt: this.patchedAt,
            launchedAt: this.launchedAt,
            sleep: ms => this.ports.sleep(ms),
            clock: () => this.ports.now(),
            onProgress: report => {
                if (report.loaded) this.sawSublineRunning();
            },
            ...(this.ports.verifyTimeoutMs === undefined ? {} : { timeoutMs: this.ports.verifyTimeoutMs }),
            ...(this.ports.verifyPollIntervalMs === undefined ? {} : { pollIntervalMs: this.ports.verifyPollIntervalMs })
        }).then(async report => {
          try {
            this.ports.log.info("verify.result", {
                status: report.status,
                confirmed: report.confirmed,
                loaded: report.loaded,
                identity: report.identity,
                tier: report.tier,
                errorCode: report.errorCode ?? null,
                round: this.recoveryRounds
            });
            // A fresh status file from ANOTHER build is Subline running too: the
            // helper applied a newer build from the feed meanwhile. Never a
            // repair over it (that would put this older build back).
            const running = report.loaded || report.status === "foreign-beacon";
            if (running) this.sawSublineRunning();
            // Only while the user is still on the last screen. A run that moved
            // on (Cancel, Uninstall, a restart) keeps whatever it is showing.
            if (this.current.step !== "done") return this.current;
            if (!running) {
                if (this.recoveryRounds < MAX_RECOVERY_ROUNDS) return await this.recover(report);
                // The unfinished mark stays: the next run carries on again.
                this.ports.log.error("verify.never-started", { status: report.status, rounds: this.recoveryRounds });
                return this.set(state({
                    ...this.current,
                    detail: this.neverStartedDetail(),
                    busy: false,
                    verification: report,
                    actions: this.doneActions()
                }));
            }
            return this.set(state({
                ...this.current,
                // The report's own sentence, unedited, whenever it has something
                // to say: `verifyOnce` is the module that decides what may be
                // claimed, and rewording it here is exactly how a "could not
                // confirm" becomes a green tick. "Nothing arrived yet" is not
                // news, so the plain sentence stays.
                detail: report.status === "loaded-idle" || report.status === "foreign-beacon" ? this.plainDoneDetail() : report.summary,
                busy: false,
                verification: report,
                actions: this.doneActions()
            }));
          } catch (cause) {
            // Never a busy screen with no way out (audit #20's guard, for the
            // repair chain that runs inside this promise).
            this.ports.log.error("verify.chain-failed", { cause: String(cause) });
            return this.set(state({ step: "done", detail: this.neverStartedDetail(), busy: false, actions: this.doneActions() }));
          }
        });

        return done;
    }

    /**
     * A repair round, Discord just closed: Discord's updater may replace its
     * files right after it quits (macOS applies a downloaded update then).
     * Patch after that, not before.
     */
    private async settleThenPermission(): Promise<FlowState> {
        this.set(state({ step: "patching", detail: "Adding Subline to Discord again…", busy: true, actions: [] }));
        await this.ports.sleep(RECOVERY_SETTLE_MS);
        if (this.aborted) return this.current;
        return this.permissionStep();
    }

    /** Subline reported from inside Discord: the setup is finished, and the screen says so at once. */
    private sawSublineRunning(): void {
        if (this.runningSeen) return;
        this.runningSeen = true;
        this.resuming = false;
        try {
            this.ports.clearUnfinishedInstall?.();
        } catch (cause) {
            this.ports.log.warn("setup.unfinished-clear-failed", { cause: String(cause) });
        }
        this.ports.log.info("verify.running", { round: this.recoveryRounds });
        if (this.current.step === "done") {
            this.set(state({ ...this.current, detail: this.plainDoneDetail(), busy: false, actions: this.doneActions() }));
        }
    }

    /**
     * SUBLINE DID NOT START IN THE DISCORD WE OPENED (fix B). Seen on the first
     * customer's Mac: Discord updated itself right after it opened, which
     * replaced its files and removed Subline. Quit the Discord we opened a
     * minute ago, give Discord's own updater a moment to finish, then the
     * usual path again: permission, patch (a repair when Subline was
     * removed), launch, check.
     */
    private async recover(report: VerificationReport): Promise<FlowState> {
        const install = this.chosenInstall;
        if (install === null) return this.current;
        this.recoveryRounds++;
        this.resuming = true;
        // A repair is never an "update under an open Discord": that path
        // skips the launch and the check, and would end on "no need to close
        // Discord" with Subline not running in it.
        this.updating = false;
        this.updatingWithDiscordOpen = false;
        this.ports.log.warn("verify.recover", { round: this.recoveryRounds, status: report.status });
        // NEVER A QUIT BEHIND THE USER'S BACK: they may be in a call by now.
        // The quit gate (resume copy, one press "Quit Discord for me") when
        // Discord is open; straight on when it is not (afterDiscordClosed).
        return this.checkRunning();
    }

    /**
     * Resolves once the background confirmation has reported, with the state it
     * left behind — or at once with the current state when none is running. A
     * repair round starts a new confirmation, so wait for the last one.
     */
    async settled(): Promise<FlowState> {
        let watched: Promise<FlowState> | null;
        do {
            watched = this.verifying;
            if (watched !== null) await watched;
        } while (watched !== this.verifying);
        return this.current;
    }

    /**
     * The last screen's buttons once the check has ended, either way.
     * Discord is already opening; "Open Discord" is for someone who closed
     * it, or who quit it to restart it. The browser add-on is drawn under
     * this (doneScreen.ts).
     */
    private doneActions(): FlowActionType[] {
        return ["open-discord", "finish"];
    }

    private checkingDetail(): string {
        return "Subline is installed. Discord is opening. Checking that Subline starts in it…";
    }

    private neverStartedDetail(): string {
        return "Subline is installed, but it did not start in Discord. "
            + (this.ports.platform === "win32"
                ? "Right-click the Discord icon near the clock, choose Quit Discord, then open Discord again. "
                : "Quit Discord completely (Discord menu, Quit Discord) and open it again. ")
            + "If Subline is still not in Discord's settings, write to support@subline.page."
            + (this.usedBefore() ? " Your purchase is safe." : "");
    }

    /**
     * Subline was used on this computer before (its settings say so, or a
     * code is saved). Only then can there be a purchase to reassure about:
     * since 0.2.8 a new user buys inside Discord, after this installer.
     * Unknown counts as used, so a payer is never left without the line.
     */
    private usedBefore(): boolean {
        try {
            return this.priorUse || this.ports.priorSublineUse() || this.ports.hasSublineCode();
        } catch {
            return true;
        }
    }

    /**
     * The plan and the link both live inside Discord now (spec 0.2.8). Said
     * as a condition, because an update over a linked account sees no bar.
     */
    private plainDoneDetail(): string {
        return this.runningDetail() + "You can close this window.";
    }

    /**
     * Subline is proven running in the open Discord: said on the last
     * screen, and on "already set up" (which adds its background-updates
     * line after it).
     */
    private runningDetail(): string {
        return "Subline is running in Discord. If Discord asks you to link your Discord account, "
            + "press **Link**. Messages in other languages then get a translation underneath them. ";
    }

    /**
     * "Open Discord" on the last screen: launch it again (it was already
     * opened once). Never repeats the install or the check. A failure says so
     * in the line, with its cause in the log.
     */
    private async openDiscord(): Promise<FlowState> {
        const install = this.chosenInstall;
        const shown = this.current;
        if (install === null) return shown;
        this.hold();
        let launched: Result<true>;
        try {
            launched = await this.ports.launchDiscord(install);
        } catch (cause) {
            launched = { ok: false, error: { code: "IO_ERROR", message: "Discord could not be started.", cause: String(cause) } };
        }
        // The background check may have landed meanwhile: keep what it said.
        const latest = { ...this.current, busy: shown.busy, actions: shown.actions, error: shown.error };
        if (launched.ok) {
            this.ports.log.info("discord.opened", {});
            return this.set(latest);
        }
        this.ports.log.warn("discord.open-failed", errorFields(launched.error));
        return this.set({ ...latest, detail: `${launched.error.message} Open Discord yourself.` });
    }
}

/**
 * Did this run end in a state a user would call success?
 *
 * Reads `confirmed` and nothing else. Not `step === "done"` — `done` is reached
 * by every honest outcome including "installed, but we could not confirm it is
 * working", and treating arrival at the last screen as success is precisely the
 * false confidence spec §7 was written about.
 */
export function isConfirmedSuccess(state: FlowState): boolean {
    return state.step === "done" && state.verification?.confirmed === true;
}
