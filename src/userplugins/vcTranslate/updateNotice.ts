/**
 * Tell the user to restart Discord ONLY when their running Subline is broken
 * and a build on disk fixes it. Every other update is QUIET.
 *
 * THE OWNER'S RULE (2026-12-22). A user never learns that Subline updated
 * unless Subline is broken in the Discord they are running. We watch Discord
 * Canary and PTB so that a Discord change is fixed before it reaches Stable:
 * that fix must be silent for every user whose Subline is not broken. A normal
 * release (features, fixes) loads at the user's next normal Discord start,
 * with no prompt. "Restart Discord" shows only when:
 *   (a) the staged build's restartFor names the channel this Discord runs and
 *       the running Subline is older than the fix (a Canary user on a Canary
 *       fix; everyone on a Stable fix), or
 *   (b) THE NET: this running Subline is broken here (a Subline patch did not
 *       apply in this Discord, patchHealth.ts, or a crash guard caught a
 *       throw, surfaces/guard.tsx) and a different build is staged. A real
 *       break is never silenced, whatever the field says.
 *
 * THE GAP THIS FILLS (still). The background helper installs a new bundle on
 * its own, but the code already loaded into THIS Discord keeps running until
 * Discord is restarted. A broken user who is not told stays broken ("i lost
 * subline ... because i didn't know the update happened"), so for them the
 * running plugin raises an in-Discord banner with a one-click restart.
 *
 * PURE AND INJECTED. No Vencord imports live here: the decision and the
 * polling take their dependencies as arguments, so both are unit-tested
 * without a Discord. index.tsx supplies the real Notices / relaunch / native
 * reader / patch health.
 */

import { isVersion, parseRestartFor, type RestartChannel, restartNeeded, type RestartFor } from "./restartFor";

/**
 * How often the running plugin re-checks the disk. Every minute (2026-10-13):
 * the plugin asks the helper for a new build every 5 minutes (helperKick.ts).
 * While a staged build is quiet the watch keeps looking, because a break can
 * be found later in the session (patch health runs after messages load) and a
 * later build may need the restart. One tiny local JSON read; NOT on any hot
 * path.
 */
export const UPDATE_CHECK_INTERVAL_MS = 60 * 1000;

export const UPDATE_NOTICE_COPY = {
    text: "Subline updated in the background. Restart Discord to load the new version.",
    button: "Restart Discord",
    whatsNew: "What's new"
} as const;

/**
 * The releases page, newest first. NOT the page of one version
 * (releases/tag/vX.Y.Z): that page exists only once the version is public,
 * and a dogfood build staged before its release opened GitHub's 404 there
 * (2026-10-22). The list never 404s, and for a user its top entry is the
 * version the helper just installed.
 */
const RELEASES_URL = "https://github.com/subline-page/subline/releases";

/** Three plain numbers, the same shape stagedBuild.ts reads from disk. */
const VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/**
 * The release notes of `version` (the version the notice is about, NOT the
 * running one), or null for anything that is not a plain x.y.z. Null means
 * no "What's new" link: the notes are written once per release on GitHub, so
 * there is nothing to show for a version we cannot name.
 */
export function releaseNotesUrl(version: unknown): string | null {
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) return null;
    return RELEASES_URL;
}

/**
 * Only a https github.com/subline-page/subline release page is ever opened.
 * openExternal hands the URL to the operating system, so a value read from
 * disk must never be able to open anything else.
 */
export function isReleaseNotesUrl(url: unknown): url is string {
    if (typeof url !== "string") return false;
    try {
        const u = new URL(url);
        return u.protocol === "https:"
            && u.hostname === "github.com"
            && u.port === ""
            && u.username === ""
            && u.password === ""
            && (u.pathname === "/subline-page/subline/releases" || u.pathname.startsWith("/subline-page/subline/releases/"));
    } catch {
        return false;
    }
}

/* ======================================================= the decision == */

