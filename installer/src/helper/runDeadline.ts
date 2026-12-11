/**
 * THE RUN DEADLINE (guard, 0.2.15): a helper run that never ends is a guard
 * that is dead for good. launchd does not start a second copy of a job that is
 * still running, so one call that never returns (a network read with no
 * answer, a child process that hangs) used to end self-repair on that Mac
 * until the next logout. Windows has the task's own 10 minute limit.
 *
 * So every helper run is ended after HELPER_RUN_DEADLINE_MS whatever it is
 * doing. The longest legitimate run is about 42 minutes (an app download is
 * capped at 20, its self-check at 1.5, three settles at 5 each, the restart
 * window at 4.5), so the deadline never cuts a run that would have finished.
 * Ending mid-write is safe: every write is staged and renamed (patch, bundle,
 * state), and the next run finishes or undoes what was half done.
 */

export const HELPER_RUN_DEADLINE_MS = 60 * 60_000;

export interface DeadlinePorts {
    setTimer(fn: () => void, ms: number): unknown;
    clearTimer(handle: unknown): void;
}

const realTimers: DeadlinePorts = {
    setTimer: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        // Never what keeps the process alive.
        (handle as { unref?: () => void }).unref?.();
        return handle;
    },
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/**
 * Call `onDeadline` once if the run is still going after `ms`. Returns the
 * cancel for a run that ended in time. `onDeadline` throwing is swallowed:
 * it is the last thing a stuck process does.
 */
export function armRunDeadline(onDeadline: () => void, ms: number = HELPER_RUN_DEADLINE_MS, ports: DeadlinePorts = realTimers): () => void {
    let done = false;
    const handle = ports.setTimer(() => {
        if (done) return;
        done = true;
        try {
            onDeadline();
        } catch {
            // Nothing more can be done from here.
        }
    }, ms);
    return () => {
        if (done) return;
        done = true;
        ports.clearTimer(handle);
    };
}
