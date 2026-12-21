/**
 * The renderer half of the status beacon: what actually happened this session,
 * coalesced into an occasional write through the main process.
 *
 * WHAT THIS IS FOR. Spec §7: "Do not declare success on 'the file was
 * written'." The installer can see that it patched `app.asar`; it cannot see
 * whether Discord then loaded our code, and spec §3b shows a BetterDiscord
 * install where the patch verifies byte-perfect and none of it runs. Only the
 * plugin can answer that, and only from inside the renderer. Everything this
 * module records is a fact the installer has no other way to learn.
 *
 * THE HOT PATH RULE. Every function here is called from translation code — one
 * per stored result, one per rendered subtitle. So:
 *
 *   - Recording is assignment and arithmetic on module state. No IO.
 *   - Writes are COALESCED behind `MIN_WRITE_INTERVAL_MS`. A 25-message batch
 *     lands 25 results in one tick and produces ONE write; a channel of live
 *     chat produces at most one write per interval, whatever the traffic.
 *   - Nothing here throws. `transport.reportStatus` is invoked inside try/catch
 *     and its promise is caught: an absent native half (an old build, a
 *     partially loaded plugin), a full disk, a revoked permission — all of them
 *     log once and are ignored. If the beacon breaks, translation continues
 *     exactly as if this file did not exist.
 *
 * WHAT IT NEVER RECORDS. Message text, ids, authors, channels, languages —
 * nothing that describes a conversation. Counts, timestamps, an engine id and
 * an error CODE from a closed list. `statusShape.ts`'s `sanitizeBeacon` then
 * enforces that again on the writing side, so this module's discipline is a
 * second line rather than the only one.
 */

import { Logger } from "@utils/Logger";

import {
    BEACON_FORMAT, BUILD_ID, PLUGIN_VERSION, tierForEngine,
    type BeaconErrorCode, type BeaconTier, sanitizeSummaryDiag, type StatusBeacon, type SummaryDiag
} from "./statusShape";
import { count, type DecisionFields, track } from "./decisionLog";
import type { EngineId } from "./types";
import { clearRecentErrors, noteRecentError } from "./recentErrors";
import { isDesktop, transport } from "./transport";
import { noteUsageError } from "./usageDays";

const logger = new Logger("VcTranslate");

/**
 * The floor between two writes.
 *
 * 5s is chosen against what the installer needs, not against what is cheap: it
 * polls after launching Discord and waits far longer than this, so a five
 * second lag costs the user nothing, while a per-result write would put a
 * synchronous main-process file write behind every one of the 25 results in a
 * quality batch.
 *
 * The plugin-load write deliberately IGNORES this floor — that one is the
 * signal the installer is actively waiting for, and delaying it by five seconds
 * would only make an install look dead for five extra seconds.
 */
export const MIN_WRITE_INTERVAL_MS = 5_000;

/**
 * Session state. Reset by `resetStatusBeacon()` on stop(), because the beacon
 * describes ONE launch: that is what makes `loadedAt` a staleness anchor the
 * installer can compare its own launch time against. Carrying counts across a
 * stop/start would let a previous session's success vouch for this one.
 */
let loadedAt: string | null = null;
let lastTranslationAt: string | null = null;
let lastRenderedAt: string | null = null;
let lastEngine: EngineId | null = null;
let counts: Record<BeaconTier, number> = { approx: 0, upgraded: 0 };
let lastError: { code: BeaconErrorCode; at: string } | null = null;
/** The chat summary in the last channel it looked at (closed words, one count). */
let summary: SummaryDiag | null = null;

let lastWriteAt = 0;
let pendingWrite: ReturnType<typeof setTimeout> | null = null;
/** One log line per session for a broken beacon, not one per write. */
let announcedWriteFailure = false;

function nowIso(): string {
    return new Date().toISOString();
}