/*
 * The field and its rule live in restartFor.ts (the release scripts import
 * the same file). Re-exported for the tests and index.tsx.
 */
export { parseRestartFor, RESTART_CHANNELS, restartNeeded, type RestartChannel, type RestartFor } from "./restartFor";

/**
 * The Discord channel this window runs. GLOBAL_ENV.RELEASE_CHANNEL first;
 * when Discord stops setting it, the host it loads from (canary.discord.com,
 * ptb.discord.com, discord.com). Anything else is "other".
 */
export function discordChannel(releaseChannel: unknown, hostname: unknown): RestartChannel | "other" {
    if (releaseChannel === "stable" || releaseChannel === "ptb" || releaseChannel === "canary") return releaseChannel;
    if (hostname === "canary.discord.com") return "canary";
    if (hostname === "ptb.discord.com") return "ptb";
    if (hostname === "discord.com") return "stable";
    return "other";
}

/** What is staged on disk, as stagedBuild.ts reads it in one go. */
export interface StagedUpdate {
    buildId: string;
    /** x.y.z, or null when the manifest names none we accept. */
    version: string | null;
    restartFor: RestartFor;
}

/**
 * "none":            nothing staged, or the staged build is the one running;
 * "quiet":           a different build is staged and loads at the next
 *                    natural restart; the user is not told;
 * "restart-channel": restartFor names this channel (rule a);
 * "restart-broken":  this running Subline is broken here (rule b).
 */
export type UpdateDecision = "none" | "quiet" | "restart-channel" | "restart-broken";

export interface UpdateDecisionInput {
    runningBuildId: string;
    runningVersion: string;
    channel: RestartChannel | "other";
    staged: StagedUpdate | null;
    broken: boolean;
}

/**
 * THE DECISION, pure. IDENTITY decides "something new is staged" (the same
 * comparison the helper uses, installer's isNewerBuild: the helper only ever
 * stages a build forward). Then a real break wins over everything, then the
 * field. A staged object of the wrong shape is nothing staged.
 */
export function decideUpdatePrompt(input: UpdateDecisionInput): UpdateDecision {
    const { staged } = input;
    if (staged === null || typeof staged !== "object" || typeof staged.buildId !== "string" || staged.buildId === "") return "none";
    if (staged.buildId === input.runningBuildId) return "none";
    if (input.broken === true) return "restart-broken";
    const version = isVersion(staged.version) ? staged.version : null;
    if (restartNeeded(parseRestartFor(staged.restartFor), input.channel, input.runningVersion, version)) return "restart-channel";
    return "quiet";
}

/* ========================================================== the watch == */

export interface UpdateWatchDeps {
    /** The build id compiled into the running plugin (BUILD_ID). */
    runningBuildId: string;
    /** The version compiled into the running plugin (PLUGIN_VERSION). */
    runningVersion: string;
    /** The channel this Discord runs (discordChannel). Read on every check. */
    channel: () => RestartChannel | "other";
    /**
     * Is this running Subline broken here? Read on every check: patch health
     * learns it later in the session. Must not throw (a throw reads as false).
     */
    isBroken: () => boolean;
    /** Reads the staged bundle in one go. May reject or never answer; treated as nothing staged. */
    readStagedUpdate: () => Promise<StagedUpdate | null>;
    /**
     * Show the restart banner, with the staged version (null when unknown) and
     * why. Called AT MOST ONCE per watch.
     */
    onUpdateStaged: (version: string | null, why: "restart-channel" | "restart-broken") => void;
    /** A staged build that stays quiet, once per build id (for the decision log). */
    onQuiet?: (version: string | null) => void;
    /** ms between checks (see UPDATE_CHECK_INTERVAL_MS). */
    intervalMs: number;
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
}

export interface UpdateWatch {
    start(): void;
    stop(): void;
}

