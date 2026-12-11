/**
 * The background helper (spec §6) — one run.
 *
 * ## It is two things, and shipping only the first would be shipping a corpse
 *
 * **Trigger A — Discord updated and wiped the injection.** Mechanical, always
 * fixable. This is the failure that removed Vencord from this project's own
 * machine mid-session and cost a day of misdiagnosis. Detected by comparing the
 * version we last patched against with what is on disk now, and by asking whether
 * the patch we wrote is still there. Repaired with the *existing* patcher — there
 * is deliberately no second patch path in this file.
 *
 * **Trigger B — a new mod build is published.** Discord ships a new frontend,
 * Vencord's webpack finders stop locating `MessageStore` / `FluxDispatcher`, the
 * mod loads and renders nothing, and **no amount of re-patching fixes it**. It
 * needs new code. So the helper is an updater as well as a re-patcher, or the
 * product dies quietly the first time Discord rewrites its frontend, with no
 * error anywhere.
 *
 * ## Rules this file holds itself to
 *
 * 1. **Never race the updater.** Nothing is written until `awaitDiscordSettled`
 *    says the install has stopped moving. Deferring costs one interval; patching
 *    mid-update costs a Discord that will not start.
 * 2. **Never silently overwrite somebody else's mod.** If an install has become
 *    `patched-by-other` since we patched it, the user installed something. Spec §3
 *    step 4 is "detect, explain, let them choose" — and a background process
 *    cannot ask, so it does nothing and says so in the log.
 * 3. **Never claim more than the evidence.** A patch that verifies is a patch, not
 *    a working install; `health.ts` is a separate judgement with its own, much
 *    more cautious rules.
 * 4. **Silent by default, but not silent about the unfixable.** Both triggers act
 *    without prompting. A failure the helper cannot repair raises an alert, which
 *    reaches a notification and a file the app reads.
 * 5. **Every decision is logged with its reason**, including the decision to do
 *    nothing. This log is the only record of what happened while nobody was
 *    watching, so "we skipped install X because Discord was running" has to be in
 *    it — otherwise a helper that never repairs anything looks exactly like a
 *    helper with nothing to repair.
 */

import type { RestartReport } from "../app/discordProcess.js";
import type { FlowLogger } from "../app/flow.js";
import type { InstalledModBundle } from "../app/modInstall.js";
import type { ModBundle } from "../bundle/bundle.js";
import { bundleContentIdOf, sameBundleBytes } from "../bundle/bundle.js";
import { compareVersions } from "../patcher/compareVersions.js";
import type { DiscordInstall } from "../patcher/locate.js";
import type { AdoptReport, PatchIdentity, PatchReport, UnpatchReport } from "../patcher/patch.js";
import type { PatchMarker } from "../patcher/marker.js";
import type { PatcherError, PatcherErrorCode, Result } from "../patcher/result.js";
import { sameLoaderPath } from "../patcher/ownership.js";
import { withPatchLock } from "../patcher/patchLock.js";
import type { InstallState } from "../patcher/state.js";
import type { DiscordBuildInfo } from "../patcher/version.js";
import type { VerificationReport, VerifyOptions } from "../verify/verify.js";
import type { Alert, AlertCode, AlertRaised } from "./alerts.js";
import type { AppUpdatePorts } from "./appUpdate.js";
import { runAppUpdate } from "./appUpdate.js";
import { raiseAlert, repeatMsFor, resolveAlert } from "./alerts.js";
import type { HealthObservation } from "./health.js";
import { observeHealth } from "./health.js";
import type { ReleaseManifest, ReleaseVerifier } from "./release.js";
import { assertTrustedUrl, DEFAULT_VERIFIERS, isNewerBuild, parseReleaseManifest, verifyDownload } from "./release.js";
import type { SettleOptions } from "./settle.js";
import { awaitDiscordSettled } from "./settle.js";
import type { GuardDiscord, GuardReport } from "./guard.js";
import {
    adoptionVerdict, advanceGuard, buildGuardReport, GUARD_USER_NOTICE_ENABLED, guardNoticeTextFor, noteSent, overallState,
    rememberSeen, reportKey, safeCode, sendDecision, userNoticeDue
} from "./guard.js";
import type { HelperState, RestartPendingWhy } from "./state.js";
import { emptyHelperState } from "./state.js";

/* ------------------------------------------------------------------------ *
 * Ports — every piece of I/O, injected
 * ------------------------------------------------------------------------ */

export interface HelperPorts {
    platform: NodeJS.Platform;
    productVersion: string;
    log: FlowLogger;
    now(): number;
    sleep(ms: number): Promise<void>;

    /** Subline's per-user directory, or `null` on a platform we do not support. */
    productDir: string | null;
    /** Where the installed mod bundle lives. */
    modBundleDir: string | null;

    locate(): Result<DiscordInstall[]>;
    inspect(install: DiscordInstall): Result<InstallState>;
    readMarker(resourcesPath: string): Result<PatchMarker | null>;
    readDiscordVersion(install: DiscordInstall): Result<DiscordBuildInfo>;
    /** The patcher's own standalone health check — reused, never reimplemented. */
    verifyPatch(install: DiscordInstall, expected: PatchIdentity): Result<true>;
    /** `patchInstall`. The one and only way this helper writes to Discord. */
    patch(install: DiscordInstall, options: { modBundleDir: string }): Result<PatchReport>;
    /**
     * `adoptPatch`: write the marker beside OUR stub when it is missing or wrong,
     * touching nothing else (safe while Discord runs). Optional so a port set
     * without it still works: the install then goes through a full patch.
     */
    adopt?(install: DiscordInstall, options: { modBundleDir: string }): Result<AdoptReport>;

    inspectBundle(dir: string): Result<ModBundle>;
    /** Copy a freshly downloaded bundle to the runtime location. */
    installBundle(sourceDir: string): Result<InstalledModBundle>;
    /**
     * The mod bundle inside the Subline app this helper runs from
     * (`<resources>/mod`), or null/absent (a dev run, a test, a platform
     * with none). When its bytes differ from the installed bundle's and it is
     * not older, it replaces the installed one (syncShippedBundle).
     */
    shippedBundleDir?: string | null;

    discordRunning(install: DiscordInstall): Promise<boolean>;
    /**
     * Windows: is a running Discord using THIS app folder (audit 2026-10-06
     * #28)? The Discord still running the OLD app-1.0.x folder after an update
     * does not hold the NEW folder's app.asar, so the repair can be written
     * while the user keeps Discord open. Absent, or when the paths cannot be
     * read: the same answer as discordRunning. Used only where a write needs
     * Discord closed, never for "quit and reopen" notices.
     */
    discordHoldsInstall?(install: DiscordInstall): Promise<boolean>;
    /** Windows: when Discord last really quit (the mod's quit hook writes it), or null. */
    discordQuitAt?(): number | null;
    /** Milliseconds since the computer started, or null. */
    uptimeMs?(): number | null;
    mtimeOf(path: string): number | null;

    readState(): HelperState;
    writeState(state: HelperState): Result<string>;

    /** Where the release manifest lives, or `null` to disable trigger B entirely. */
    releaseManifestUrl: string | null;
    fetchText(url: string): Promise<Result<string>>;
    fetchBinary(url: string): Promise<Result<Uint8Array>>;
    /** Unpack a verified artefact to a scratch directory holding the bundle. */
    unpack(bytes: Uint8Array, artifactName: string): Promise<Result<string>>;
    discardUnpacked(dir: string): void;

    /** `verifyOnce` — the beacon reader, reused. */
    verifyBeacon(options: VerifyOptions): VerificationReport;
    notify(alert: Alert): Promise<void>;
    /**
     * The restart window (0.2.9): a centred window with "Later" and "Restart
     * Discord", which gives up by itself after `prompt.timeoutMs`. Resolves
     * to what the user chose; "failed" when no window could be shown. Optional
     * with `restartDiscord`: without both, the notice is a notification.
     */
    askRestart?(prompt: RestartPrompt): Promise<RestartChoice>;
    /**
     * Quit this Discord and open it again (`restartDiscord` in
     * app/discordProcess.ts). Called ONLY after the user clicked "Restart
     * Discord". Never leaves Discord closed without trying to open it.
     *
     * `beforeOpen` runs once Discord is closed and before it is opened: the
     * helper repairs it there (a Discord update that landed while the window
     * was open, or the Windows repair that waits on a closed Discord). It
     * returns the install to open, freshly located (a Windows update moves
     * Discord to a new folder), or null for the one given. Whatever it does
     * or throws, Discord is opened.
     */
    restartDiscord?(install: DiscordInstall, beforeOpen?: () => Promise<DiscordInstall | null>): Promise<RestartReport>;

    /**
     * Windows: whether the scheduled task that runs this helper still exists.
     * Uninstall deletes it, but a run already in progress (waiting for Discord
     * to close) used to carry on: patch Discord, write its memory, and even
     * register the task again. Checked before every write. Absent on macOS,
     * where removing the LaunchAgent stops the running job itself.
     */
    stillRegistered?(): Promise<boolean>;
    /** Put back a bundle an interrupted swap left aside (modInstall recoverModBundle). */
    recoverBundle?(dir: string): Result<boolean>;
    /**
     * True when a loader path lives in ANOTHER user's home folder: a Discord
     * set up by another account on this computer, which this helper must
     * never touch (re-patching it to this account's path breaks Discord for
     * the other account, and the two helpers then fight over it).
     */
    isOtherAccountLoader?(loaderPath: string): boolean;
    /**
     * `unpatchInstall`: put Discord's own code back. Used only when Subline
     * cannot run and an older stub would stop Discord starting (the bundle is
     * gone under a pre-0.2.3 stub), or when an interrupted patch could not be
     * finished. Optional: without it those cases are only reported.
     */
    unpatch?(install: DiscordInstall): Result<UnpatchReport>;
    /**
     * Stable ids the INSTALLER's own record names (patched-installs.json,
     * written on every successful patch). Ownership evidence when the
     * helper's memory is empty: a lost helper-state.json, or a Discord update
     * before the helper's first run (audit 2026-10-06 #34, #49).
     */
    rememberedStableIds?(): ReadonlySet<string>;
    /**
     * Windows: another app-x.y.z folder of this install's branch still
     * carries Subline's stub or marker (the folder the user's Discord ran
     * before it updated). Evidence of ownership like the two above.
     */
    siblingCarriesOurMark?(install: DiscordInstall): boolean;
    /**
     * macOS launcher layout (0.2.15): the NEWER whole real apps waiting
     * beside this Discord (locate.ts macWaitingHosts), oldest first. Absent or
     * empty: nothing waits.
     */
    waitingCopies?(install: DiscordInstall): DiscordInstall[];
    /** Size of a helper-state.json that exists but does not parse, or null. */
    stateUnreadable?(): number | null;
    /**
     * The app updating itself (appUpdate.ts, 0.2.15). Absent: the app is
     * never replaced (tests, a dev run, a platform without it).
     */
    appUpdate?: AppUpdatePorts;
    /**
     * The guard (guard.ts, 0.2.15): adoption of a Discord installed after
     * Subline, the report to the relay, the user notice. Absent: none of it
     * (tests written before the guard, a dev run).
     */
    guard?: GuardPorts;
}

/** What the guard needs from the machine. Nothing here throws. */
export interface GuardPorts {
    /** POST the report; true when the relay took it. Bounded by GUARD_SEND_TIMEOUT_MS. */
    send(report: GuardReport): Promise<boolean>;
    /** The install id scrambled the way the relay keys it (16 hex), or null. */
    installHash(): string | null;
    /** 32 random hex, for this helper's own id. */
    randomId(): string;
    /** The first 16 hex of SHA-256 of a text. */
    hash16(text: string): string;
    /**
     * False when the user removed Subline.app (macOS, the guard copy only: the
     * Mac way to uninstall is the Trash). True, or null when it cannot be told.
     */
    appPresent(): boolean | null;
    /** The helper runs from the guard copy in Subline's folder (old computers, helperUpgrade.ts in the mod). */
    runningFromCopy(): boolean;
    /** Tests only: the user notice flag. Default GUARD_USER_NOTICE_ENABLED (off). */
    noticeEnabled?: boolean;
}

export interface HelperRunOptions {
    settle?: SettleOptions;
    /** How often trigger B goes near the network. */
    updateIntervalMs?: number;
    alertRepeatMs?: number;
    healthMinObservations?: number;
    healthMinWindowMs?: number;
    verifiers?: readonly ReleaseVerifier[];
    /** Check for a new build regardless of the throttle. */
    forceUpdateCheck?: boolean;
}

/** How long a repair may wait on a running Discord before the user is told to quit it (Windows). */
export const QUIT_REQUIRED_AFTER_MS = 30 * 60_000;

/**
 * After the helper asks the user to quit Discord, the runs in this window wait
 * (bounded) for Discord to close instead of looking once (audit #47). The
 * user acts right after the notice, and a quit and reopen inside a 5 minute
 * task interval was otherwise never seen.
 */
export const QUIT_WATCH_WINDOW_MS = 30 * 60_000;
/** Inside a 5 minute task interval and its 10 minute limit, so a scheduled run is never dropped. */
export const QUIT_WATCH_WAIT_MS = 4 * 60_000 + 45_000;
export const QUIT_WATCH_POLL_MS = 10_000;
/**
 * A run started by Discord's own quit (the quit hook, audit #28): Discord is
 * still in the process list for a few seconds while it exits. Wait up to
 * 30 s, looking every 2 s, before calling it running.
 */
export const QUIT_HOOK_FRESH_MS = 2 * 60_000;
export const QUIT_HOOK_WAIT_MS = 30_000;
export const QUIT_HOOK_POLL_MS = 2_000;
/**
 * The runs just after logon (audit #47): Discord starts with Windows and
 * races the helper. While a repair is pending, these runs may wait up to
 * 2 minutes for Discord to close, looking every 10 s.
 */
export const LOGON_WINDOW_MS = 10 * 60_000;
export const LOGON_WAIT_MS = 2 * 60_000;

/** How long a failed rewrite of an older stub form waits before the next try. */
export const STUB_UPGRADE_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

