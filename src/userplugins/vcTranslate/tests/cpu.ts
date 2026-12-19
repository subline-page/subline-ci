/**
 * CPU-time bounds that a loaded machine does not turn red (2026-12-19).
 *
 * One wall-clock reading around a call counts the time the test waited for a
 * core; in a full parallel run (the release builds while it tests) that is
 * several times the work. Here the bound is on the LEAST CPU time of a few
 * runs, in this test process only (vitest runs each file in its own process):
 * waiting is not CPU time, and the least of several runs drops one a GC hit.
 * The relay has the same helper (relay/test/cpu.ts).
 */

/** The least CPU milliseconds (user + system) of `runs` calls of `fn`, and its last result. */
export function leastCpuMs<T>(fn: () => T, runs = 3): { ms: number; out: T } {
    let ms = Infinity;
    let out!: T;
    for (let i = 0; i < runs; i++) {
        const start = process.cpuUsage();
        out = fn();
        const used = process.cpuUsage(start);
        ms = Math.min(ms, (used.user + used.system) / 1000);
    }
    return { ms, out };
}
