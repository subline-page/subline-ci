/**
 * The cases of the Discord-update first-start check (scripts/discordFirstStart.mjs)
 * and the rule that judges each one. Pure, so it is unit-tested
 * (installer/tests/firstStartCases.test.ts); the workflow copies it beside
 * discordFirstStart.mjs.
 *
 *   cold     the update is found at a cold start (Discord's splash installs it).
 *   running  Discord runs on the old host when the new one comes; the background
 *            update, then Discord's own "restart to update" (QUIT_AND_INSTALL).
 *   tray     the background update, Discord keeps running, then quits (app.quit()),
 *            then the user's next start.
 *   killed   the background update, then Discord dies without quitting (shutdown,
 *            crash), then the user's next start.
 */
export const CASES = ["cold", "running", "tray", "killed"];

/**
 * The format of the check's scripts that ci/public/workflows/discord-update-first-start.yml
 * needs (watch key "<channel>-<os>-<host>+<version>", watch-told-* memory,
 * the exit rules). The workflow refuses scripts with a lower one: raise both
 * together.
 */
export const HARNESS_FORMAT = 2;

/**
 * One case's result, from what was SEEN:
 *   updated        a Discord main process ran from a newer host folder;
 *   main, renderer Subline's own code stamped the FIRST such process's launch
 *                  (firstStartProof.launchProof: tied to it by pid or start time)
 *                  and ran in its window;
 *   recordHost     the host version the launch record says it ran in (its exe),
 *                  null when the mod does not write it;
 *   firstVersion   the first new main process's host version;
 *   expectNew      the host this run was started for (the watch's key), or null;
 *   up             a new-host Discord still runs at the end;
 *   sealsValid     macOS: every Discord .app passed codesign (null on Windows);
 *   exit           the background cases' way out of the old Discord:
 *                  { how, quitProof }. how: restart-to-update, browser-close,
 *                  window-close, app-quit (a real quit: app.quit()), killed,
 *                  forced (asked, and Discord did not quit, so it was killed),
 *                  ask-failed (the check could not even ask it to quit), or
 *                  gone-before (the old Discord had already exited before the
 *                  quit or the kill: what started next was never the path).
 *                  quitProof (Windows): the old Discord's own will-quit hook
 *                  wrote discord-quit.json with its pid after the quit began
 *                  (true), it did not (false), or no such proof exists (null,
 *                  macOS). null for the cold case.
 *
 * FAIL: Discord did not quit when asked (forced: a user sees it hang; Subline's
 * quit work runs there), or the first new start did not have Subline.
 * PATH-NOT-RUN: the path the case is about was not what ran (the old Discord
 * gone before its way out, a quit with no will-quit, a kill that ran
 * will-quit): never a pass. SETUP-FAILED: the check could not ask.
 * OTHER-HOST: the new Discord is not the host this run was started for.
 * NO-UPDATE: no new host ever ran. PASS only when everything holds.
 */
export function caseResult({ updated, main, renderer, recordHost = null, firstVersion = null, expectNew = null, up, sealsValid = null, exit = null }) {
    if (exit?.how === "gone-before") return "PATH-NOT-RUN";
    if (exit?.how === "ask-failed") return "SETUP-FAILED";
    if (exit?.how === "forced") return "FAIL";
    if (!updated) return "NO-UPDATE";
    if (expectNew && firstVersion && firstVersion !== expectNew) return "OTHER-HOST";
    if (exit && exit.how !== "killed" && exit.quitProof === false) return "PATH-NOT-RUN";
    if (exit?.how === "killed" && exit.quitProof === true) return "PATH-NOT-RUN";
    const sameHost = recordHost === null || firstVersion === null || recordHost === firstVersion;
    return main && renderer && sameHost && up && sealsValid !== false ? "PASS" : "FAIL";
}

/** Split a Windows shortcut's Arguments into argv (double quotes group). */
export function splitWinArgs(text) {
    const out = [];
    let cur = "", quoted = false, any = false;
    for (const ch of String(text ?? "")) {
        if (ch === '"') { quoted = !quoted; any = true; continue; }
        if (!quoted && (ch === " " || ch === "\t")) { if (any || cur) out.push(cur); cur = ""; any = false; continue; }
        cur += ch;
    }
    if (any || cur) out.push(cur);
    return out;
}

/**
 * The guard's result (the cold case's second half: Discord wiped, then a fresh
 * Discord install; the helper must repair each before the next start). Each
 * half: { valid, ok }. valid: the setup happened (the wipe left no Subline,
 * a fresh Discord was there). ok: valid AND the real start after the helper
 * ran had Subline in its main process and window (behaviour, never a file or
 * a count). A half that is not valid is SETUP-FAILED, never a pass.
 */
export function guardResult(wiped, fresh) {
    const halves = [wiped, fresh];
    if (halves.every(h => h?.ok === true)) return "PASS";
    if (halves.some(h => h && h.valid === true && h.ok !== true)) return "FAIL";
    return halves.some(h => !h || h.valid !== true) ? "SETUP-FAILED" : "FAIL";
}
