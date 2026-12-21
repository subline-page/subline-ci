/** Types for releaseGateFirstStart.mjs, so the installer's tests typecheck against it. */
export const WORKFLOW: string;
export const GATE_CASES: string[];
export function everyCase(v: any): boolean;
export function firstStartDecision(verdicts: Array<{ repo: string; run: number; at?: string; v: any }>, want: { installerTree: string; srcTree: string }): { ok: boolean; line: string };
export function isGateRun(v: any): boolean;
