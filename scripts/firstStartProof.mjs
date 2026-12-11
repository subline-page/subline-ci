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
 *
 * startedAt alone is NOT proof. Field bug 2026-12-11 (owner's Mac): an old
 * patcher.js, run by Discord's desktop_core loader, stamped startedAt, looked
 * for _app.asar, threw, failed open, and the window never had Subline. So a
 * start counts only with both.
 */

/** How long after a main process starts its window may take to run Subline's code (splash, then discord.com). */
export const RENDERER_WINDOW_MS = 180_000;

/**
 * Did the main process started at startMs load Subline, and did Subline reach
 * its WINDOW? The launch record (the file's own, or `previous` when a later
 * launch moved it there) whose startedAt is within [start - 3 s, start + 60 s]
 * is that launch (ps lstart has 1 s resolution); `renderer` is true only when
 * that record's rendererAt is at or after its startedAt and within
 * start + RENDERER_WINDOW_MS. `main` without `renderer` is the field bug.
 *
 * @param {{ startedAt?: string|null, rendererAt?: string|null, previous?: { startedAt?: string|null, rendererAt?: string|null } | null } | null} b
 * @param {number} startMs
 */
export function launchProof(b, startMs) {
    const none = { main: false, renderer: false, startedAt: null, rendererAt: null };
    if (!b) return none;
    for (const rec of [b, b.previous]) {
        if (!rec?.startedAt) continue;
        const s = Date.parse(rec.startedAt);
        if (!(s >= startMs - 3_000 && s <= startMs + 60_000)) continue;
        const r = Date.parse(rec.rendererAt ?? "");
        const renderer = Number.isFinite(r) && r >= s && r <= startMs + RENDERER_WINDOW_MS;
        return { main: true, renderer, startedAt: rec.startedAt, rendererAt: rec.rendererAt ?? null };
    }
    return none;
}
