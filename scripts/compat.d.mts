/** Types for compat.mjs, so the installer's tests typecheck against it. */

export interface BootRow { target: string; channel: string; verdict: "pass" | "fail" | "inconclusive"; why?: string; build: number | null; version: string | null }
export interface BootAlarm extends BootRow { kind: "fail" | "unsure"; id: string }
export interface BootState { v: 1; keys: Record<string, { verdict: string; build: number | null; version: string | null; day: string; streak: number; alarmed: string | null }> }

export function parseVersion(v: string): number[] | null;
export function cmpVersion(a: string, b: string): number;
export function newestTag(tags: unknown): { tag: string; version: string; commit: string } | null;
export function renderPin(text: string, pin: { commit: string; version: string }): { old: string; text: string };
export const BUMP_FILES: string[];
export function bumpTexts(texts: Record<string, string>, version: string): Record<string, string>;
export function bootDecide(prev: BootState | null, results: BootRow[], day: string): { state: BootState; alarms: BootAlarm[] };
export function bootRow(report: any): BootRow;
export function bootEvent(alarms: BootAlarm[], kind: "fail" | "unsure", runUrl: string, compatStarted: boolean): any;
export function releaseGateProblems(o: { feed: any; version: string; buildId: string; addonManifest: any; vencordJs: string | null }): string[];
export function compatNotes(version: string, from: string, to: string): string;
export function failingTests(report: any): string[] | null;
export function testDiff(base: any, head: any): { ok: boolean; added: string[]; shared: string[] };
export const CONTAINS: Set<string>;
export interface UrgentFix { sha: string; title?: string; why?: string; isNew?: boolean }
export function urgentPlan(urgent: UrgentFix[], tag: string, liveCommit: string, has: (sha: string, ref: string) => Promise<boolean>): Promise<{ kind: "none" | "main" | "tag"; ref?: string; due: string[] }>;
export function urgentEvent(urgent: UrgentFix[], runUrl: string, candidate?: string | null): Record<string, any> | null;
export function nextPatch(v: string): string;
export const PUBLIC_REPO: string;
export interface PreparedIo {
    branch(name: string): Promise<boolean>;
    released(tag: string): Promise<boolean>;
    pin(ref: string): Promise<string | null>;
    has(sha: string, ref: string): Promise<boolean>;
}
export interface Prepared { state: "free" | "prepared" | "prepared-lacks" | "prepared-unread"; next: string; branch: string; why?: string; pin?: { commit: string; version: string }; lacking?: string[]; tagged?: string[] }
export function preparedRelease(o: { live: string; urgent: UrgentFix[]; tag: string; io: PreparedIo; basePin?: string | null }): Promise<Prepared>;
export function preparedText(r: Prepared, tag: string, urgent?: UrgentFix[]): string;
export declare const FIT_BLOCK_START: string;
export declare function sha256(text: string): string;
export interface UpstreamFix { file: string; what: string; from: string; to: string; }
export interface FitProof { file: string; what: string; sha256: string; }
export declare function fitRewrites(fixes: UpstreamFix[], mainFixes: UpstreamFix[] | null | undefined, read: (file: string) => string | null): {
    has: FitProof[];
    rows: Array<{ file: string; what: string; skip: boolean; why: string }>;
};
export declare function fitBlock(has: FitProof[]): string;
export declare function splitFitBlock(text: string): { own: string; block: string };
