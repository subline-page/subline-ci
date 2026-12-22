/**
 * QUIET UPDATES: which Discord channels must restart for a release.
 *
 * THE OWNER'S RULE (2026-12-22). A user never learns that Subline updated
 * unless Subline is broken in the Discord they are running. We watch Discord
 * Canary and PTB so that a Discord change is fixed BEFORE it reaches Stable:
 * a fix for Canary must be silent for every Stable and PTB user. Every other
 * release (features, fixes) loads silently at the next normal Discord start.
 *
 * THE FIELD. `restartFor` maps a Discord channel to the first Subline
 * version that fixes a break on that channel:
 *
 *     "restartFor": { "canary": "0.2.23" }
 *
 * A running Subline older than 0.2.23 on Canary is broken, so it is asked to
 * restart; every other channel, and every Canary user already on 0.2.23 or
 * newer, hears nothing. Absent or empty: nobody is asked (a normal release).
 *
 * WHY A VERSION AND NOT JUST THE CHANNEL. The helper installs only the
 * newest release. When a Canary fix (0.2.23) and a normal release (0.2.24)
 * both come out before a machine checks the feed, 0.2.23 is never staged
 * there. So every release CARRIES the entries of the release before it
 * (mergeRestartFor), and the version says who still needs the restart: a
 * Canary user on 0.2.22 does, one on 0.2.23 does not. At most one entry per
 * channel, so the field never grows.
 *
 * WHERE IT LIVES. installer/scripts/modRelease.mjs (restartForRelease.mjs)
 * writes it into the mod's own manifest (mod/subline-mod.json, inside the
 * zip) and into the feed (subline-release.json), from which the next release
 * carries it. Every helper ever shipped copies the mod folder as it is and
 * ignores fields it does not know, so the running plugin reads it from disk
 * with NO new helper (stagedBuild.ts, updateNotice.ts).
 *
 * The one definition: the plugin and the release scripts import this file
 * (raw Node loads it, so it imports nothing and uses only erasable types).
 */

export const RESTART_CHANNELS = ["stable", "ptb", "canary"] as const;
export type RestartChannel = typeof RESTART_CHANNELS[number];
export type RestartFor = Partial<Record<RestartChannel, string>>;

/** Three plain numbers, as every Subline version is. */
const VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

export function isVersion(value: unknown): value is string {
    return typeof value === "string" && VERSION_PATTERN.test(value);
}

/** Numeric x.y.z order. Both must be isVersion. */
export function compareVersion(a: string, b: string): number {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0) return d < 0 ? -1 : 1;
    }
    return 0;
}

/**
 * The field as read from a manifest. TOTAL: anything malformed is dropped,
 * entry by entry (an unknown channel, a version that is not x.y.z), and a
 * field that is not an object is {}. Never throws.
 */
export function parseRestartFor(raw: unknown): RestartFor {
    const out: RestartFor = {};
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const channel of RESTART_CHANNELS) {
        let v: unknown;
        try {
            v = Object.prototype.hasOwnProperty.call(raw, channel) ? (raw as Record<string, unknown>)[channel] : undefined;
        } catch {
            continue;
        }
        if (isVersion(v)) out[channel] = v;
    }
    return out;
}

/**
 * The channels named in `text`: "canary", "canary ptb", "canary,ptb", or the
 * patch check's failing-build tokens "canary-512345 ptb-512300". Empty text
 * is no channel. Anything else STOPS (throws): a release that names a channel
 * nobody runs would prompt nobody, and that typo must not ship silently.
 */
export function channelsFrom(text: string): RestartChannel[] {
    const out = new Set<RestartChannel>();
    for (const token of text.split(/[\s,]+/).filter(t => t.length > 0)) {
        // "<channel>-unknown": patchFix.mjs buildTokens, when Discord's page shows no build number.
        const channel = token.replace(/-(?:\d+|unknown)$/, "");
        if (!(RESTART_CHANNELS as readonly string[]).includes(channel)) {
            throw new Error(`"${token}" is not a Discord channel (stable, ptb, canary, optionally with -<build> or -unknown)`);
        }
        out.add(channel as RestartChannel);
    }
    return RESTART_CHANNELS.filter(c => out.has(c));
}

/**
 * The field for a new release `version`: the entries of the release before
 * it (`carried`, already parsed) plus `channels`, which this release fixes.
 * A channel this release fixes points at this version. A carried entry newer
 * than this release is dropped (an older build cannot hold that fix).
 */
export function mergeRestartFor(carried: RestartFor, channels: readonly RestartChannel[], version: string): RestartFor {
    if (!isVersion(version)) throw new Error(`"${version}" is not a version`);
    const out: RestartFor = {};
    for (const channel of RESTART_CHANNELS) {
        const v = carried[channel];
        if (v !== undefined && isVersion(v) && compareVersion(v, version) <= 0) out[channel] = v;
    }
    for (const channel of channels) out[channel] = version;
    return out;
}

/**
 * Must a Subline running `runningVersion` on Discord `channel` restart to load
 * a staged build `stagedVersion` whose field is `restartFor`?
 *
 *   - Yes when the channel has an entry, the running version is older than it,
 *     and the staged build really holds the fix (its version is at least the
 *     entry's). An unknown running version counts as older.
 *   - An unknown channel ("other": a channel Discord adds, or one that could
 *     not be read) follows the Stable entry: a break that reached Stable
 *     reaches everyone, and a Canary fix must never prompt a Stable user whose
 *     channel simply could not be read.
 *   - Everything else: no. Patch health is the net for a break this field
 *     does not name (updateNotice.ts).
 */
export function restartNeeded(
    restartFor: RestartFor,
    channel: RestartChannel | "other",
    runningVersion: string | null,
    stagedVersion: string | null
): boolean {
    const entry = restartFor[channel === "other" ? "stable" : channel];
    if (entry === undefined || !isVersion(entry)) return false;
    if (!isVersion(stagedVersion) || compareVersion(stagedVersion, entry) < 0) return false;
    if (!isVersion(runningVersion)) return true;
    return compareVersion(runningVersion, entry) < 0;
}