/** What the helper asks a Windows user to do when a running Discord blocks a repair. */
export const QUIT_COPY = {
    discordUpdated:
        "Discord updated. To turn Subline back on, right-click the Discord icon near the clock and choose Quit Discord. "
        + "Leave it closed for a minute while Subline puts itself back, then open Discord again.",
    repairNeeded:
        "Subline needs to repair Discord. Right-click the Discord icon near the clock and choose Quit Discord. "
        + "Leave it closed for a minute while Subline repairs it, then open Discord again."
} as const;

/**
 * The notice when the helper put Subline's missing files back while Discord
 * was running (field test F1). That Discord started without Subline and the
 * in-Discord notice cannot show, so a system notification is the only voice.
 * Windows names the tray: closing Discord's window only hides it there.
 * No apostrophes: the Windows notifier replaces quote characters.
 */
export const RESTORED_COPY = {
    mac: "Subline is back. Quit and reopen Discord to turn it on.",
    win: "Subline is back. To turn it on, right-click the Discord icon near the clock, choose Quit Discord, then open Discord again."
} as const;

export function restoredCopyFor(platform: NodeJS.Platform): string {
    return platform === "win32" ? RESTORED_COPY.win : RESTORED_COPY.mac;
}

/**
 * The other two restart notices, per platform. On Windows, closing Discord's
 * window only hides it near the clock, so "quit and reopen" is spelled out
 * the same way as RESTORED_COPY. No quote characters (Windows notifier).
 */
export const RESTART_COPY = {
    updated: {
        mac: "Subline updated. Quit and reopen Discord to use the new version.",
        win: "Subline updated. To use the new version, right-click the Discord icon near the clock, choose Quit Discord, then open Discord again."
    },
    repaired: {
        mac: "Discord updated and Subline has been restored. Quit and reopen Discord to start translating again.",
        win: "Discord updated and Subline has been restored. To start translating again, right-click the Discord icon near the clock, choose Quit Discord, then open Discord again."
    }
} as const;

export function restartCopyFor(kind: keyof typeof RESTART_COPY, platform: NodeJS.Platform): string {
    return platform === "win32" ? RESTART_COPY[kind].win : RESTART_COPY[kind].mac;
}

/**
 * The window after a Discord update repaired under a running Discord (owner,
 * 2026-10-20). A banner was missed: macOS filed it under Script Editor and it
 * went away. The same words on both platforms, because the button does the
 * quitting (the tray on Windows included). RESTART_COPY.repaired stays the
 * banner for when no window can be shown.
 */
export const RESTART_PROMPT = {
    message: "Discord updated, and Subline is back. Restart Discord to turn it on.",
    later: "Later",
    restart: "Restart Discord"
} as const;

/**
 * How long the window waits for a click before it closes by itself. The run
 * waits with it, and a Windows run may last 10 minutes (ExecutionTimeLimit)
 * with up to 5 of them spent waiting for an update to land first.
 */
export const RESTART_PROMPT_TIMEOUT_MS = 4 * 60_000;

/**
 * A restart notice still unanswered (Discord not reopened since) is not
 * repeated for a new event inside this time. Discord can update twice in a
 * row: on 2026-10-20 it went 0.0.416, 0.0.417, 0.0.418 in 29 s, each repair
 * was a new event, and the owner got two identical notices. One restart
 * answers both. Longer than the window stays open, so two windows never
 * stack across runs. A reopen seen in the beacon ends it at once.
 */
export const RESTART_NOTICE_QUIET_MS = 30 * 60_000;

/** The scheduled task's ExecutionTimeLimit (scheduledTask.ts, PT10M). */
export const WINDOWS_RUN_LIMIT_MS = 10 * 60_000;
/**
 * What "Restart Discord" may need after the click, kept free of the window:
 * a polite quit and a forced one (15 s each), the repair (its settle capped
 * at RESTART_SETTLE_MAX_MS), and two tries at opening.
 */
export const RESTART_RESERVE_MS = 3 * 60_000;
export const RESTART_SETTLE_MAX_MS = 60_000;
/** A window shorter than this is not worth showing. */
export const RESTART_PROMPT_MIN_MS = 60_000;
/**
 * The window gives up by itself; this is the guard if it does not (a
 * dialog that never appeared and never closes). The run is never held for
 * ever.
 */
export const RESTART_PROMPT_GRACE_MS = 30_000;

export interface RestartPrompt {
    message: string;
    later: string;
    restart: string;
    timeoutMs: number;
}

/** What the window answered. "timeout": nobody clicked. "failed": no window could be shown. */
export type RestartChoice = "restart" | "later" | "timeout" | "failed";

/**
 * Five minutes: the helper's own schedule on both platforms, so every run
 * asks. It was six hours, to keep the network quiet, and a crash fix then
 * took up to six hours to reach paying users (owner, 2026-10-13: "the update
 * should be instant"). The question is one small file (about 500 bytes).
 */
export const DEFAULT_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Errors that will not fix themselves, and are surfaced the first time they
 * happen. Everything else gets `REPATCH_FAILURES_BEFORE_ALERT` attempts first,
 * because a transient IO error while an update is landing is not news.
 */
const IMMEDIATE_PATCH_ALERTS: readonly PatcherErrorCode[] = [
    "ROLLBACK_FAILED",
    "VERIFICATION_FAILED",
    "PERMISSION_DENIED",
    "READ_ONLY_VOLUME",
    "MOD_BUNDLE_INVALID",
    "BROKEN_INSTALL",
    "NOT_WRITABLE"
];

/**
 * The half-patched states where Discord's own archive is gone.
 *
 * `patchInstall` reports these as `BROKEN_INSTALL` — it CANNOT return
 * `BACKUP_MISSING`, which belongs to unpatch, and an earlier version of this file
 * matched on that code and was therefore dead. The distinction earns its place
 * because the remedy differs: an ordinary failed re-patch leaves a working
 * Discord, while these leave one that only Discord's own reinstall can repair
 * (spec §8), and that is a different sentence.
 */
const BACKUP_GONE_REASONS: readonly string[] = ["our-patch-without-backup", "asar-and-backup-missing"];

export const REPATCH_FAILURES_BEFORE_ALERT = 2;
export const UPDATE_FAILURES_BEFORE_ALERT = 3;
/**
 * And at least this long of failing in a row (2026-10-13). The count of 3 was
 * set for checks 6 hours apart; at 5 minutes, 3 failures is 10 minutes offline
 * on a plane, not a broken product. So the count needed grows with the check
 * rate: 3 at 6 hours, 144 at 5 minutes, about 12 hours either way.
 */
export const UPDATE_FAILURE_ALERT_AFTER_MS = 12 * 60 * 60 * 1000;

/** How many failed checks in a row raise the alert, for this check interval. */
export function updateFailuresBeforeAlert(intervalMs: number): number {
    const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_UPDATE_INTERVAL_MS;
    return Math.max(UPDATE_FAILURES_BEFORE_ALERT, Math.ceil(UPDATE_FAILURE_ALERT_AFTER_MS / interval));
}

/* ------------------------------------------------------------------------ *
 * The run report
 * ------------------------------------------------------------------------ */

export type DecisionKind =
    | "scan"
    | "repatch"
    | "update"
    | "health"
    | "alert"
    /** The restart window and what came of it (0.2.9). */
    | "restart"
    /** The app updating itself (appUpdate.ts, 0.2.15). */
    | "app";

export interface HelperDecision {
    at: number;
    kind: DecisionKind;
    /** What was done, or not done. */
    outcome: string;
    /** WHY — the half that a log of actions alone always loses. */
    reason: string;
    fields: Record<string, string | number | boolean | null>;
}

export interface HelperRunReport {
    at: number;
    /** Every Discord found. */
    found: number;
    /** Those Subline has patched, and therefore may act on. */
    managed: number;
    repatched: string[];
    /** Not now — Discord open, or an update still landing. Normal, not a failure. */
    deferred: string[];
    failed: string[];
    updateChecked: boolean;
    /** The build id installed by this run, when trigger B fired. */
    updateInstalled: string | null;
    health: HealthObservation | null;
    alerts: AlertRaised[];
    decisions: HelperDecision[];
    summary: string;
    /**
     * Every deferral this run made is the same as the previous run's (same
     * install, same reason). The log keeps one line for such a run.
     */
    repeatDeferral?: boolean;
    /**
     * Every Discord this run skipped (not ours) is the same set, for the same
     * reasons, as the previous run's. False when the set changed. Undefined
     * when nothing was skipped.
     */
    repeatUnmanaged?: boolean;
    /** Windows: the helper's task was removed (Uninstall) while this run was going. Nothing was written. */
    uninstalled?: boolean;
}

/* ------------------------------------------------------------------------ */

class Run {
    readonly decisions: HelperDecision[] = [];
    readonly alerts: AlertRaised[] = [];
    readonly repatched: string[] = [];
    readonly deferred: string[] = [];
    readonly failed: string[] = [];
    state: HelperState = emptyHelperState();
    /** How many Discords were located, whether or not they are ours. */
    found = 0;
    updateChecked = false;
    updateInstalled: string | null = null;
    health: HealthObservation | null = null;
    /** The release manifest this run fetched (null: not due, or the fetch failed). */
    manifest: ReleaseManifest | null = null;
    /** Set once the helper's registration is found gone: nothing more is written. */
    uninstalled = false;
    /** What this run deferred, as stable keys (see HelperState.lastDeferralKey). */
    readonly deferralKeys: string[] = [];
    /** What this run skipped, as stable keys (see HelperState.lastUnmanagedKey). */
    readonly unmanagedKeys: string[] = [];
    /** Stable ids this run took out of `released` (see collectManaged). */
    readonly unreleased: string[] = [];
    /** The bundle installed right now (after any update this run made). */
    bundle: ModBundle | null = null;
    /**
     * This run is putting back Subline's files, which were missing or unusable
     * when it began (field test F1). A restart notice it raises says so.
     */
    restoringFiles = false;
    /**
     * The restart window this run shows once its work is saved. One at most:
     * a second repair in the same run is the same request.
     */
    restartPrompt: { install: DiscordInstall; alert: Alert } | null = null;
    /**
     * A tighter settle for the repair between "Restart Discord" and the
     * reopen: Discord is closed and waits on it, and a Windows run has a hard
     * 10 minute limit.
     */
    settleCap: SettleOptions | null = null;
    /** Guard: why each failed repair failed (rootPath -> code), for the report. */
    readonly failCodes = new Map<string, string>();
    /** Guard: why each deferred repair waits (rootPath -> settle status). */
    readonly deferWhy = new Map<string, string>();
    /** Guard: a newer Discord waiting to start that could not be given Subline (stableId -> code). */
    readonly waitingFail = new Map<string, string>();
    /** Guard: Discords adopted this run (installed after Subline). */
    readonly adopted = new Set<string>();
    /** Guard: Subline.app was removed (the Trash): this run changes nothing. */
    dormant = false;

    constructor(
        readonly ports: HelperPorts,
        readonly options: HelperRunOptions
    ) {}

    decide(
        kind: DecisionKind,
        outcome: string,
        reason: string,
        fields: Record<string, string | number | boolean | null> = {}
    ): void {
        const decision: HelperDecision = { at: this.ports.now(), kind, outcome, reason, fields };
        this.decisions.push(decision);
        // The log takes scalars only and caps every string (see `log.ts`), so the
        // reason cannot become a channel for anything it should not carry.
        this.ports.log.info(`helper.${kind}`, { outcome, reason, ...fields });
    }

    async alert(
        code: AlertCode,
        message: string,
        detail: Record<string, string | number | boolean | null>,
        key?: string,
        how: { notify?: (alert: Alert) => Promise<void>; newEventQuietMs?: number } = {}
    ): Promise<void> {
        const alert: Alert = { code, message, detail, at: this.ports.now(), ...(key === undefined ? {} : { key }) };
        const raised = await raiseAlert(
            this.state,
            alert,
            { notify: how.notify ?? (a => this.ports.notify(a)), productDir: this.ports.productDir, now: () => this.ports.now() },
            this.options.alertRepeatMs ?? repeatMsFor(code),
            how.newEventQuietMs ?? 0
        );
        this.alerts.push(raised);
        this.decide("alert", code, raised.reason, { notified: raised.notified });
    }

    /**
     * Discord is running without the Subline on disk from now (field test
     * F2). A new event moves `since` to now: a load before it predates the
     * change. "repair-waiting" seen again keeps its first `since`.
     */
    markRestartPending(install: DiscordInstall, why: RestartPendingWhy): void {
        const current = this.state.restartPending;
        if (current !== null && current.why === why && current.stableId === install.stableId && why === "repair-waiting") return;
        this.state.restartPending = { since: this.ports.now(), why, stableId: install.stableId };
    }

    clear(code: AlertCode): void {
        const cleared = resolveAlert(this.state, code, {
            notify: a => this.ports.notify(a),
            productDir: this.ports.productDir,
            now: () => this.ports.now()
        });
        if (cleared) this.decide("alert", `${code}:resolved`, "the condition no longer holds");
    }

    /**
     * False once the helper's registration is gone (Windows uninstall during
     * this run). Every write checks this first; the answer is remembered.
     */
    async stillRegistered(before: string): Promise<boolean> {
        if (this.uninstalled) return false;
        if (this.ports.stillRegistered === undefined) return true;
        let registered = true;
        try {
            registered = await this.ports.stillRegistered();
        } catch {
            // Cannot tell: carry on as before rather than stop repairing.
            registered = true;
        }
        if (!registered) {
            this.uninstalled = true;
            this.decide("scan", "uninstalled", "the helper's registration (scheduled task or LaunchAgent) is gone, so Subline was removed while this run was going; nothing more is written", { before });
        }
        return registered;
    }
}

/**
 * The app writes `released` and `installs` in helper-state.json too (a new
 * install lifts a release and seeds its memory, an uninstall releases). A run
 * read the file at its start; written back whole, it put an old `released`
 * back and Uninstall's release outranked the user's new install. So just
 * before the write: `released` is taken from disk (minus what this run
 * lifted), and every install memory this run did not change is taken from
 * disk. A file with nothing in it (missing, unreadable) changes nothing.
 */
