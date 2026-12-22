/** Types for firstStartRetry.mjs, so the installer's tests typecheck against it. */
export const MAX_RERUNS: number;
export function neverStarted(job: any): boolean;
export function retryDecision(input: { verdict: any; jobs: any[]; reruns?: number; max?: number }): { retry: boolean; starved: string[]; line: string };
export const FALLBACK_SUFFIX: string;
export function starvedCases(input: { jobs: any[]; os: string; cases: string[] }): string[];
