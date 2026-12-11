/** Types for vencordWatch.mjs, so the installer's tests typecheck against it. */

export interface FileDiff { file: string; status?: string; additions?: number; deletions?: number; patch: string | null; }
export interface WatchCommit { sha: string; title: string; date: string; files: string[]; message?: string; diffs?: FileDiff[]; }
export interface ShippedCommit { sha: string; title: string; date: string; files: string[]; }
export interface Verdict { urgent: boolean; why: string; }
export interface WatchRecord { verdicts: Record<string, Verdict>; failures: Record<string, number>; mailed: Set<string>; }
export interface UrgentCommit { sha: string; title: string; why: string; isNew: boolean; }
export const ISSUE_TITLE: string;
export const JUDGE_TRIES: number;
export const MAX_JUDGE: number;
export const BUILT_KINDS: string[];
export function pluginTarget(entry: string): string | null;
export function targetInKind(target: string | null, kind: string): boolean;
export function shipCheck(path: unknown): { shipped: boolean; why: string };
export function isShippedFile(path: unknown): boolean;
export function shippedCommits(commits: WatchCommit[]): ShippedCommit[];
export function seenShas(text: string | null | undefined): Set<string>;
export function plain(text: unknown, max?: number): string;
export function readRecord(body: string | null | undefined): WatchRecord;
export function writeRecord(record: WatchRecord): string;
export function toJudge(shipped: ShippedCommit[], record: WatchRecord, max?: number): string[];
export function parseVerdicts(raw: unknown, asked: string[]): Map<string, Verdict>;
export function decide(o: { shipped: ShippedCommit[]; record: WatchRecord; asked?: string[]; verdicts?: Map<string, Verdict> }): { record: WatchRecord; urgent: UrgentCommit[]; giveUp: ShippedCommit[]; outcome: "clean" | "changed" | "notify" };
export const EXIT: { clean: 0; changed: 3; notify: 4; };
export function giveUpEvent(giveUp: ShippedCommit[]): { id: string; reason: string } | null;
export function report(pin: { commit: string; version: string; }, upstreamHead: string, shipped: ShippedCommit[], record: WatchRecord, seen?: Set<string>): string;
export function replayReport(commits: WatchCommit[], verdicts: Map<string, Verdict>): string;
export function commitsText(commits: WatchCommit[]): string;
export function judgeBrief(commits: WatchCommit[], pin: { commit: string; version: string; }): string;