function mergeOutsideChanges(run: Run, disk: HelperState, startInstalls: ReadonlyMap<string, string>): void {
    const empty = disk.lastRunAt === null && Object.keys(disk.installs).length === 0 && disk.released.length === 0;
    if (empty) return;
    run.state.released = disk.released.filter(id => !run.unreleased.includes(id));
    const touched = new Set<string>();
    for (const [id, memory] of Object.entries(run.state.installs)) {
        if (startInstalls.get(id) !== JSON.stringify(memory)) touched.add(id);
    }
    for (const id of startInstalls.keys()) if (run.state.installs[id] === undefined) touched.add(id);
    const merged: HelperState["installs"] = {};
    for (const [id, memory] of Object.entries(disk.installs)) if (!touched.has(id)) merged[id] = memory;
    for (const id of touched) {
        const memory = run.state.installs[id];
        if (memory !== undefined) merged[id] = memory;
    }
    run.state.installs = merged;
}

/**
 * Do one pass. Called at login and on every interval, and never concurrently
 * with itself (launchd will not start a second copy of a running agent).
 */
export async function runHelperOnce(ports: HelperPorts, options: HelperRunOptions = {}): Promise<HelperRunReport> {
    const run = new Run(ports, options);
    const at = ports.now();
    run.state = ports.readState();
    const startInstalls = new Map(Object.entries(run.state.installs).map(([id, memory]) => [id, JSON.stringify(memory)] as const));
    // A memory that exists and cannot be read is not "Subline was never here".
    const unreadable = ports.stateUnreadable?.() ?? null;
    if (unreadable !== null) {
        run.decide("scan", "state-unreadable", "the helper's memory file exists but could not be read, so this run starts without it", {
            bytes: unreadable
        });
    }

    // THE TRASH IS AN UNINSTALL (macOS). A guard copy whose user removed
    // Subline.app does nothing at all: no repair, no adoption, no update.
    run.dormant = guardAppGone(run);

    let bundle = run.dormant ? null : readInstalledBundle(run);
    run.bundle = bundle;
    const managed = run.dormant ? [] : collectManaged(run);
    // Before any repair: the repairs and the update check then work with the
    // bundle this app carries (field bug 2026-12-11, syncShippedBundle).
    if (!run.dormant && !run.uninstalled) {
        bundle = await syncShippedBundle(run, managed, bundle);
        run.bundle = bundle;
    }
    const appBefore = { swappedTo: run.state.appUpdate.swappedTo, handedOffTo: run.state.appUpdate.handedOffTo };

    if (managed.length > 0 && bundle !== null) {
        for (const entry of managed) {
            if (run.uninstalled) break;
            await reconcile(run, entry, bundle, "scheduled check");
        }
        if (!run.uninstalled) await patchWaitingCopies(run, managed, bundle);
    }

    if (!run.uninstalled && !run.dormant) await maybeUpdate(run, managed, bundle);
    if (!run.uninstalled && !run.dormant && run.bundle === null) await handleMissingBundle(run, managed);
    if (!run.uninstalled && !run.dormant) await checkHealth(run, managed);
    // LAST of the work, after every patch is written: never mid-patch.
    if (!run.uninstalled && !run.dormant) await maybeUpdateApp(run);
    // The guard's verdict, its report to the relay and the user notice: after
    // the work, before the save, so the memory of what was sent is kept.
    if (!run.uninstalled) await guardAfterRun(run, managed, appBefore);

    const deferralKey = run.deferralKeys.length === 0 ? null : [...run.deferralKeys].sort().join(";");
    const repeatDeferral = deferralKey !== null && deferralKey === run.state.lastDeferralKey;
    run.state.lastDeferralKey = deferralKey;
    const unmanagedKey = run.unmanagedKeys.length === 0 ? null : [...run.unmanagedKeys].sort().join(";");
    const repeatUnmanaged = unmanagedKey === null ? undefined : unmanagedKey === run.state.lastUnmanagedKey;
    run.state.lastUnmanagedKey = unmanagedKey;

    // An uninstalled helper writes NOTHING: helper-state.json would recreate
    // Subline's folder and remember the install as ours, which is what let a
    // removed Subline come back.
    const save = async (): Promise<void> => {
        if (!await run.stillRegistered("state")) return;
        run.state.lastRunAt = at;
        mergeOutsideChanges(run, ports.readState(), startInstalls);
        const written = ports.writeState(run.state);
        if (!written.ok) {
            // Not fatal, but it makes the NEXT run amnesiac — and an amnesiac run
            // cannot escalate a sustained health problem, so it is worth a line.
            run.decide("scan", "state-not-saved", written.error.message, { code: written.error.code });
        }
    };
    await save();
    // Last, after the save: the window may stay open for minutes. Saved again
    // only when the click changed something (Discord restarted).
    if (!run.uninstalled && await showRestartPrompt(run, at)) await save();

    return {
        at,
        found: run.found,
        managed: managed.length,
        repatched: run.repatched,
        deferred: run.deferred,
        failed: run.failed,
        updateChecked: run.updateChecked,
        updateInstalled: run.updateInstalled,
        health: run.health,
        alerts: run.alerts,
        decisions: run.decisions,
        summary: summarize(run, managed.length),
        repeatDeferral,
        ...(repeatUnmanaged === undefined ? {} : { repeatUnmanaged }),
        uninstalled: run.uninstalled
    };
}

/* ------------------------------------------------------------------------ *
 * Scanning
 * ------------------------------------------------------------------------ */

interface ManagedInstall {
    install: DiscordInstall;
    state: InstallState;
    marker: PatchMarker | null;
    /** Discord's version right now, when readable. */
    version: string | null;
    /** The version we last patched against, from our own memory or the marker. */
    knownVersion: string | null;
}

function readInstalledBundle(run: Run): ModBundle | null {
    const dir = run.ports.modBundleDir;
    if (dir === null) {
        run.decide("scan", "no-bundle-location", "this platform has no known location for the mod bundle");
        return null;
    }
    // An interrupted swap can leave the live bundle aside. Put it back first:
    // Discord's stub requires it, and this helper runs at login.
    const recovered = run.ports.recoverBundle?.(dir);
    if (recovered !== undefined) {
        if (!recovered.ok) {
            run.decide("scan", "bundle-recover-failed", recovered.error.message, { code: recovered.error.code, cause: recovered.error.cause ?? null, path: dir });
        } else if (recovered.value) {
            run.decide("scan", "bundle-recovered", "an interrupted update had left the mod bundle aside; it is back in place", { path: dir });
        }
    }
    const inspected = run.ports.inspectBundle(dir);
    if (!inspected.ok) {
        // Not an early return for the whole run: a broken bundle is precisely
        // what trigger B can replace, so the update check still happens.
        run.decide("scan", "bundle-unusable", inspected.error.message, { code: inspected.error.code, path: dir });
        return null;
    }
    run.clear("bundle-missing");
    run.decide("scan", "bundle-ok", "the installed mod bundle is usable", {
        buildId: inspected.value.buildId,
        pluginVersion: inspected.value.pluginVersion,
        vencord: inspected.value.vencordVersion
    });
    return inspected.value;
}

/**
 * THE MOD INSIDE THIS APP REPLACES THE INSTALLED ONE WHEN ITS BYTES DIFFER
 * (field bug 2026-12-11, owner's Mac). A new Subline.app shipped a new
 * patcher.js under the same build id; this helper logged "bundle-ok" for the
 * installed bundle and kept the OLD patcher.js, which Discord's desktop_core
 * loader then ran: it looked for _app.asar, threw, failed open, and Discord
 * started without Subline in its window. Nothing compared the app's own mod
 * with the installed one, and nothing that compared anything looked past the
 * build id.
 *
 * Every run, before any repair: the app's bundle (shippedBundleDir) is
 * inspected; when it is usable and its file digests differ from the
 * installed bundle's (bundle/spec.ts sameBundleContent), it is installed
 * with the same staged swap as a feed update (installModBundle), and the
 * repairs below use it. Never a downgrade: a shipped bundle of a LOWER
 * plugin version than the installed one (the feed already moved this
 * machine forward) is left alone. The same version with other bytes is
 * replaced: the app is what the user installed, and the feed never installs
 * a same-version build over it (isNewerBuild).
 *
 * No installed bundle and no Discord of ours: nothing to sync for (Subline
 * was never set up, or was removed). A Discord running the replaced bytes is
 * told to restart only when the version moved forward ("updated"); the same
 * version swaps silently and loads at Discord's next start.
 */
async function syncShippedBundle(run: Run, managed: ManagedInstall[], installed: ModBundle | null): Promise<ModBundle | null> {
    const dir = run.ports.shippedBundleDir ?? null;
    if (dir === null || run.ports.modBundleDir === null) return installed;
    if (installed === null && managed.length === 0) return installed;
    let shipped: Result<ModBundle>;
    try {
        shipped = run.ports.inspectBundle(dir);
    } catch (cause) {
        run.decide("scan", "shipped-unreadable", "the mod inside this app could not be read", { path: dir, cause: String(cause) });
        return installed;
    }
    if (!shipped.ok) {
        run.decide("scan", "shipped-unusable", shipped.error.message, { code: shipped.error.code, path: dir });
        return installed;
    }
    if (installed !== null && sameBundleBytes(installed, shipped.value)) return installed;
    const from = installed === null ? null : bundleContentIdOf(installed);
    const to = bundleContentIdOf(shipped.value);
    if (installed !== null && compareVersions(shipped.value.pluginVersion, installed.pluginVersion) < 0) {
        run.decide("scan", "shipped-older", "the mod inside this app is older than the installed one, so the installed one stays", {
            installed: installed.pluginVersion,
            shipped: shipped.value.pluginVersion,
            from,
            to
        });
        return installed;
    }
    if (!await run.stillRegistered("shipped-bundle")) return installed;
    const copied = run.ports.installBundle(dir);
    if (!copied.ok) {
        run.decide("scan", "shipped-install-failed", copied.error.message, {
            code: copied.error.code,
            cause: copied.error.cause ?? null,
            from,
            to
        });
        return installed;
    }
    const newer = installed !== null && compareVersions(shipped.value.pluginVersion, installed.pluginVersion) > 0;
    run.decide("scan", "shipped-installed", installed === null
        ? "the installed mod was unusable or missing; the mod inside this app replaced it"
        : "the mod inside this app differs from the installed one; it replaced it", {
        from,
        to,
        installedVersion: installed?.pluginVersion ?? null,
        shippedVersion: shipped.value.pluginVersion,
        replaced: copied.value.replaced
    });
    run.clear("bundle-missing");
    if (installed === null) {
        await announceRestored(run, managed, copied.value);
    } else if (newer) {
        for (const entry of managed) {
            const now = run.ports.inspect(entry.install);
            if (!now.ok || now.value.kind !== "patched-by-us") continue;
            if (!await run.ports.discordRunning(entry.install)) continue;
            await raiseRestartNotice(run, entry.install, "updated", { from, to, path: entry.install.rootPath }, `shipped|${to}`);
        }
    }
    return copied.value;
}

/**
 * Which Discords this helper may touch.
 *
 * An install counts as ours when it currently carries our patch, OR when our own
 * memory says we patched it. THE SECOND HALF IS THE WHOLE POINT: after Discord
 * updates and wipes the injection, the install carries no marker and no stub, so
 * a check based on the install alone would conclude Subline was never there and
 * do nothing. That is exactly the failure this helper exists to repair.
 *
 * An install that has become another mod's is deliberately NOT ours any more.
 */