/**
 * A watch that checks once immediately (an update may have been staged before
 * this Discord even opened) and then on the interval. It prompts the first
 * time the decision says restart, and then stops checking. A quiet build
 * keeps it watching: a break found later, or a later build that needs the
 * restart, still prompts.
 */
export function createUpdateWatch(deps: UpdateWatchDeps): UpdateWatch {
    let handle: unknown = null;
    let prompted = false;
    let stopped = false;
    let reading = false;
    let quietFor: string | null = null;

    async function check(): Promise<void> {
        // One read at a time: a read that never answers must not pile up.
        if (prompted || reading) return;
        reading = true;
        let staged: StagedUpdate | null;
        try {
            staged = await deps.readStagedUpdate();
        } catch {
            // An unreadable manifest is not an update; try again next tick.
            return;
        } finally {
            reading = false;
        }
        if (prompted || stopped) return;
        let broken = false;
        try { broken = deps.isBroken() === true; } catch { broken = false; }
        let channel: RestartChannel | "other" = "other";
        try { channel = deps.channel(); } catch { channel = "other"; }
        const decision = decideUpdatePrompt({
            runningBuildId: deps.runningBuildId,
            runningVersion: deps.runningVersion,
            channel,
            staged,
            broken
        });
        if (decision === "none") return;
        const version = staged !== null && isVersion(staged.version) ? staged.version : null;
        if (decision === "quiet") {
            if (staged !== null && quietFor !== staged.buildId) {
                quietFor = staged.buildId;
                try { deps.onQuiet?.(version); } catch { /* a log line never stops the watch */ }
            }
            return;
        }
        prompted = true;
        // Nothing left to watch for: the answer will not change until a
        // restart, which this prompt is asking for.
        stopTimer();
        deps.onUpdateStaged(version, decision);
    }

    function stopTimer(): void {
        if (handle !== null) {
            deps.clearInterval(handle);
            handle = null;
        }
    }

    return {
        start() {
            if (handle !== null || prompted) return;
            stopped = false;
            void check();
            handle = deps.setInterval(() => void check(), deps.intervalMs);
        },
        stop() {
            stopped = true;
            stopTimer();
        }
    };
}

/* ====================================================== the break net == */

export interface BreakProbeDeps {
    /** How many Subline patches did not apply here (patchHealth scanFromVencord). Never rejects in practice. */
    scan: (messagesSeen: boolean) => Promise<number>;
    /** How many crash-guard catches this session (surfaces/guard.tsx). */
    guardCatches: () => number;
}

export interface BreakProbe {
    /** Patch health's moment came (messages loaded, or its fallback): a scan may run now. */
    arm(messagesSeen: boolean): void;
    /** Patch health scanned already: its count is the answer for this session. */
    record(failed: number): void;
    /** Broken here, as far as is known now. Starts the one scan when armed and still unknown. */
    broken(): boolean;
}

/**
 * Is this running Subline broken here? A crash-guard catch says yes at once.
 * Patches: the answer of the session's one scan. Patch health scans at most
 * once per Discord build per day, so on a day already checked its answer is
 * missing: then this probe scans ONCE itself, only when asked (a different
 * build is staged), and only after patch health's own moment, never in
 * Discord's busy first seconds. Never throws.
 */
export function createBreakProbe(deps: BreakProbeDeps): BreakProbe {
    let armed: boolean | null = null;
    let failed: number | null = null;
    let scanning = false;
    return {
        arm(messagesSeen) {
            armed = messagesSeen === true;
        },
        record(n) {
            failed = Number.isFinite(n) ? n : 0;
        },
        broken() {
            try {
                if (deps.guardCatches() > 0) return true;
            } catch { /* unknown is not broken */ }
            if (failed !== null) return failed > 0;
            if (armed !== null && !scanning) {
                scanning = true;
                try {
                    void deps.scan(armed).then(n => { failed = Number.isFinite(n) ? n : 0; }, () => { failed = 0; });
                } catch {
                    failed = 0;
                }
            }
            return false;
        }
    };
}