function snapshot(): StatusBeacon | null {
    if (loadedAt === null) return null;
    return {
        format: BEACON_FORMAT,
        product: "subline",
        pluginVersion: PLUGIN_VERSION,
        // The identity of the build that is speaking. Compiled in from the
        // generated stamp, so it describes THIS bundle and travels wherever the
        // bundle is copied — which is what lets the installer tell our patch
        // loading from someone else's pre-existing copy of this plugin loading.
        buildId: BUILD_ID,
        loadedAt,
        updatedAt: nowIso(),
        lastTranslationAt,
        lastRenderedAt,
        lastEngine,
        counts: { ...counts },
        lastError: lastError === null ? null : { ...lastError },
        ...(summary === null ? {} : { summary: { ...summary } })
    };
}

function noteWriteFailure(reason: unknown): void {
    if (announcedWriteFailure) return;
    announcedWriteFailure = true;
    // warn, not error, and once: a beacon that cannot be written costs the
    // INSTALLER its confirmation, not the reader their translations, and the
    // console belongs to the user.
    logger.warn("Couldn't write the status beacon; diagnostics will be unavailable.", reason);
}

/** Build and send. Never throws, never rejects, never blocks the caller. */
function flush(): void {
    lastWriteAt = Date.now();
    try {
        // The beacon is a file beside the installed app. A browser has none:
        // nothing to write, and nothing to warn about.
        if (!isDesktop()) return;
        const beacon = snapshot();
        if (beacon === null) return;
        const sent = transport.reportStatus(JSON.stringify(beacon));
        // `reportStatus` returns a promise across IPC. An unhandled rejection
        // from a fire-and-forget call would surface as a console error the user
        // can do nothing about.
        void Promise.resolve(sent).then(
            wrote => {
                if (!wrote) noteWriteFailure("the native side reported the write did not land");
            },
            reason => noteWriteFailure(reason)
        );
    } catch (err) {
        // Reached when the native half is missing entirely, so `reportStatus`
        // is not a function. Deliberately caught rather than guarded with `?.`:
        // whatever the reason, the answer is the same and translation must not
        // notice.
        noteWriteFailure(err);
    }
}

/**
 * Ask for a write soon. Several calls inside one interval produce exactly one
 * write, carrying whatever state has accumulated by the time it fires.
 */
function scheduleWrite(): void {
    if (loadedAt === null) return;      // nothing worth reporting yet
    if (pendingWrite !== null) return;  // already coalescing into a scheduled write

    const since = Date.now() - lastWriteAt;
    if (since >= MIN_WRITE_INTERVAL_MS) {
        flush();
        return;
    }
    pendingWrite = setTimeout(() => {
        pendingWrite = null;
        flush();
    }, MIN_WRITE_INTERVAL_MS - since);
}

/**
 * "Subline's code is in Discord's window" (0.2.15). Called once, when the
 * plugin's module loads: Vencord's renderer loads on Discord's login screen
 * too, so this needs no login, unlike recordPluginLoaded (the plugin starts
 * after Discord connects). The main process stamps `rendererAt` into
 * status.json; the first-start gate (scripts/discordFirstStart.mjs) requires
 * it, because `startedAt` alone was stamped by an old patcher.js that then
 * threw and left the window without Subline (field bug 2026-12-11).
 *
 * MODULE LOAD: a throw here would stop every plugin from loading, so nothing
 * here may throw or reject. A browser (no desktop helpers) does nothing; an
 * older main process without the call fails inside the catch.
 */
export function recordRendererStarted(): void {
    try {
        if (!isDesktop()) return;
        void Promise.resolve(transport.noteRendererStarted()).catch(() => { /* diagnostics only */ });
    } catch {
        // Nothing to report with; Subline starts all the same.
    }
}

/**
 * "The plugin loaded." The single most important thing the beacon says, and the
 * only write that skips the throttle.
 *
 * Starts a NEW session: counts, errors and timestamps from a previous run are
 * dropped, so a reader comparing `loadedAt` against its own launch time can
 * trust that everything alongside it belongs to the same launch.
 */
export function recordPluginLoaded(): void {
    loadedAt = nowIso();
    lastTranslationAt = null;
    lastRenderedAt = null;
    lastEngine = null;
    counts = { approx: 0, upgraded: 0 };
    lastError = null;
    summary = null;
    clearRecentErrors();
    announcedWriteFailure = false;
    if (pendingWrite !== null) {
        clearTimeout(pendingWrite);
        pendingWrite = null;
    }
    lastWriteAt = 0;
    flush();
}