function collectManaged(run: Run): ManagedInstall[] {
    const located = run.ports.locate();
    noteLostInstalls(run, located.ok ? located.value : []);
    if (!located.ok) {
        run.found = 0;
        run.decide("scan", "no-discord", located.error.message, { code: located.error.code });
        // No Discord at all is a first look too: a Discord installed later is new.
        if (run.ports.guard !== undefined) run.state.guard.seeded = true;
        return [];
    }
    run.found = located.value.length;

    const managed: ManagedInstall[] = [];
    let recorded: ReadonlySet<string> | null = null;
    const installerRecord = (): ReadonlySet<string> => {
        if (recorded === null) {
            try {
                recorded = run.ports.rememberedStableIds?.() ?? new Set();
            } catch {
                recorded = new Set();
            }
        }
        return recorded;
    };
    for (const install of located.value) {
        const inspected = run.ports.inspect(install);
        if (!inspected.ok) {
            run.decide("scan", "unreadable-install", inspected.error.message, {
                code: inspected.error.code,
                path: install.rootPath
            });
            continue;
        }
        const state = inspected.value;
        // Keyed by stableId, not rootPath: after a Windows update rootPath is a
        // brand-new versioned folder, and only stableId still matches the memory
        // written when we patched the previous version. (This IS the self-heal.)
        const remembered = run.state.installs[install.stableId];
        const oursNow = state.kind === "patched-by-us";
        // WHO SAYS IT IS OURS (audit #34, #49). The helper's memory first;
        // then the installer's own record, and on Windows a sibling app folder
        // still carrying our stub or marker. Without them a lost memory, or a
        // Discord update before the helper's first run, was "never patched"
        // and the install was abandoned. Uninstall's release outranks them:
        // a Discord the user removed Subline from is never put back.
        const released = run.state.released.includes(install.stableId);
        let witness: "memory" | "installer-record" | "residue" | null = remembered !== undefined ? "memory" : null;
        if (witness === null && !released && !oursNow) {
            if (installerRecord().has(install.stableId)) witness = "installer-record";
            else if (run.ports.siblingCarriesOurMark?.(install) === true) witness = "residue";
        }
        const oursOnce = witness !== null;
        const evidence = evidenceOf(state, oursOnce);
        const skip = (outcome: string, reason: string): void => {
            run.unmanagedKeys.push(`${install.stableId}|${outcome}|${state.kind}|${state.loaderPath ?? ""}`);
            run.decide("scan", outcome, reason, { path: install.rootPath, ...evidence });
        };

        if (!oursNow && released) {
            skip("released", "Subline was removed from this Discord by Uninstall, so it is not put back");
            continue;
        }

        let adoptedNow = false;
        if (!oursNow && !oursOnce) {
            // THE GUARD: a Discord installed AFTER Subline (PTB or Canary
            // later, a reinstall under a new path) is adopted; one that was
            // here at the first look was the user's choice (guard.ts).
            const guard = run.ports.guard;
            const verdict = guard === undefined ? null : adoptionVerdict({
                stableId: install.stableId,
                kind: state.kind,
                released,
                seenBefore: run.state.guard.seen.includes(install.stableId),
                seeded: run.state.guard.seeded,
                sublineInUse: sublineInUse(run, installerRecord()),
                dormant: run.dormant
            });
            if (verdict === null || !verdict.adopt) {
                skip("not-ours", verdict === null || verdict.reason === "not-plain"
                    ? "Subline has never patched this install"
                    : `Subline has never patched this install, and it is not a new Discord to adopt (${verdict.reason})`);
                continue;
            }
            adoptedNow = true;
            run.adopted.add(install.stableId);
            // Remembered NOW, so a repair that fails this run is retried as
            // Subline's next run (the install is "seen" from here on).
            run.state.installs[install.stableId] = {
                discordVersion: null, buildId: null, patchedAt: null, failures: 0, blockedByRunningSince: null
            };
            run.decide("scan", "adopted-new-discord", "a Discord installed after Subline was found; the guard gives it Subline", {
                path: install.rootPath,
                branch: install.branch
            });
        }

        const loader = state.marker?.loaderPath ?? state.loaderPath;
        if (state.kind !== "patched-by-other" && loader !== null && loader !== undefined && run.ports.isOtherAccountLoader?.(loader) === true) {
            // Another account on this computer set this Discord up. Its loader
            // is in that account's home; patching it to ours breaks Discord for
            // them, and their helper patches it back. Never touched, never alerted.
            skip("other-account", "another account on this computer set up Subline for this Discord, so this account leaves it alone");
            continue;
        }

        if (oursNow && released) {
            // Uninstall put this Discord back to normal, and only the installer
            // writes Subline's stub and marker into it. Patched by us again
            // means the user installed again: the release is over. Lifted here
            // too, so a failed or overwritten seed (seedHelperMemory) never
            // leaves it released, and the next Discord update is put back.
            run.state.released = run.state.released.filter(id => id !== install.stableId);
            run.unreleased.push(install.stableId);
            run.decide("scan", "unreleased", "Subline is in this Discord again after an uninstall, so the helper looks after it again", {
                path: install.rootPath
            });
        }

        if (state.kind === "patched-by-other") {
            // Someone installed another client mod over us. A background process
            // cannot ask, and spec §3 step 4 forbids deciding for them. The loader
            // and marker go in the log, so a misjudged one can be told apart.
            skip("foreign-mod", "another client mod now owns this install, so Subline will not touch it");
            continue;
        }

        if (witness === "installer-record" || witness === "residue") {
            run.decide("scan", "adopted-from-memory", "the helper had no memory of this Discord, but Subline's own records show it patched it", {
                path: install.rootPath,
                source: witness === "installer-record" ? "patched-installs" : "residue",
                kind: state.kind
            });
        }

        if (state.warnings.includes("marker-missing") || state.warnings.includes("marker-mismatch")) {
            // Our stub without our marker: on Windows, Vencord's host-update
            // repatch copied the stub into a new app folder and left the marker
            // behind. Never abandoned: it is ours, and the marker is rewritten.
            run.decide("scan", "re-adopt", "the stub loads Subline's loader but its marker is missing or wrong, so Subline takes it back", {
                ...evidence,
                path: install.rootPath,
                marker: markerWord(state) === "present" ? "mismatch" : markerWord(state)
            });
        }

        const marker = run.ports.readMarker(install.resourcesPath);
        const version = run.ports.readDiscordVersion(install);
        managed.push({
            install,
            state,
            marker: marker.ok ? marker.value : null,
            version: version.ok ? version.value.version : null,
            knownVersion: adoptedNow ? null : remembered?.discordVersion ?? (marker.ok ? (marker.value?.discordVersion ?? null) : null)
        });
    }
    if (run.ports.guard !== undefined) {
        // Every Discord seen is remembered; the first look marks the start.
        rememberSeen(run.state.guard, located.value.map(install => install.stableId));
        run.state.guard.seeded = true;
    }
    return managed;
}

/** Subline is in use on this account: a Discord it looks after (memory or the installer's record) that Uninstall did not release. */
function sublineInUse(run: Run, recorded: ReadonlySet<string>): boolean {
    const released = run.state.released;
    return Object.keys(run.state.installs).some(id => !released.includes(id)) || [...recorded].some(id => !released.includes(id));
}

/** True when the guard copy's user removed Subline.app (guard.ts dormancy). Never throws. */
function guardAppGone(run: Run): boolean {
    const guard = run.ports.guard;
    if (guard === undefined) return false;
    let present: boolean | null = null;
    try {
        present = guard.appPresent();
    } catch {
        present = null;
    }
    if (present !== false) return false;
    run.decide("scan", "dormant", "Subline.app was removed (moved to the Trash), which is how a Mac user uninstalls; the guard changes nothing", {});
    return true;
}

/**
 * A Discord the helper patched before and cannot find now (2026-11-26: Discord's
 * macOS launcher moved the real app to Application Support, and every run said
 * only "Subline is not installed in any Discord that could be found" while
 * health kept the old "restart-pending" for hours). Said out loud every run,
 * with the remembered id and Discord version, so the next layout change is
 * named by the first log line rather than found by hand. The health memory is
 * no longer about a Discord we can see, so it is reset to "unknown".
 */
function noteLostInstalls(run: Run, located: readonly DiscordInstall[]): void {
    const lost = Object.entries(run.state.installs)
        .filter(([id]) => !run.state.released.includes(id) && !located.some(install => install.stableId === id));
    if (lost.length === 0) return;
    for (const [id, memory] of lost) {
        run.decide("scan", "patched-discord-lost", "a Discord Subline patched before is not where it was, so it cannot be repaired this run", {
            path: id,
            discord: memory.discordVersion ?? null,
            buildId: memory.buildId ?? null,
            found: located.length
        });
    }
    if (located.length === 0 && run.state.health.lastStatus !== "unknown") {
        run.state.health = { ...run.state.health, lastStatus: "unknown", lastObservedAt: run.ports.now(), suspectSince: null, observations: 0 };
    }
}

/** "present", "missing", or "unreadable" (a subline-patch.json that is not a marker of ours). */
function markerWord(state: InstallState): "present" | "missing" | "unreadable" {
    if (state.marker !== null) return "present";
    return state.warnings.includes("marker-unreadable") ? "unreadable" : "missing";
}

/**
 * What decided "ours or not", for the log (audit #43): the next marker loss
 * must be diagnosable from the log alone, not from reading Vencord's source.
 */
function evidenceOf(state: InstallState, remembered: boolean): Record<string, string | number | boolean | null> {
    return {
        kind: state.kind,
        mod: state.mod,
        loader: state.loaderPath,
        marker: markerWord(state),
        markerPresent: state.marker !== null,
        // Why a subline-patch.json there was set aside as not ours (empty,
        // truncated, another product's, unreadable): the cause, never a guess.
        markerProblem: state.markerProblem ?? null,
        markerLoader: state.marker?.loaderPath ?? null,
        backup: state.hasBackup,
        stub: state.asarIsStub,
        warnings: state.warnings.join(","),
        remembered
    };
}

/* ------------------------------------------------------------------------ *
 * Trigger A — re-patch
 * ------------------------------------------------------------------------ */

type RepatchReason =
    | "none"
    | "marker-missing"
    /** Only the marker is out of date: another folder's, or another build of the same loader. */
    | "marker-stale"
    /** Verified, but an older stub form: rewritten when Discord is closed, never nagged about. */
    | "stub-outdated"
    /** Our stub, with another mod's resources/app in front of it. */
    | "shadowed"
    | "injection-wiped"
    | "build-changed"
    | "patch-damaged"
    | "broken-install";

function decideRepatch(run: Run, entry: ManagedInstall, bundle: ModBundle): { reason: RepatchReason; detail: string } {
    switch (entry.state.kind) {
        case "unpatched":
            return {
                reason: "injection-wiped",
                detail: "Discord no longer carries Subline's loader: an update replaced app.asar"
            };
        case "broken":
            return {
                reason: "broken-install",
                detail: `the install is in a half-patched state (${entry.state.reason ?? "unknown"})`
            };
        case "patched-by-other":
            return { reason: "none", detail: "another mod owns this install" };
        case "patched-by-us": {
            if (entry.state.warnings.includes("shadowed-by-unpacked-app")) {
                return {
                    reason: "shadowed",
                    detail: `${entry.state.shadowedBy ?? "another"} mod's resources/app folder loads in front of Subline's stub`
                };
            }
            if (entry.state.warnings.includes("marker-missing") || entry.state.warnings.includes("marker-mismatch")) {
                return {
                    reason: "marker-missing",
                    detail: "the stub loads Subline's loader but its marker is missing or wrong"
                };
            }
            if (entry.state.warnings.includes("marker-stale")) {
                return { reason: "marker-stale", detail: "the marker describes another folder or Discord version" };
            }
            const verified = run.ports.verifyPatch(entry.install, {
                loaderPath: bundle.loaderPath,
                buildId: bundle.buildId
            });
            if (verified.ok) {
                return entry.state.stubForm === undefined || entry.state.stubForm === null || entry.state.stubForm === "current"
                    ? { reason: "none", detail: "the patch is present and matches the installed bundle" }
                    : { reason: "stub-outdated", detail: `the stub is the ${entry.state.stubForm} form, rewritten once Discord is closed` };
            }
            if (entry.marker?.pluginBuildId !== bundle.buildId) {
                // A Subline update behind the same loader (audit #31): when
                // everything but the marker's build id is right, only the
                // marker changes, and Discord does not have to be quit for it.
                const rest = run.ports.verifyPatch(entry.install, {
                    loaderPath: bundle.loaderPath,
                    buildId: entry.marker?.pluginBuildId ?? ""
                });
                if (rest.ok && entry.state.loaderPath !== null && sameLoaderPath(entry.state.loaderPath, bundle.loaderPath)) {
                    return {
                        reason: "marker-stale",
                        detail: `only the marker's build id is out of date (${entry.marker?.pluginBuildId ?? "none"}, the bundle is ${bundle.buildId})`
                    };
                }
                return {
                    reason: "build-changed",
                    detail: `the install records build ${entry.marker?.pluginBuildId ?? "none"} and the bundle is ${bundle.buildId}`
                };
            }
            return { reason: "patch-damaged", detail: verified.error.message };
        }
    }
}

