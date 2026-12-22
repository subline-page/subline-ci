/** Types for releaseGateFirstStart.mjs, so the installer's tests typecheck against it. */
export const WORKFLOW: string;
export const GATE_CASES: string[];
export function everyCase(v: any): boolean;
export function firstStartDecision(verdicts: Array<{ repo: string; run: number; at?: string; v: any }>, want: { installerTree: string; srcTree: string }): { ok: boolean; line: string };
export function isGateRun(v: any): boolean;
export const VERDICT_ARTIFACT: string;
export function newestVerdictArtifact(artifacts: any[] | undefined, run: any): { art: any; stale: boolean; attempt: number } | null;
export function ghApi(token: string): (path: string, repo: string, raw?: boolean) => any;
export function readRunVerdict(api: (path: string, repo: string, raw?: boolean) => any, repo: string, run: any, work: string): { at: string; v: any } | null;
