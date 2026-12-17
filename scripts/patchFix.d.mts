/** Types for patchFix.mjs, so the installer's tests typecheck against it. */

export interface FailingRow { channel: string; build: number | null; plugin: string; find: string; why: string; features: string[] }
export interface FixGate { name: string; ok: boolean; detail: string }

export const CHANNELS: string[];
export function targetsFrom(dir: string, channels: string[], options?: { anyChannel?: boolean; canaryNew?: string[] | null }): string[];
export function failingRows(dir: string): { rows: FailingRow[]; builds: Record<string, number> };
export function earlyScope(rows: FailingRow[], builds?: Record<string, number>): "early" | null;
export function needVerdict(rows: FailingRow[], options?: { canary?: boolean }): 0 | 3 | 4;
export function reuseLiterals(ts: any, blankLiterals: any, liveText: string, mainText: string, fileName: string, finds: string[]): { text: string; changes: Array<{ surface: string | null; old: string; new: string }> };
export function reuseUpstream(ts: any, upstreamArray: any, liveText: string, mainText: string): { text: string; changed: boolean };
export function brief(rows: FailingRow[], options?: { bundleDir?: string; trusted?: string }): string;
export function claudeWhy(messages: unknown): string;
export function claudeRefused(messages: unknown): boolean;
export const REFUSED_RETRY_MS: number;
export const REFUSED_STEP: string;
export const FIX_TITLES: { live: string; main: string; "main-canary": string };
export function retryTargets(options: { failing?: string[]; runs?: Array<{ id: number | string; title: string; createdAt: string }>; refused?: Array<number | string>; started?: string[]; now?: number; compat?: boolean }): string[];
export function hotfixVersion(base: string, main: string, taken?: string[]): string;
export function hotfixNotes(version: string, gate: any): string;
export const SURFACES_FILE: string;
export function surfaceName(text: string): string;
export function surfaceNames(source: string): string[];
export function eventPayload(options: {
    kind: string; id: string; target: string; runUrl: string; version?: string | null; baseVersion?: string | null; branch?: string | null;
    commit?: string | null; reason?: string | null; diff?: any; bundle?: any; failing?: { rows: FailingRow[]; builds?: Record<string, number> } | null;
    track?: string | null; extraGates?: Array<FixGate & { channel?: string; build?: number }>; extraChanges?: any[]; names?: string[]; scope?: string | null;
}): { v: 1; kind: string; id: string; changes: any[]; gates: FixGate[]; builds: Record<string, number>; failing: FailingRow[]; [k: string]: unknown };
export const FEATURES_FILE: string;
export function literalText(ts: any, source: string): string | null;
export function findFeaturesUpdate(featuresText: string, changes: Array<{ old: string; new: string }>): { text: string; followed: Array<{ old: string; new: string }>; unknown: string[] };
export function findChanges(ts: any, judgeLiterals: (ts: any, base: string, head: string, fileName: string) => any, baseText: string, headText: string): Array<{ old: string; new: string }> | null;