async function reconcile(run: Run, entry: ManagedInstall, bundle: ModBundle, trigger: string): Promise<void> {
    const { install } = entry;
    const versionChanged =
        entry.version !== null && entry.knownVersion !== null && entry.version !== entry.knownVersion;

    if (versionChanged) {
        run.decide("scan", "discord-version-changed", "Discord has updated since we last patched it", {
            path: install.rootPath,
            from: entry.knownVersion,
            to: entry.version
        });
    }

    let { reason, detail } = decideRepatch(run, entry, bundle);

    // RE-ADOPT first: the marker alone, never app.asar, so a running Discord
    // does not block it. Only when the stub already loads this very bundle;
    // anything else (or a failed adoption) takes the full repair path below.
    if ((reason === "marker-missing" || reason === "marker-stale") && run.ports.adopt !== undefined) {
        const previousBuild = entry.marker?.pluginBuildId ?? null;
        const adopted = run.ports.adopt(install, { modBundleDir: bundle.dir });
        if (adopted.ok) {
            // A write, so the run is reported and logged as one.
            run.repatched.push(install.rootPath);
            run.decide("repatch", "re-adopted", "Subline's own stub was taken back: its marker was rewritten", {
                path: install.rootPath,
                trigger,
                was: adopted.value.warning,
                discord: adopted.value.discordVersion,
                buildId: adopted.value.pluginBuildId
            });
            const after = run.ports.inspect(install);
            const marker = run.ports.readMarker(install.resourcesPath);
            if (after.ok) entry = { ...entry, state: after.value, marker: marker.ok ? marker.value : entry.marker };
            ({ reason, detail } = decideRepatch(run, entry, bundle));
            // A new Subline build reached a running Discord only as a marker
            // write: the running Discord keeps the old build until it is
            // reopened. Said once per build (same key as a full repatch).
            if (previousBuild !== null && previousBuild !== adopted.value.pluginBuildId && await run.ports.discordRunning(install)) {
                const discordVersion = adopted.value.discordVersion ?? entry.version ?? null;
                // Files put back after they went missing: that Discord runs
                // no Subline at all, so "updated" would be the wrong news.
                await raiseRestartNotice(
                    run,
                    install,
                    run.restoringFiles ? "files-restored" : "updated",
                    { discord: discordVersion, buildId: adopted.value.pluginBuildId },
                    run.restoringFiles
                        ? `restored|${adopted.value.pluginBuildId}`
                        : `${discordVersion ?? "unknown"}|${adopted.value.pluginBuildId}`
                );
            }
        } else {
            run.decide("repatch", "adopt-refused", adopted.error.message, {
                path: install.rootPath,
                code: adopted.error.code
            });
        }
    }

    if (reason === "shadowed") {
        // Never "not needed" (Discord ignores Subline) and never "foreign"
        // (the stub is ours and uninstall still restores it). Nothing to write:
        // a patch under that folder would verify and do nothing.
        rememberInstall(run, entry, bundle.buildId, false);
        run.decide("repatch", "shadowed", detail, { path: install.rootPath, mod: entry.state.shadowedBy ?? "unknown" });
        const mod = entry.state.shadowedBy === "betterdiscord" ? "BetterDiscord" : "Another client mod";
        await run.alert(
            "shadowed",
            `${mod} was installed over Subline, so Discord now ignores Subline. Remove ${mod === "BetterDiscord" ? "BetterDiscord" : "that mod"}, or uninstall Subline.`,
            { path: install.rootPath, mod: entry.state.shadowedBy ?? "unknown" }
        );
        return;
    }

    if (reason === "none" || reason === "stub-outdated") {
        // Still record what we saw: next run's "changed?" comparison is only as
        // good as the last observation. A verified patch also ends any
        // failure streak (audit #29).
        rememberInstall(run, entry, bundle.buildId, false, true);
        run.decide("repatch", "not-needed", detail, {
            path: install.rootPath,
            discord: entry.version,
            versionChanged
        });

        // The patch is in place and nothing needs writing, so any outstanding
        // "quit and reopen Discord" is answered the moment the stale process is
        // gone — whatever the user actually did, and without asking them to
        // confirm it. Still running means still stale: leave it standing, and
        // raiseAlert's own throttle keeps it from being repeated at them hourly.
        //
        // Deliberately NOT conditioned on the beacon reporting our build. The
        // beacon only speaks once a channel is open and a message arrives, so a
        // reader who restarts Discord and then reads nothing for an hour would
        // keep being told to restart a Discord they already restarted.
        const running = await run.ports.discordRunning(install);
        if (!running) run.clear("restart-required");
        // Nothing waits on a running Discord any more: the patch is in place.
        run.clear("quit-required");
        // A verified patch is proof these ended, however it got there (the
        // app's own install, a reinstall of Discord). They used to stand in
        // alerts.json forever (audit #29).
        run.clear("repatch-failed");
        run.clear("rollback-failed");
        run.clear("backup-missing");
        run.clear("discord-unstartable");
        run.clear("shadowed");
        if (reason === "stub-outdated") await upgradeStub(run, entry, bundle, trigger, running);
        return;
    }

    // NOTHING IS WRITTEN until the install has stopped moving. Racing Discord's
    // updater is the mistake every prior repatcher made once.
    const settled = await awaitDiscordSettled(install, {
        now: () => run.ports.now(),
        sleep: ms => run.ports.sleep(ms),
        discordRunning: target => holdsInstall(run, target),
        mtimeOf: path => run.ports.mtimeOf(path),
        readDiscordVersion: target => run.ports.readDiscordVersion(target)
    }, {
        // WINDOWS ONLY. It refuses to rename a file a running process holds
        // open, so the patch genuinely cannot be written while Discord is up.
        // macOS allows it, and waiting there meant self-repair never ran at
        // all for anyone who actually uses Discord — see requireDiscordClosed.
        requireDiscordClosed: run.ports.platform === "win32",
        ...quitWatch(run),
        ...(run.options.settle ?? {}),
        ...(run.settleCap ?? {})
    });

    if (!settled.settled) {
        run.deferred.push(install.rootPath);
        run.deferWhy.set(install.rootPath, settled.status);
        run.deferralKeys.push(`${install.stableId}|${settled.status}|${reason}`);
        run.decide("repatch", "deferred", settled.reason, {
            path: install.rootPath,
            trigger,
            need: reason,
            settle: settled.status,
            waitedMs: settled.waitedMs
        });
        await noteBlockedByRunningDiscord(run, entry, settled.status === "discord-running", reason);
        return;
    }
    setBlockedSince(run, entry, null);

    // Uninstall may have removed the helper while this run waited for the
    // install to settle. Patching now would put Subline back into a Discord
    // the user just removed it from.
    if (!await run.stillRegistered("repatch")) return;

    const patched = run.ports.patch(install, { modBundleDir: bundle.dir });
    if (patched.ok) {
        run.repatched.push(install.rootPath);
        rememberInstall(run, { ...entry, version: patched.value.discordVersion ?? settled.version }, bundle.buildId, true);
        run.decide("repatch", patched.value.alreadyPatched ? "already-patched" : "repatched", detail, {
            path: install.rootPath,
            trigger,
            need: reason,
            discord: patched.value.discordVersion,
            buildId: patched.value.pluginBuildId
        });
        run.clear("repatch-failed");
        run.clear("rollback-failed");
        run.clear("backup-missing");
        run.clear("discord-unstartable");
        // The user quit Discord as asked: the repair is in, and it starts with
        // the Discord they open next. No second notice for the same event.
        const quitAnswered = run.state.alerts["quit-required"] !== undefined;
        run.clear("quit-required");

        // A repair a running Discord cannot see is not finished from the
        // reader's side. Only when we actually WROTE something (an
        // already-patched install changed nothing to miss) and only while that
        // stale process is still up: if Discord is closed, its next launch
        // reads the new app.asar on its own and there is nothing to say.
        // Saying it anyway is how an alert channel gets trained into noise.
        //
        // EVERY REAL REPAIR IS NEWS ONCE. The key is what was written (Discord
        // version and mod build): a second Discord update the same day, or a
        // new Subline build, notifies even inside the 24h window, while the
        // same pair written again (a write loop) stays quiet. But not twice
        // for ONE request: a second update before Discord was reopened, inside
        // RESTART_NOTICE_QUIET_MS, is answered by the same restart.
        if (!patched.value.alreadyPatched && !quitAnswered && await run.ports.discordRunning(install)) {
            const discordVersion = patched.value.discordVersion ?? entry.version ?? null;
            const onlySublineChanged = reason === "build-changed" && !versionChanged;
            const writtenBuild = patched.value.pluginBuildId ?? bundle.buildId;
            await raiseRestartNotice(
                run,
                install,
                run.restoringFiles ? "files-restored" : onlySublineChanged ? "updated" : "repaired",
                {
                    discord: discordVersion,
                    buildId: patched.value.pluginBuildId ?? null
                },
                run.restoringFiles ? `restored|${writtenBuild}` : `${discordVersion ?? "unknown"}|${writtenBuild}`
            );
        }
        return;
    }

    await handlePatchFailure(run, entry, patched.error, reason, trigger);
}

/** A waiting copy must have been untouched this long: Discord's updater renames a FINISHED folder into place, so this is margin. */
export const WAITING_COPY_QUIET_MS = 30_000;

/**
 * macOS launcher layout (0.2.15): give a NEWER Discord that is waiting to
 * start Subline BEFORE its first start.
 *
 * Discord's updater installs app-<new> beside the running app-<old> and
 * switches at a quit or at the cold start's relaunch (owner's Mac 2026-12-04:
 * 0.0.425 waited 64 minutes, then started without Subline). The mod inside the
 * running Discord does this at Discord's own "host-updated" and before-quit
 * (vencordRewrites.mjs); this is the second line, for a Discord that was
 * running an older mod without it, or was killed. Proved on a real macOS
 * runner that the launcher starts such a copy with Subline in it
 * (discord-update-first-start.yml); the 2026-11-14 refusal was Squirrel's
 * ShipIt, which the launcher layout no longer has.
 *
 * Only beside a Discord that is Subline's right now (patched by us after this
 * run's reconcile), only into a copy that is whole, plain Discord (never
 * another mod's, never half-written), untouched for WAITING_COPY_QUIET_MS,
 * under the same lock the mod takes (patchLock.ts), with patchInstall: the
 * one way the helper writes to Discord. Discord running does not matter on
 * macOS (the rename is safe; the copy is not running yet). Nothing is
 * remembered: the copy shares the running one's stable id, and after the
 * switch the ordinary reconcile sees it as patched.
 */
async function patchWaitingCopies(run: Run, managed: readonly ManagedInstall[], bundle: ModBundle): Promise<void> {
    if (run.ports.platform !== "darwin" || run.ports.waitingCopies === undefined) return;
    for (const entry of managed) {
        let waiting: DiscordInstall[];
        try {
            waiting = run.ports.waitingCopies(entry.install);
        } catch (cause) {
            run.decide("repatch", "waiting-copy-unreadable", String((cause as Error)?.message ?? cause).slice(0, 200), { path: entry.install.rootPath });
            continue;
        }
        if (waiting.length === 0) continue;
        const running = run.ports.inspect(entry.install);
        if (!running.ok || running.value.kind !== "patched-by-us") {
            run.decide("repatch", "waiting-copy-left", "the Discord running now is not Subline's yet, so the new one waiting beside it is left for after the switch", {
                path: entry.install.rootPath,
                kind: running.ok ? running.value.kind : running.error.code
            });
            continue;
        }
        for (const copy of waiting) {
            const state = run.ports.inspect(copy);
            if (!state.ok) {
                run.decide("repatch", "waiting-copy-unreadable", state.error.message, { path: copy.rootPath, code: state.error.code });
                continue;
            }
            if (state.value.kind === "patched-by-us") continue;
            if (state.value.kind !== "unpatched") {
                run.decide("repatch", "waiting-copy-left", "the new Discord waiting to start is not plain Discord, so Subline leaves it alone", { path: copy.rootPath, kind: state.value.kind });
                continue;
            }
            const newest = Math.max(
                run.ports.mtimeOf(copy.resourcesPath) ?? 0,
                run.ports.mtimeOf(copy.asarPath) ?? 0,
                run.ports.mtimeOf(copy.buildInfoPath) ?? 0
            );
            const quietFor = run.ports.now() - newest;
            if (quietFor < WAITING_COPY_QUIET_MS) {
                run.decide("repatch", "waiting-copy-settling", "Discord's updater wrote the new Discord moments ago; the next run patches it", { path: copy.rootPath, quietForMs: quietFor });
                continue;
            }
            if (!await run.stillRegistered("repatch")) return;
            const patched = withPatchLock(copy.resourcesPath, () => run.ports.patch(copy, { modBundleDir: bundle.dir }));
            if (patched.ok) {
                run.repatched.push(copy.rootPath);
                run.decide("repatch", "waiting-copy-patched", "the new Discord waiting to start has Subline before its first start", {
                    path: copy.rootPath,
                    discord: patched.value.discordVersion,
                    buildId: patched.value.pluginBuildId,
                    alreadyPatched: patched.value.alreadyPatched
                });
            } else {
                run.waitingFail.set(entry.install.stableId, `waiting-copy:${patched.error.code}`);
                run.decide("repatch", "waiting-copy-failed", patched.error.message, {
                    path: copy.rootPath,
                    code: patched.error.code,
                    cause: patched.error.cause ?? null
                });
            }
        }
    }
}

/**
 * "Quit and reopen Discord", said once per request (0.2.9). Discord is
 * running without the Subline just written.
 *
 * A notice the user already answered (Subline loaded after it: they reopened
 * Discord, and no run has seen it yet) is cleared first, so this one is news.
 * One still unanswered holds back a new one for RESTART_NOTICE_QUIET_MS: the
 * same restart answers both. A Discord update ("repaired") is asked in the
 * restart window when the ports have one, shown once the run's work is saved
 * (showRestartPrompt). Every other notice stays a notification.
 */
async function raiseRestartNotice(
    run: Run,
    install: DiscordInstall,
    why: Exclude<RestartPendingWhy, "repair-waiting">,
    detail: Record<string, string | number | boolean | null>,
    key: string
): Promise<void> {
    answerRestartIfReopened(run, install);
    // What the notice still standing asked for. A banner ("Subline updated")
    // does not hold back the window: banners are what got missed.
    const standing = run.state.alerts["restart-required"] === undefined ? null : run.state.restartPending?.why ?? null;
    run.markRestartPending(install, why);
    const message = why === "files-restored" ? restoredCopyFor(run.ports.platform) : restartCopyFor(why, run.ports.platform);
    const inWindow = why === "repaired" && hasRestartWindow(run);
    const upgradeToWindow = inWindow && standing !== null && standing !== "repaired";
    await run.alert("restart-required", message, detail, key, {
        newEventQuietMs: upgradeToWindow ? 0 : RESTART_NOTICE_QUIET_MS,
        ...(inWindow ? { notify: queueRestartPrompt(run, install) } : {})
    });
}

/** Clear the outstanding restart notice for this Discord when Subline has loaded since it. */
function answerRestartIfReopened(run: Run, install: DiscordInstall): void {
    const pending = run.state.restartPending;
    if (run.state.alerts["restart-required"] === undefined) return;
    if (pending === null || pending.stableId !== install.stableId || pending.why === "repair-waiting") return;
    let loadedAt: number | null = null;
    try {
        // Only the launch record is read; no build is being judged here.
        loadedAt = run.ports.verifyBeacon({
            expectedBuildId: "",
            patchedAt: 0,
            launchedAt: 0,
            now: run.ports.now(),
            timeoutMs: 0
        }).beacon?.loadedAt ?? null;
    } catch {
        // Cannot tell: the notice stands, as before.
    }
    if (loadedAt !== null && loadedAt >= pending.since) run.clear("restart-required");
}

/**
 * The restart window, shown once the run's work is saved: a window left open
 * must not hold back the repair, the update check or the state write.
 * Returns true when the state changed and must be saved again.
 *
 * NOTHING RESTARTS DISCORD BUT THE CLICK. "Later", no answer (the window
 * gives up by itself) and a failure all leave Discord as it is. A window that
 * cannot be shown falls back to the notification, so the news still arrives.
 */