/**
 * An engine result was committed to the store the subtitle reads from — a
 * translation was PRODUCED.
 *
 * Called from `writeResult()` and only for a real translation that was actually
 * accepted, so an upgrade from `≈` to `✦` counts once for each tier (which is
 * the truth: two translations were produced) and a refused write counts for
 * neither.
 */
export function recordTranslation(engine: EngineId): void {
    const tier = tierForEngine(engine);
    counts[tier] += 1;
    // The decision log counts it too (decisionLog.ts): one "counts" event per report.
    count(`translate.${tier}`);
    lastEngine = engine;
    lastTranslationAt = nowIso();
    scheduleWrite();
}

/**
 * A subtitle was actually PAINTED — spec §7's step 4, "the strongest available
 * signal", and the only thing this project accepts as proof the install works.
 *
 * Separate from `recordTranslation` because spec §6 names the failure where
 * they diverge: a Discord frontend change leaves the mod loading, translating,
 * and rendering nothing. Producing without rendering is that install, and it is
 * indistinguishable from a healthy one on every other signal.
 *
 * Called from the accessory's render. That is a deliberate exception to "no
 * side effects in render": this assigns a timestamp and nothing else — no React
 * state, no counter — so a double render under StrictMode or a concurrent
 * re-render produces exactly the same beacon as a single one.
 */
export function recordRendered(): void {
    lastRenderedAt = nowIso();
    scheduleWrite();
}

/**
 * Something failed. `code` is from a closed vocabulary (see
 * `BEACON_ERROR_CODES`) — never an engine's error string, which is remote text.
 *
 * Only the LATEST error is kept. The beacon answers "is this install working
 * right now", not "what has ever gone wrong"; spec §7's rotating human-readable
 * log is where a history belongs.
 */
export function recordError(code: BeaconErrorCode, status?: number): void {
    lastError = { code, at: nowIso(), ...(status === undefined ? {} : { status }) };
    // Every error into the decision log, which reports it within a minute (causeReport.ts).
    track("error", { code, status: status ?? null });
    // The feedback box's list (recentErrors.ts): codes only, like this.
    noteRecentError(lastError);
    // Its time only, for the review request's quiet day (usageDays.ts).
    noteUsageError();
    scheduleWrite();
}

/**
 * What the chat summary saw and where its button went (chatSummary.ts
 * report), for the owner to read in status.json without DevTools. Only
 * closed words and a count reach the file (statusShape.ts sanitizeSummaryDiag);
 * anything else is dropped here already. Never throws.
 */
export function recordSummary(diag: SummaryDiag): void {
    try {
        const clean = sanitizeSummaryDiag({ ...diag, at: nowIso() });
        if (clean === null) return;
        // A CHANGE of what the summary saw or did goes to the decision log (the time aside).
        const { at: _at, ...now } = clean;
        const { at: _was, ...was } = summary ?? ({} as Partial<SummaryDiag>);
        if (JSON.stringify(now) !== JSON.stringify(was)) track("summary.state", now as unknown as DecisionFields);
        summary = clean;
        scheduleWrite();
    } catch { /* diagnostics must never become the failure */ }
}

/**
 * Drop this session. Called from stop(), so a disabled plugin leaves no armed
 * timer behind and the next start() begins a genuinely new session.
 */
export function resetStatusBeacon(): void {
    if (pendingWrite !== null) {
        clearTimeout(pendingWrite);
        pendingWrite = null;
    }
    loadedAt = null;
    lastTranslationAt = null;
    lastRenderedAt = null;
    lastEngine = null;
    counts = { approx: 0, upgraded: 0 };
    lastError = null;
    summary = null;
    clearRecentErrors();
    lastWriteAt = 0;
    announcedWriteFailure = false;
}

/** Test-only view of what the next write would carry. */
export function __beaconSnapshot(): StatusBeacon | null {
    return snapshot();
}
