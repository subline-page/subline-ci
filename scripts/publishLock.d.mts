/** Types for publishLock.mjs, so the installer's tests typecheck against it. */
export const PUBLISH_WORKFLOWS: string[];
export const LOCK_STEP: string;
export type LockJob = { run: number; job: number; status: string; started_at: string | null; lock: { status: string; conclusion: string | null }; workflow?: string };
export function blockers(jobs: LockJob[], me: LockJob): LockJob[];
export function acquire(o: { list: () => Promise<LockJob[]>; meRun: number; maxMs?: number; everyMs?: number; settleMs?: number; maxPauseMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; log?: (m: string) => void }): Promise<{ ok: boolean; why: string | null; busy?: boolean }>;