async function showRestartPrompt(run: Run, startedAt: number): Promise<boolean> {
    const queued = run.restartPrompt;
    const ask = run.ports.askRestart;
    const restart = run.ports.restartDiscord;
    if (queued === null || ask === undefined || restart === undefined) return false;
    const { install, alert } = queued;

    let running = true;
    try {
        running = await run.ports.discordRunning(install);
    } catch {
        // Cannot tell: ask anyway. The click restarts or opens it either way.
    }
    if (!running) {
        run.decide("restart", "not-needed", "Discord was quit before the window was shown, so its next launch loads Subline", { path: install.rootPath });
        return false;
    }

    // WINDOWS ENDS A RUN AT 10 MINUTES (ExecutionTimeLimit), and a run ended
    // between the quit and the reopen leaves Discord closed. So the window
    // gets only what is left after the reserve the button needs, and none at
    // all when that is too short: the banner says it instead.
    const timeoutMs = run.ports.platform === "win32"
        ? Math.min(RESTART_PROMPT_TIMEOUT_MS, WINDOWS_RUN_LIMIT_MS - (run.ports.now() - startedAt) - RESTART_RESERVE_MS)
        : RESTART_PROMPT_TIMEOUT_MS;
    let choice: RestartChoice;
    if (timeoutMs < RESTART_PROMPT_MIN_MS) {
        choice = "failed";
        run.decide("restart", "no-time", "this run has too little of its time limit left for the window, so a notification says it instead", {
            path: install.rootPath,
            leftMs: timeoutMs
        });
    } else {
        try {
            choice = await withDeadline(ask({ ...RESTART_PROMPT, timeoutMs }), timeoutMs + RESTART_PROMPT_GRACE_MS, "failed");
        } catch {
            choice = "failed";
        }
    }
    if (choice !== "restart") {
        const reasons: Record<Exclude<RestartChoice, "restart">, string> = {
            later: "the user chose Later, so Discord keeps running as it is",
            timeout: "nobody answered before the window closed itself, so Discord keeps running as it is",
            failed: "the window could not be shown, so a notification says it instead"
        };
        run.decide("restart", choice, reasons[choice], { path: install.rootPath });
        // notify never throws: it logs its own failures, and the alert file
        // says the same thing.
        if (choice === "failed") await run.ports.notify(alert).catch(() => undefined);
        return false;
    }

    let report: RestartReport;
    try {
        report = await restart(install, () => repairBeforeReopen(run, install));
    } catch (cause) {
        run.decide("restart", "restart-failed", "the restart could not be carried out", {
            path: install.rootPath,
            cause: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
        });
        return false;
    }
    run.decide("restart", report.outcome, report.summary, {
        path: install.rootPath,
        quit: report.quit ?? null,
        opened: report.opened,
        cause: report.cause ?? null
    });
    if (report.outcome === "still-running") return false;
    // Discord was closed: what is on disk now is what it loads, now or at its
    // next launch. The request is answered.
    run.state.restartPending = null;
    run.clear("restart-required");
    return true;
}

/**
 * Between "Restart Discord" and the reopen, Discord is closed: the one moment
 * a repair can always be written. Needed when Discord updated again while
 * the window was open (two updates 29 s apart, 2026-10-20: the reopen would
 * load the newest Discord without Subline), and on Windows, where a running
 * Discord blocks the repair altogether. Returns the install as found now (a
 * Windows update moves Discord to a new folder), or null for the old one.
 * The settle is capped: Discord waits on it.
 */
async function repairBeforeReopen(run: Run, install: DiscordInstall): Promise<DiscordInstall | null> {
    const bundle = run.bundle;
    if (bundle === null || run.uninstalled) return null;
    const found = run.found;
    const entry = collectManaged(run).find(candidate => candidate.install.stableId === install.stableId);
    run.found = found;
    if (entry === undefined) return null;
    run.settleCap = { maxWaitMs: RESTART_SETTLE_MAX_MS, waitForCloseMs: 0 };
    try {
        await reconcile(run, entry, bundle, "restart click");
    } finally {
        run.settleCap = null;
    }
    return entry.install;
}

/** `promise`, or `fallback` once `ms` have passed without an answer. */
function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
        promise.then(
            value => { clearTimeout(timer); resolve(value); },
            cause => { clearTimeout(timer); reject(cause); }
        );
    });
}

function rememberInstall(run: Run, entry: ManagedInstall, buildId: string, patchedNow: boolean, verified = false): void {
    const previous = run.state.installs[entry.install.stableId];
    run.state.installs[entry.install.stableId] = {
        discordVersion: entry.version ?? previous?.discordVersion ?? null,
        buildId: patchedNow ? buildId : (entry.marker?.pluginBuildId ?? previous?.buildId ?? null),
        patchedAt: patchedNow ? run.ports.now() : (previous?.patchedAt ?? null),
        failures: patchedNow || verified ? 0 : (previous?.failures ?? 0),
        // Patched, or nothing to patch: nothing is waiting on Discord.
        blockedByRunningSince: null,
        ...(!patchedNow && previous?.stubUpgradeFailedAt != null ? { stubUpgradeFailedAt: previous.stubUpgradeFailedAt } : {})
    };
}

/** Record (or clear) since when this install's repair has waited only on a running Discord. */
function setBlockedSince(run: Run, entry: ManagedInstall, since: number | null): void {
    const previous = run.state.installs[entry.install.stableId];
    if (previous === undefined && since === null) return;
    run.state.installs[entry.install.stableId] = {
        discordVersion: previous?.discordVersion ?? entry.knownVersion,
        buildId: previous?.buildId ?? entry.marker?.pluginBuildId ?? null,
        patchedAt: previous?.patchedAt ?? null,
        failures: previous?.failures ?? 0,
        blockedByRunningSince: since,
        ...(previous?.stubUpgradeFailedAt != null ? { stubUpgradeFailedAt: previous.stubUpgradeFailedAt } : {})
    };
}

/**
 * A repair deferred. When the ONLY thing in the way is a running Discord
 * (Windows), and it has been for 30 minutes, tell the user what to do: a
 * Discord closed to the tray is never quit, and the repair would otherwise
 * wait silently until the next reboot, or forever.
 */
async function noteBlockedByRunningDiscord(run: Run, entry: ManagedInstall, blockedByRunning: boolean, need: RepatchReason): Promise<void> {
    if (!blockedByRunning) {
        setBlockedSince(run, entry, null);
        return;
    }
    const now = run.ports.now();
    const since = run.state.installs[entry.install.stableId]?.blockedByRunningSince ?? now;
    setBlockedSince(run, entry, since);
    // The running Discord holds a folder whose app.asar carries no Subline:
    // it is running without it, now, whatever the beacon last said (F2).
    if (need === "injection-wiped") run.markRestartPending(entry.install, "repair-waiting");
    // WINDOWS, A DISCORD UPDATE (0.2.9): the same window as on macOS, at once.
    // Windows cannot write the repair under a running Discord, so "Restart
    // Discord" quits it, repairs it while it is closed (showRestartPrompt's
    // beforeOpen) and opens it. The banner below keeps its 30 minutes: it asks
    // the user to do all that by hand.
    const inWindow = need === "injection-wiped" && hasRestartWindow(run);
    if (!inWindow && now - since < QUIT_REQUIRED_AFTER_MS) return;
    // The sentence names the real cause (audit #31): "Discord updated" only
    // when Discord did. A marker-only change never gets here (it is written
    // while Discord runs).
    await run.alert(
        "quit-required",
        need === "injection-wiped" ? QUIT_COPY.discordUpdated : QUIT_COPY.repairNeeded,
        { blockedForMs: now - since, path: entry.install.rootPath, need },
        undefined,
        inWindow ? { notify: queueRestartPrompt(run, entry.install) } : {}
    );
}

/** Whether the ports can show the restart window and carry out its button. */
function hasRestartWindow(run: Run): boolean {
    return run.ports.askRestart !== undefined && run.ports.restartDiscord !== undefined;
}

/** A notify that queues the run's one restart window instead of a banner. */
function queueRestartPrompt(run: Run, install: DiscordInstall): (alert: Alert) => Promise<void> {
    return async (alert: Alert) => {
        if (run.restartPrompt === null) run.restartPrompt = { install, alert };
    };
}

/** Does a running Discord hold this install's files? (See HelperPorts.discordHoldsInstall.) */
function holdsInstall(run: Run, install: DiscordInstall): Promise<boolean> {
    return run.ports.discordHoldsInstall !== undefined
        ? run.ports.discordHoldsInstall(install)
        : run.ports.discordRunning(install);
}

/**
 * How long a run whose repair waits on a running Discord may wait for it to
 * close (Windows only; only reached when a repair is pending). The longest of:
 * right after the quit notice (4m45s), right after Discord's own quit (30 s),
 * right after logon (2 minutes). Every other run looks once.
 */
function quitWatch(run: Run): { waitForCloseMs?: number; closePollMs?: number } {
    if (run.ports.platform !== "win32") return {};
    const now = run.ports.now();
    const asked = run.state.alerts["quit-required"]?.lastNotifiedAt;
    if (asked !== undefined && now - asked <= QUIT_WATCH_WINDOW_MS) {
        return { waitForCloseMs: QUIT_WATCH_WAIT_MS, closePollMs: QUIT_WATCH_POLL_MS };
    }
    const uptime = run.ports.uptimeMs?.() ?? null;
    if (uptime !== null && uptime >= 0 && uptime <= LOGON_WINDOW_MS) {
        run.decide("repatch", "logon-wait", "the computer started a few minutes ago; Discord may still be starting or updating", { uptimeMs: uptime });
        return { waitForCloseMs: LOGON_WAIT_MS, closePollMs: QUIT_WATCH_POLL_MS };
    }
    const quitAt = run.ports.discordQuitAt?.() ?? null;
    if (quitAt !== null && now - quitAt >= 0 && now - quitAt <= QUIT_HOOK_FRESH_MS) {
        return { waitForCloseMs: QUIT_HOOK_WAIT_MS, closePollMs: QUIT_HOOK_POLL_MS };
    }
    return {};
}

/**
 * Rewrite an older stub form (audit #4). Only while Discord is CLOSED, on
 * both systems, and never a deferral, a nag or a failure count: the install
 * works as it is, and this is housekeeping.
 */
async function upgradeStub(run: Run, entry: ManagedInstall, bundle: ModBundle, trigger: string, running: boolean): Promise<void> {
    const { install } = entry;
    if (running) {
        run.decide("repatch", "stub-outdated-waiting", "the older stub form is rewritten once Discord is closed", { path: install.rootPath });
        return;
    }
    const failedAt = run.state.installs[install.stableId]?.stubUpgradeFailedAt ?? null;
    if (failedAt !== null && run.ports.now() - failedAt < STUB_UPGRADE_RETRY_MS) {
        run.decide("repatch", "stub-outdated-waiting", "rewriting the older stub form failed recently; it is retried weekly", { path: install.rootPath });
        return;
    }
    const settled = await awaitDiscordSettled(install, {
        now: () => run.ports.now(),
        sleep: ms => run.ports.sleep(ms),
        discordRunning: target => holdsInstall(run, target),
        mtimeOf: path => run.ports.mtimeOf(path),
        readDiscordVersion: target => run.ports.readDiscordVersion(target)
    }, { ...(run.options.settle ?? {}), requireDiscordClosed: true });
    if (!settled.settled) {
        run.decide("repatch", "stub-outdated-waiting", settled.reason, { path: install.rootPath, settle: settled.status });
        return;
    }
    if (!await run.stillRegistered("stub-upgrade")) return;
    const patched = run.ports.patch(install, { modBundleDir: bundle.dir });
    if (patched.ok) {
        run.repatched.push(install.rootPath);
        rememberInstall(run, { ...entry, version: patched.value.discordVersion ?? entry.version }, bundle.buildId, true);
        run.decide("repatch", "stub-upgraded", "the older stub form was rewritten while Discord was closed", { path: install.rootPath, trigger });
    } else {
        run.decide("repatch", "stub-upgrade-skipped", patched.error.message, { path: install.rootPath, code: patched.error.code });
        const memory = run.state.installs[install.stableId];
        if (memory !== undefined) memory.stubUpgradeFailedAt = run.ports.now();
    }
}

/**
 * The mod bundle is gone or unusable, and no update replaced it (audit #4).
 * The stub fails open, so Discord starts without Subline: say so at once,
 * naming where the files belong. An OLDER stub form does not fail open (a
 * missing or broken loader stops Discord starting), so while Discord is
 * closed it is restored to Discord's own code. The memory is kept, so the
 * next good bundle patches it again.
 */
async function handleMissingBundle(run: Run, managed: ManagedInstall[]): Promise<void> {
    const ours = managed.filter(entry => entry.state.kind === "patched-by-us" || entry.state.kind === "broken");
    if (ours.length === 0) return;
    const dir = run.ports.modBundleDir ?? "Subline's folder";
    await run.alert(
        "bundle-missing",
        `Subline's files are missing from ${dir}. Open Subline to reinstall them.`,
        { path: dir, installs: ours.length }
    );
    for (const entry of ours) {
        const form = entry.state.stubForm ?? null;
        if (entry.state.kind !== "patched-by-us" || form === null || form === "current") continue;
        const { install } = entry;
        const settled = await awaitDiscordSettled(install, {
            now: () => run.ports.now(),
            sleep: ms => run.ports.sleep(ms),
            discordRunning: target => holdsInstall(run, target),
            mtimeOf: path => run.ports.mtimeOf(path),
            readDiscordVersion: target => run.ports.readDiscordVersion(target)
        }, { ...(run.options.settle ?? {}), requireDiscordClosed: true });
        if (!settled.settled) {
            run.decide("repatch", "unsafe-stub-waiting", settled.reason, { path: install.rootPath, form, settle: settled.status });
            continue;
        }
        if (run.ports.unpatch === undefined || !await run.stillRegistered("unsafe-stub")) continue;
        const restored = run.ports.unpatch(install);
        if (restored.ok) {
            // Remembered, so the next good bundle puts Subline back.
            if (run.state.installs[install.stableId] === undefined) rememberInstall(run, entry, entry.marker?.pluginBuildId ?? "", false);
            run.decide("repatch", "unsafe-stub-restored", "Subline's files are gone and this older stub would stop Discord starting, so Discord's own code was put back", {
                path: install.rootPath,
                form
            });
        } else {
            run.decide("repatch", "unsafe-stub-restore-failed", restored.error.message, { path: install.rootPath, code: restored.error.code });
        }
    }
}

/**
 * A failed re-patch.
 *
 * `patchInstall` rolls back on every failure path, so Discord is as it was — but
 * "as it was" after an update means UNPATCHED, which is a working Discord with no
 * translation. That is the honest state to be in, and the one thing that must be
 * confirmed rather than assumed, so the install is re-inspected and the result
 * logged either way.
 */
