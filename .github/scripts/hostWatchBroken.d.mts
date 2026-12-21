/** Types for hostWatchBroken.mjs, so the installer's tests typecheck against it. */
export declare const REPEATS: number;
export declare const STEP: string;
export declare function brokenEvent(failedBefore: Array<boolean | null>, now: number, runUrl: string | undefined, history?: boolean): Record<string, any>;
