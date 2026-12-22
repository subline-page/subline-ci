/**
 * QUIET UPDATES at release time: write `restartFor`
 * (src/userplugins/vcTranslate/restartFor.ts) into the mod's own manifest
 * before it is zipped, and hand it back for the feed.
 *
 * The field is the release before's (the live feed's) entries, plus the
 * channels this release fixes (`channelsText`: patch-fix.yml passes the
 * failing builds, "canary-512345 ptb-512300"). A normal release names no
 * channel and only carries. Nothing else of the bundle changes: the field is
 * not one of its digested entries, and every helper copies the folder as it
 * is.
 *
 * THE LIVE FEED. Read from `baseFeedPath` when given, else fetched from the
 * feed URL (three tries). When it cannot be read, the release still goes
 * out, carrying nothing, and the log says so: a fix must never wait on this
 * field. What is lost then is only the restart prompt for a machine that
 * never staged the earlier fix; the plugin's patch health still prompts a
 * Subline that is broken (updateNotice.ts).
 *
 * Imports only builtins, spec.ts's file name and the plugin's restartFor.ts
 * (the one definition of the field). Changes no app input: a mod-only release
 * (release-publish.yml, path A) can ship it.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MOD_MANIFEST_FILENAME } from "../src/bundle/spec.ts";
import { channelsFrom, mergeRestartFor, parseRestartFor } from "../../src/userplugins/vcTranslate/restartFor.ts";

/** The restartFor of a feed document's text, or {} for anything unreadable. */
export function restartForOfFeedText(text) {
    try {
        const doc = JSON.parse(text);
        return parseRestartFor(doc === null || typeof doc !== "object" ? undefined : doc.restartFor);
    } catch {
        return {};
    }
}

async function liveRestartFor({ baseFeedPath, feedUrl, fetchImpl, log, sleep }) {
    if (baseFeedPath) {
        // A file the caller chose: unreadable is a mistake of the caller, so it stops.
        return restartForOfFeedText(readFileSync(baseFeedPath, "utf8"));
    }
    let last = "no try";
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await fetchImpl(feedUrl, { redirect: "follow" });
            if (res.ok) return restartForOfFeedText(await res.text());
            // No release yet (404) is a real answer: nothing to carry.
            if (res.status === 404) return {};
            last = `HTTP ${res.status}`;
        } catch (cause) {
            last = String(cause?.message ?? cause);
        }
        if (attempt < 3) await sleep(2000 * attempt);
    }
    log(`WARNING: the live feed could not be read (${last}); this release carries no restartFor entries of the release before.`);
    return {};
}

/**
 * Write the field into `<modDir>/subline-mod.json` (replacing any earlier
 * value: a run again with other channels must not keep stale ones) and
 * return it. An empty field is written as no field.
 */
/**
 * The feed document with the field added (non-empty) or left out. The feed
 * writer (packaging/manifest.ts) is an app input, so the key is added here;
 * publish-hotfix.sh re-reads the document and keeps every key it does not set.
 */
export function withRestartFor(feedDocument, restartFor) {
    const out = { ...feedDocument };
    delete out.restartFor;
    if (restartFor && Object.keys(restartFor).length > 0) out.restartFor = { ...restartFor };
    return out;
}

export async function stampRestartFor({
    modDir,
    version,
    channelsText = "",
    baseFeedPath = null,
    feedUrl,
    fetchImpl = globalThis.fetch,
    log = message => console.error(message),
    sleep = ms => new Promise(r => setTimeout(r, ms))
}) {
    const channels = channelsFrom(channelsText);
    const carried = await liveRestartFor({ baseFeedPath, feedUrl, fetchImpl, log, sleep });
    const restartFor = mergeRestartFor(carried, channels, version);
    const path = join(modDir, MOD_MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    delete manifest.restartFor;
    if (Object.keys(restartFor).length > 0) manifest.restartFor = restartFor;
    writeFileSync(path, `${JSON.stringify(manifest, null, 4)}\n`, "utf8");
    const named = Object.entries(restartFor).map(([c, v]) => `${c} below ${v}`).join(", ");
    log(`restartFor: ${named || "none (a quiet release for everyone)"}${channels.length > 0 ? ` [fixes ${channels.join(", ")}]` : ""}`);
    return restartFor;
}