async function handlePatchFailure(
    run: Run,
    entry: ManagedInstall,
    error: PatcherError,
    need: RepatchReason,
    trigger: string
): Promise<void> {
    const { install } = entry;
    run.failed.push(install.rootPath);
    const errno = errnoInCause(error.cause);
    run.failCodes.set(install.rootPath, errno === null ? error.code : `${error.code}:${errno}`);

    const previous = run.state.installs[install.stableId];
    const failures = (previous?.failures ?? 0) + 1;
    run.state.installs[install.stableId] = {
        discordVersion: entry.version ?? previous?.discordVersion ?? null,
        buildId: previous?.buildId ?? null,
        patchedAt: previous?.patchedAt ?? null,
        failures,
        blockedByRunningSince: null,
        ...(previous?.stubUpgradeFailedAt != null ? { stubUpgradeFailedAt: previous.stubUpgradeFailedAt } : {})
    };

    // OBSERVED, not assumed. `patchInstall` rolls back on every failure path, but
    // "Discord still starts" is the one claim worth checking rather than trusting,
    // and it is the thing anyone reading this log afterwards most needs to know.
    let after = run.ports.inspect(install);
    // "Discord cannot start" outranks "put the patch back" (audit #44): an
    // interrupted patch the repair could not finish gets Discord's own code
    // back first.
    if (after.ok && after.value.kind === "broken" && after.value.reason === "asar-missing-backup-present" && run.ports.unpatch !== undefined) {
        const restored = run.ports.unpatch(install);
        run.decide("repatch", restored.ok ? "original-restored" : "original-restore-failed",
            restored.ok ? "Discord's own app.asar was put back so it can start" : restored.error.message,
            { path: install.rootPath, ...(restored.ok ? {} : { code: restored.error.code }) });
        after = run.ports.inspect(install);
    }
    const startable = after.ok && after.value.kind !== "broken";
    const brokenReason = after.ok && after.value.kind === "broken" ? (after.value.reason ?? null) : null;
    run.decide("repatch", "failed", error.message, {
        path: install.rootPath,
        trigger,
        need,
        code: error.code,
        failures,
        discordStartable: startable,
        broken: brokenReason
    });

    if (error.code === "ROLLBACK_FAILED") {
        await run.alert(
            "rollback-failed",
            "Subline could not repair Discord after it updated, and could not put Discord's own files back. "
            + "Open Subline to see what to do.",
            { code: error.code, path: install.rootPath }
        );
        return;
    }
    if (brokenReason !== null && BACKUP_GONE_REASONS.includes(brokenReason)) {
        await run.alert(
            "backup-missing",
            "Subline cannot repair Discord because the copy of Discord's original files is gone. "
            + "Open Subline for the fix.",
            { code: error.code, broken: brokenReason, path: install.rootPath }
        );
        return;
    }
    if (!startable) {
        // Never "Discord itself is fine" about a Discord that cannot start.
        await run.alert(
            "discord-unstartable",
            "Discord cannot start until Subline repairs it. Open Subline to repair it.",
            { code: error.code, broken: brokenReason, path: install.rootPath }
        );
        return;
    }
    if (IMMEDIATE_PATCH_ALERTS.includes(error.code) || failures >= REPATCH_FAILURES_BEFORE_ALERT) {
        await run.alert(
            "repatch-failed",
            "Discord updated and Subline could not put its translation back. Discord itself is fine. "
            + "Open Subline to finish.",
            { code: error.code, failures, path: install.rootPath }
        );
    }
}

/* ------------------------------------------------------------------------ *
 * Trigger B — a new mod build
 * ------------------------------------------------------------------------ */

async function maybeUpdate(run: Run, managed: ManagedInstall[], bundle: ModBundle | null): Promise<void> {
    const url = run.ports.releaseManifestUrl;
    if (url === null) {
        run.decide("update", "disabled", "no release feed is configured for this build");
        return;
    }

    const interval = run.options.updateIntervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
    const last = run.state.lastUpdateCheckAt;
    // A health verdict of `broken` overrides the throttle: a new build is the
    // ONLY thing that fixes it, so waiting six hours to look would be waiting six
    // hours on the one problem we cannot otherwise touch.
    const wasBroken = run.state.health.lastStatus === "broken";
    const bundleUnusable = bundle === null;
    const due =
        (run.options.forceUpdateCheck ?? false)
        || last === null
        || run.ports.now() - last >= interval
        || wasBroken
        || bundleUnusable;

    if (!due) {
        run.decide("update", "throttled", `the last check was ${Math.round((run.ports.now() - (last ?? 0)) / 60_000)}m ago`, {
            intervalMs: interval
        });
        return;
    }

    run.updateChecked = true;
    run.state.lastUpdateCheckAt = run.ports.now();

    const manifest = await fetchManifest(run, url);
    if (manifest === null) return;
    run.manifest = manifest;

    run.state.lastReleaseBuildId = manifest.buildId;
    run.state.lastReleasePluginVersion = manifest.pluginVersion;
    const installedBuildId = bundle?.buildId ?? null;
    const installed = bundle === null ? null : { buildId: bundle.buildId, pluginVersion: bundle.pluginVersion };
    if (installed !== null && installed.buildId === manifest.buildId) {
        run.state.updateFailures = 0;
        run.clear("update-failed");
        run.decide("update", "up-to-date", "the published build is the one already installed", {
            buildId: manifest.buildId
        });
        return;
    }
    if (!isNewerBuild(manifest, installed)) {
        // The feed moves installs FORWARD only (see isNewerBuild). A different
        // but older — or same-version — build on the feed is not an update,
        // and installing it downgraded a real machine on 2026-09-20.
        run.state.updateFailures = 0;
        run.clear("update-failed");
        run.decide("update", "not-newer", "the published build is not newer than the installed one, so it is left alone", {
            installed: installed?.pluginVersion ?? null,
            published: manifest.pluginVersion,
            buildId: manifest.buildId
        });
        return;
    }

    run.decide("update", "available", "the release feed offers a newer build than the installed one", {
        from: installedBuildId,
        to: manifest.buildId,
        pluginVersion: manifest.pluginVersion
    });

    const installedNew = await downloadAndInstall(run, manifest);
    if (installedNew === null) return;
    // No usable bundle when this run began: this download PUTS SUBLINE BACK.
    run.restoringFiles = bundle === null;

    run.updateInstalled = installedNew.buildId;
    run.bundle = installedNew;
    run.state.updateFailures = 0;
    run.clear("update-failed");
    // The suspicion was evidence about the OLD build, and it is discarded — but
    // NOT here. `checkHealth` re-reads the marker after this run's re-patch, so
    // the beacon still naming the old build reads as `foreign-beacon`, which is
    // "no usable evidence" and clears the counter on its own. An explicit reset
    // as well survived a mutation, because it could not change any outcome the
    // marker re-read did not already produce — and it would be WRONG in the one
    // case it differed, discarding a fresh observation of the new build.
    run.clear("mod-stale");

    // A new bundle behind an unchanged loader path means every install now
    // records the wrong build id, and `verifyOnce` would read every one of them
    // as foreign. Re-patch is not optional here.
    for (const entry of managed) {
        const refreshed = refresh(run, entry);
        if (refreshed !== null) await reconcile(run, refreshed, installedNew, "new mod build");
    }
    if (run.restoringFiles) await announceRestored(run, managed, installedNew);
    run.restoringFiles = false;
}

/**
 * The app updating itself (appUpdate.ts). Its housekeeping (the Windows
 * installer's report, the Mac swap's confirmation) runs every run; the
 * update itself only on a run that read the feed, so it is throttled exactly
 * like the mod update, and like it skips the throttle while health is broken.
 */
async function maybeUpdateApp(run: Run): Promise<void> {
    const ports = run.ports.appUpdate;
    if (ports === undefined) return;
    if (!await run.stillRegistered("app-update")) return;
    await runAppUpdate({
        ports,
        memory: run.state.appUpdate,
        feedChecked: run.manifest !== null,
        app: run.manifest?.app ?? null,
        appProblem: run.manifest?.appProblem ?? null,
        healthBroken: run.state.health.lastStatus === "broken",
        restartPromptPending: run.restartPrompt !== null,
        now: () => run.ports.now(),
        decide: (outcome, reason, fields = {}) => run.decide("app", outcome, reason, fields),
        alert: (message, detail) => run.alert("app-update-failed", message, detail),
        clearAlert: () => run.clear("app-update-failed")
    });
}

/**
 * Subline's files are back (field test F1). A Discord that is running
 * started without them, and nothing inside it can say so. Tell the user
 * once, through a system notification, to quit and reopen it. Never
 * restarts Discord, and says nothing when Discord is closed: its next
 * launch loads Subline by itself. One notice per run (reconcile may already
 * have raised it, with the same words, for a Discord it wrote to).
 */
async function announceRestored(run: Run, managed: ManagedInstall[], bundle: ModBundle): Promise<void> {
    for (const entry of managed) {
        const now = run.ports.inspect(entry.install);
        // Not carrying Subline's patch now: nothing loads it at the next
        // launch either, and the repair path speaks for that Discord.
        if (!now.ok || now.value.kind !== "patched-by-us") continue;
        if (!await run.ports.discordRunning(entry.install)) {
            run.decide("update", "restored-discord-closed", "Subline's files are back and Discord is closed, so its next launch loads Subline; nothing to say", {
                path: entry.install.rootPath
            });
            continue;
        }
        run.markRestartPending(entry.install, "files-restored");
        if (run.alerts.some(raised => raised.alert.code === "restart-required")) continue;
        await run.alert(
            "restart-required",
            restoredCopyFor(run.ports.platform),
            { buildId: bundle.buildId, path: entry.install.rootPath },
            `restored|${bundle.buildId}`
        );
    }
}

/** Re-read an install after the bundle underneath it changed. */
function refresh(run: Run, entry: ManagedInstall): ManagedInstall | null {
    const inspected = run.ports.inspect(entry.install);
    if (!inspected.ok) return null;
    const marker = run.ports.readMarker(entry.install.resourcesPath);
    return {
        ...entry,
        state: inspected.value,
        marker: marker.ok ? marker.value : null
    };
}

async function fetchManifest(run: Run, url: string): Promise<ReleaseManifest | null> {
    const trusted = assertTrustedUrl(url, "release feed");
    if (!trusted.ok) {
        await failUpdate(run, trusted.error);
        return null;
    }
    const fetched = await run.ports.fetchText(url);
    if (!fetched.ok) {
        await failUpdate(run, fetched.error);
        return null;
    }
    const parsed = parseReleaseManifest(fetched.value, url);
    if (!parsed.ok) {
        await failUpdate(run, parsed.error);
        return null;
    }
    return parsed.value;
}

async function downloadAndInstall(run: Run, manifest: ReleaseManifest): Promise<ModBundle | null> {
    const downloaded = await run.ports.fetchBinary(manifest.artifact.url);
    if (!downloaded.ok) {
        await failUpdate(run, downloaded.error);
        return null;
    }

    const verified = verifyDownload(manifest, downloaded.value, run.options.verifiers ?? DEFAULT_VERIFIERS);
    if (!verified.ok) {
        await failUpdate(run, verified.error);
        return null;
    }
    run.decide("update", "verified", "the download matches the checksum published with it", {
        buildId: manifest.buildId,
        bytes: manifest.artifact.bytes,
        by: verified.value.verifiedBy.join("+")
    });

    const unpacked = await run.ports.unpack(verified.value.bytes, manifest.artifact.name);
    if (!unpacked.ok) {
        await failUpdate(run, unpacked.error);
        return null;
    }

    try {
        // The SECOND, independent check: the archive matched its published
        // digest, and now the bundle inside it must match its own manifest and
        // carry its build id in the renderer that will actually run.
        const inspected = run.ports.inspectBundle(unpacked.value);
        if (!inspected.ok) {
            await failUpdate(run, inspected.error);
            return null;
        }
        if (inspected.value.buildId !== manifest.buildId) {
            await failUpdate(run, {
                code: "RELEASE_UNVERIFIED",
                message: `The release says it ships build ${manifest.buildId} but the bundle inside it is ${inspected.value.buildId}.`
            });
            return null;
        }

        // Uninstall may have removed the helper while this run downloaded.
        if (!await run.stillRegistered("update")) return null;
        const installed = run.ports.installBundle(unpacked.value);
        if (!installed.ok) {
            await failUpdate(run, installed.error);
            return null;
        }
        run.decide("update", "installed", "the new mod build is in place", {
            buildId: installed.value.buildId,
            replaced: installed.value.replaced
        });
        return installed.value;
    } finally {
        run.ports.discardUnpacked(unpacked.value);
    }
}

async function failUpdate(run: Run, error: { code: PatcherErrorCode; message: string }): Promise<void> {
    const failures = run.state.updateFailures + 1;
    run.state.updateFailures = failures;
    run.decide("update", "failed", error.message, { code: error.code, failures });

    // A checksum that does not match is never a flaky network: those bytes are
    // not the published bytes. Everything else gets several attempts, because a
    // laptop that was asleep is not a broken product.
    // A feed in a format this build cannot read never recovers on its own
    // either, and opening this Subline does not help: only a newer one does.
    const tooOld = error.code === "RELEASE_FORMAT_UNSUPPORTED";
    const immediate = error.code === "RELEASE_UNVERIFIED" || tooOld;
    if (immediate || failures >= updateFailuresBeforeAlert(run.options.updateIntervalMs ?? DEFAULT_UPDATE_INTERVAL_MS)) {
        await run.alert(
            "update-failed",
            tooOld
                ? "This Subline can no longer read its update feed. Get the new Subline from subline.page."
                : error.code === "RELEASE_UNVERIFIED"
                ? "Subline downloaded an update that did not match its published checksum, so it was not installed."
                : "Subline has not been able to check for updates. If translation stops working after a Discord "
                  + "update, open Subline.",
            { code: error.code, failures }
        );
    }
}

/* ------------------------------------------------------------------------ *
 * Health
 * ------------------------------------------------------------------------ */

