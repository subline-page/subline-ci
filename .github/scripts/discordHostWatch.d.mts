/** Types for discordHostWatch.mjs, so the installer's tests typecheck against it. */
export declare const CHANNELS: string[];
export declare const CASES: string[];
export declare const MAX_ATTEMPTS: number;
export declare const RUNNING_MAX_MS: number;
export declare function cmp(a: string, b: string): number;
export declare function hostsOf(manifest: any): { latest: string; old: string | null };
export declare function titleOf(key: string): string;
export declare function keyOf(channel: string, os: string, host: string, liveVersion: string): string;
export declare function outcomeOf(names: string[]): "pass" | "fail" | "unsure" | null;
export declare function hostStatus(key: string, runs: Array<Record<string, any>>, outcomes: Map<number, string | null>, now?: number): Record<string, any>;
export declare function inputsFor(h: Record<string, any>, codeRef: string, harnessRef: string): Record<string, string>;
export declare function gaveUpEvent(h: Record<string, any>, status: Record<string, any>, runUrl: string): Record<string, any>;
export declare const RELEASE_TITLE: RegExp;
export declare function releaseRunActive(runs: Array<Record<string, any>>, now?: number): Record<string, any> | null;
