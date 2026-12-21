/** Types for firstStartCases.mjs, so the installer's tests typecheck against it. */
export declare const CASES: string[];
export declare const HARNESS_FORMAT: number;
export interface CaseExit { how: string | null; quitProof: boolean | null; }
export declare function caseResult(x: { updated: boolean; main: boolean; renderer: boolean; recordHost?: string | null; firstVersion?: string | null; expectNew?: string | null; up: boolean; sealsValid?: boolean | null; exit?: CaseExit | null }): "PASS" | "FAIL" | "NO-UPDATE" | "OTHER-HOST" | "PATH-NOT-RUN" | "SETUP-FAILED";
export declare function splitWinArgs(text: string | null | undefined): string[];
export declare function guardResult(wiped: { valid?: boolean; ok?: boolean } | null, fresh: { valid?: boolean; ok?: boolean } | null): "PASS" | "FAIL" | "SETUP-FAILED";