async function checkHealth(run: Run, managed: ManagedInstall[]): Promise<void> {
    // The markers are RE-READ rather than reused from the scan. A re-patch or a
    // new bundle earlier in this same run changes the recorded build id, and
    // judging the beacon against the id we saw BEFORE that would read a healthy
    // install as somebody else's — the exact confusion `subline-patch.json`
    // exists to prevent.
    const current = managed
        .map(entry => {
            const marker = run.ports.readMarker(entry.install.resourcesPath);
            return { ...entry, marker: marker.ok ? marker.value : null };
        })
        .filter(entry => entry.marker?.pluginBuildId != null);

    // The beacon is per-USER, not per-install, so it is judged once against the
    // install we patched most recently — the one whose plugin is running.
    const newest = current.sort((a, b) => patchedAtOf(b) - patchedAtOf(a))[0];

    const expectedBuildId = newest?.marker?.pluginBuildId ?? "";
    const patchedAt = newest === undefined ? 0 : patchedAtOf(newest);
    // Read at most once, and only when something needs it.
    let verification: VerificationReport | null = null;
    const verify = (): VerificationReport => verification ??= run.ports.verifyBeacon({
        expectedBuildId,
        patchedAt,
        launchedAt: patchedAt,
        now: run.ports.now(),
        // Zero: this is not a post-install wait, it is a periodic judgement.
        // Nothing here is "still pending" — either the evidence is there or it
        // is not, and pretending to wait would make every run inconclusive.
        timeoutMs: 0
    });

    const restartPending = await restartPendingReason(run, managed, () => verify().beacon);

    if (newest === undefined && restartPending === null) {
        run.decide("health", "no-evidence", "no install carries a build id to compare a status file against");
        return;
    }

    const report = verify();
    noteUnloadedLaunch(run, report.beacon);
    const observation = observeHealth({
        verification: report,
        previous: run.state.health,
        now: run.ports.now(),
        restartPending,
        ...(run.options.healthMinObservations === undefined ? {} : { minObservations: run.options.healthMinObservations }),
        ...(run.options.healthMinWindowMs === undefined ? {} : { minWindowMs: run.options.healthMinWindowMs })
    });
    run.state.health = observation.memory;
    run.health = observation;

    run.decide("health", observation.status, observation.reason, {
        from: observation.from,
        observations: observation.observations,
        sustainedMs: observation.sustainedMs,
        buildId: expectedBuildId,
        ...launchFields(report.beacon)
    });

    if (newest === undefined) return;

    if (observation.status === "healthy") run.clear("mod-stale");

    if (!observation.escalated) return;

    // Escalated. Whether this is worth telling the user depends entirely on
    // whether a fix exists: if the feed has a newer build we could not install,
    // `update-failed` already says so, and two notifications for one problem is
    // how notifications get ignored.
    const installedBuildId = run.state.installs[newest.install.stableId]?.buildId ?? expectedBuildId;
    // NEWER, not merely different, and against the bundle installed RIGHT NOW.
    // An inequality held the "needs an update" alert back forever whenever the
    // installed build was newer than the feed's (a dogfood Mac, or an
    // installer newer than the last release), although maybeUpdate would
    // never install the feed's older build: no fix was ever coming.
    const releasedVersion = run.state.lastReleasePluginVersion;
    const feedHasNewer = run.state.lastReleaseBuildId !== null && (releasedVersion === null
        // A memory from before the version was kept: the old judgement, until
        // the next feed check records it.
        ? run.state.lastReleaseBuildId !== installedBuildId
        : isNewerBuild(
        { buildId: run.state.lastReleaseBuildId, pluginVersion: releasedVersion } as ReleaseManifest,
        run.bundle === null
            ? { buildId: installedBuildId, pluginVersion: null }
            : { buildId: run.bundle.buildId, pluginVersion: run.bundle.pluginVersion }
    ));
    if (feedHasNewer) {
        run.decide("health", "broken-update-pending", "a newer build exists and is what the update path is for", {
            installed: installedBuildId,
            published: run.state.lastReleaseBuildId
        });
        return;
    }

    await run.alert(
        "mod-stale",
        "Subline is translating but nothing is reaching Discord's screen. Discord has probably changed and "
        + "Subline needs an update that is not available yet.",
        { buildId: installedBuildId, observations: observation.observations }
    );
}

/**
 * Is Discord running without the Subline on disk (field test F2)? The reason
 * for the log when it is, or null. The memory ends, and is cleared, when the
 * Discord is gone from the scan, is not running, or Subline reported a load
 * after the change (a reopen; the restart notice is then answered too). A
 * repair that waits on a running Discord (Windows) holds only while this run
 * still deferred it.
 */
async function restartPendingReason(
    run: Run,
    managed: ManagedInstall[],
    beacon: () => VerificationReport["beacon"]
): Promise<string | null> {
    const pending = run.state.restartPending;
    if (pending === null) return null;
    const end = (outcome: string, reason: string): null => {
        run.state.restartPending = null;
        run.decide("health", outcome, reason, { why: pending.why, sinceMs: run.ports.now() - pending.since });
        return null;
    };
    const entry = managed.find(candidate => candidate.install.stableId === pending.stableId);
    if (entry === undefined) return end("restart-pending-ended", "that Discord is no longer one Subline looks after");
    if (pending.why === "repair-waiting" && !run.deferred.includes(entry.install.rootPath)) {
        return end("restart-pending-ended", "the repair no longer waits on a running Discord");
    }
    let running: boolean;
    try {
        running = await run.ports.discordRunning(entry.install);
    } catch {
        // Cannot tell: keep the memory, claim nothing new.
        running = true;
    }
    if (!running) return end("restart-pending-ended", "Discord is not running, so its next launch loads the Subline on disk");
    if (pending.why !== "repair-waiting") {
        const loadedAt = beacon()?.loadedAt ?? null;
        if (loadedAt !== null && loadedAt >= pending.since) {
            // Subline loaded after the change: the user reopened Discord.
            run.clear("restart-required");
            return end("restart-pending-ended", "Subline reported a load after the change, so Discord was reopened");
        }
    }
    const minutes = Math.round((run.ports.now() - pending.since) / 60_000);
    switch (pending.why) {
        case "files-restored":
            return `Discord is running without Subline: its files were put back ${minutes}m ago and Discord has not been reopened since`;
        case "repaired":
            return `Discord is running without Subline: it was repaired after a Discord update ${minutes}m ago and has not been reopened since`;
        case "updated":
            return `Discord is running an older Subline: the new build went in ${minutes}m ago and Discord has not been reopened since`;
        case "repair-waiting":
            return `Discord is running without Subline: it updated, and the repair has waited ${minutes}m for Discord to close`;
    }
}

/** The beacon's launch record, for the log (field test F3). Times as ISO text. */
function launchFields(beacon: VerificationReport["beacon"]): Record<string, string | null> {
    const iso = (at: number | null | undefined): string | null => (at == null ? null : new Date(at).toISOString());
    const previous = beacon?.previous ?? null;
    return {
        launchStartedAt: iso(beacon?.startedAt),
        launchLoadedAt: iso(beacon?.loadedAt),
        launchLastSeenAt: iso(beacon?.updatedAt),
        prevStartedAt: iso(previous?.startedAt),
        prevLoadedAt: iso(previous?.loadedAt),
        prevLastSeenAt: iso(previous?.updatedAt),
        prevError: previous?.lastError?.code ?? null
    };
}

/**
 * The launch before this one started and never loaded Subline in Discord's
 * window (field test F3): a crash at startup, or a quit within seconds.
 * Noted ONCE per such launch, and it makes the run's log full, so the
 * record survives the log's one-line idle runs and reaches diagnostics.
 */
function noteUnloadedLaunch(run: Run, beacon: VerificationReport["beacon"]): void {
    const previous = beacon?.previous ?? null;
    if (previous === null || previous.startedAt === null || previous.loadedAt !== null) return;
    const key = String(previous.startedAt);
    if (run.state.lastLaunchNoted === key) return;
    run.state.lastLaunchNoted = key;
    run.decide(
        "health",
        "launch-unloaded",
        "an earlier Discord launch started Subline and its window never loaded it: Discord crashed while starting, or was quit within seconds",
        launchFields(beacon)
    );
}

function patchedAtOf(entry: ManagedInstall): number {
    const parsed = entry.marker?.patchedAt === undefined ? NaN : Date.parse(entry.marker.patchedAt);
    return Number.isFinite(parsed) ? parsed : 0;
}

/* ------------------------------------------------------------------------ *
 * The guard: verdict, report, user notice (guard.ts)
 * ------------------------------------------------------------------------ */

/** "ENOSPC" and the like from a cause text, or null. */
function errnoInCause(cause: string | undefined): string | null {
    if (typeof cause !== "string") return null;
    const match = /\b(E[A-Z]{2,12})\b/.exec(cause);
    return match === null ? null : match[1] ?? null;
}

/** Each Discord Subline looks after, as the guard reports it after this run. */
function guardDiscords(run: Run, managed: readonly ManagedInstall[]): GuardDiscord[] {
    const out: GuardDiscord[] = [];
    const pending = run.state.restartPending;
    for (const entry of managed) {
        const { install } = entry;
        let st: GuardDiscord["st"];
        let why: string | null = null;
        const failed = run.failCodes.get(install.rootPath);
        const deferred = run.deferWhy.get(install.rootPath);
        const now = run.ports.inspect(install);
        const version = run.ports.readDiscordVersion(install);
        const shadowed = now.ok && now.value.warnings.includes("shadowed-by-unpacked-app");
        if (failed !== undefined) {
            st = "repair-failed";
            why = failed;
        } else if (deferred !== undefined) {
            st = "waiting";
            why = deferred;
        } else if (run.bundle === null) {
            // The stub fails open: Discord starts, without Subline.
            st = "repair-failed";
            why = "bundle-missing";
        } else if (now.ok && now.value.kind === "patched-by-us" && !shadowed) {
            st = run.repatched.includes(install.rootPath) ? "repaired" : "ok";
        } else {
            st = "repair-failed";
            why = !now.ok ? now.error.code : shadowed ? "shadowed" : now.value.kind;
        }
        // The Discord that starts NEXT has no Subline (macOS launcher layout).
        const waitingFail = run.waitingFail.get(install.stableId);
        if (waitingFail !== undefined && (st === "ok" || st === "repaired")) {
            st = "repair-failed";
            why = waitingFail;
        }
        out.push({
            ch: install.branch,
            ver: version.ok ? version.value.version : entry.version,
            st,
            why: why === null ? null : safeCode(why),
            ...(run.adopted.has(install.stableId) ? { adopted: true } : {}),
            ...(pending !== null && pending.stableId === install.stableId ? { restart: true } : {})
        });
    }
    return out;
}

/**
 * After the run's work: the verdict, the user notice (off until approved) and
 * the report. Never throws and never fails the run: the guard's repair is the
 * work above, and a report that cannot be sent waits for the next run.
 */
async function guardAfterRun(
    run: Run,
    managed: readonly ManagedInstall[],
    appBefore: { swappedTo: string | null; handedOffTo: string | null }
): Promise<void> {
    const guard = run.ports.guard;
    if (guard === undefined) return;
    const memory = run.state.guard;
    try {
        const now = run.ports.now();
        const discords = run.dormant ? [] : guardDiscords(run, managed);
        const overall = run.dormant ? { state: "dormant" as const, why: null } : overallState(discords);
        const after = run.state.appUpdate;
        const appUpdatedTo = after.swappedTo !== null && after.swappedTo !== appBefore.swappedTo
            ? after.swappedTo
            : after.handedOffTo !== null && after.handedOffTo !== appBefore.handedOffTo ? after.handedOffTo : null;
        const previous = memory.state;
        advanceGuard(memory, {
            state: overall.state,
            why: overall.why,
            repairs: discords.filter(d => d.st === "repaired").length,
            appUpdatedTo
        }, now);
        if (previous !== overall.state) {
            run.decide("scan", `guard-${overall.state}`, "the guard's verdict changed", {
                from: previous,
                why: overall.why,
                brokenSince: memory.brokenSince
            });
        }

        // THE USER NOTICE: off until the owner approves the text.
        if (userNoticeDue(memory, now, guard.noticeEnabled ?? GUARD_USER_NOTICE_ENABLED)) {
            memory.noticeAt = now;
            const alert: Alert = {
                code: "guard-stuck",
                message: guardNoticeTextFor(run.ports.platform),
                detail: { why: memory.why, brokenForMs: now - (memory.brokenSince ?? now) },
                at: now
            };
            await run.ports.notify(alert).catch(() => undefined);
            run.decide("alert", "guard-notice", "Subline has been out of Discord for hours and the repair keeps failing, so the user was told", { why: memory.why });
        }

        if (memory.guardId === null) memory.guardId = guard.randomId();
        const key = reportKey(overall.state, overall.why, discords);
        const decision = sendDecision(memory, key, now);
        if (!decision.send) return;
        const report = buildGuardReport({
            memory,
            inst: guard.installHash(),
            gid: guard.hash16(memory.guardId),
            platform: run.ports.platform,
            appVersion: run.ports.productVersion,
            discords,
            copy: guard.runningFromCopy()
        });
        let sent = false;
        try {
            sent = await guard.send(report);
        } catch {
            sent = false;
        }
        noteSent(memory, key, sent, run.ports.now());
        run.decide("scan", sent ? "guard-reported" : "guard-report-failed", sent
            ? "the guard told the relay how this computer is"
            : "the relay could not be reached; the report waits for a later run", {
            state: report.state,
            why: report.why,
            reason: decision.reason,
            retryAt: memory.nextTryAt
        });
    } catch (cause) {
        run.decide("scan", "guard-error", String((cause as Error)?.message ?? cause).slice(0, 200), {});
    }
}

/* ------------------------------------------------------------------------ */

function summarize(run: Run, managed: number): string {
    if (managed === 0) return "Subline is not installed in any Discord that could be found.";
    const parts: string[] = [];
    if (run.repatched.length > 0) parts.push(`re-patched ${run.repatched.length}`);
    if (run.deferred.length > 0) parts.push(`deferred ${run.deferred.length}`);
    if (run.failed.length > 0) parts.push(`failed ${run.failed.length}`);
    if (run.updateInstalled !== null) parts.push(`installed build ${run.updateInstalled}`);
    if (run.health !== null) parts.push(`health ${run.health.status}`);
    return parts.length === 0 ? "Nothing needed doing." : parts.join(", ");
}
