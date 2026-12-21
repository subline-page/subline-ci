/**
 * WHAT PROVES "SUBLINE IN THIS START" (scripts/discordFirstStart.mjs, the
 * Discord-update first-start gate). Its own file so the rule is unit-tested
 * (installer/tests/firstStartProof.test.ts); the workflow copies it beside
 * discordFirstStart.mjs.
 *
 * status.json carries two stamps for a launch, both written by Discord's main
 * process (src/userplugins/vcTranslate/statusFile.ts):
 *   startedAt   when the main process started Subline (noteLaunchWhenPrimary);
 *   rendererAt  when Subline's code ran in Discord's WINDOW (noteRendererStarted,
 *               reported by the plugin's module load: on the login screen too,
 *               so CI needs no login; loadedAt waits for a login).
 * and, when the mod writes them, the process they were written by:
 *   pid         that main process's id (process.pid),
 *   exe         its executable (process.execPath), so the record names the
 *               Discord host folder it ran from.
 *
 * Every stamp is written by Subline's own code running inside that Discord:
 * the proof is behaviour, never a file or string match on Discord's side.
 *
 * startedAt alone is NOT proof. Field bug 2026-12-11 (owner's Mac): an old
 * patcher.js, run by Discord's desktop_core loader, stamped startedAt, looked
 * for _app.asar, threw, failed open, and the window never had Subline. So a
 * start counts only with both.
 */

/** How long after a main process starts its window may take to run Subline's code (splash, then discord.com). */
export const RENDERER_WINDOW_MS = 180_000;

/**
 * Did the main process started at startMs (process id `pid`, when known) load
 * Subline, and did Subline reach its WINDOW? The launch record (the file's
 * own, or `previous` when a later launch moved it there) is that launch when:
 *   - it carries a pid (the mod from 781c0c8 on) and that pid is this
 *     process's: REQUIRED. A record of another process never counts, whatever
 *     its time, and a record with a pid never counts for a process whose pid
 *     is not known; or
 *   - it carries no pid (a mod from before the pid stamp, such as the live
 *     release when it is older) and its startedAt is within
 *     [start - 3 s, start + 60 s] (ps lstart has 1 s resolution).
 * `renderer` is true only when that record's rendererAt is at or after its
 * startedAt and within start + RENDERER_WINDOW_MS. `main` without `renderer`
 * is the field bug. `tie` says how the record was tied to the process.
 *
 * @param {{ startedAt?: string|null, rendererAt?: string|null, pid?: number|null, exe?: string|null, previous?: { startedAt?: string|null, rendererAt?: string|null, pid?: number|null, exe?: string|null } | null } | null} b
 * @param {number} startMs
 * @param {number|null} [pid]
 */
export function launchProof(b, startMs, pid = null) {
    const none = { main: false, renderer: false, startedAt: null, rendererAt: null, tie: null, exe: null };
    if (!b) return none;
    for (const rec of [b, b.previous]) {
        if (!rec?.startedAt) continue;
        const s = Date.parse(rec.startedAt);
        const recPid = Number.isInteger(rec.pid) ? rec.pid : null;
        let tie = null;
        if (recPid !== null) {
            if (pid === null || recPid !== pid) continue;
            // The same process; its own clock stamped startedAt after it started.
            if (!(s >= startMs - 3_000)) continue;
            tie = "pid";
        } else {
            if (!(s >= startMs - 3_000 && s <= startMs + 60_000)) continue;
            tie = "time";
        }
        const r = Date.parse(rec.rendererAt ?? "");
        const renderer = Number.isFinite(r) && r >= s && r <= startMs + RENDERER_WINDOW_MS;
        return { main: true, renderer, startedAt: rec.startedAt, rendererAt: rec.rendererAt ?? null, tie, exe: typeof rec.exe === "string" ? rec.exe : null };
    }
    return none;
}
