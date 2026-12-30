/** Types for firstStartRun.mjs, so the installer's tests typecheck against it. */
export interface RunState { id: number; status: string; attempt: number }
export function realFailure(verdict: any): boolean;
export function firstStart(io: {
    gate(): { ok: boolean; line: string };
    start(): unknown;
    find(): RunState | null;
    run(id: number): RunState;
    jobs(id: number): any[];
    verdict(id: number): any;
    rerun(id: number): unknown;
    sleep(ms: number): Promise<unknown>;
    now(): number;
}): Promise<{ code: 0 | 1 | 2; why: string; verdict: any }>;
