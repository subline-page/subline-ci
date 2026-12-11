/** Types for patchCheckReport.mjs, so the installer's and the relay's tests typecheck against it. */

export const CHANNELS: string[];
export const ISSUE_TITLE: string;
export const MAX_BRANCHES: number;
export const MAX_SENT_ROWS: number;
export const NO_CODE_SHA: string;

export interface FailingPatch { plugin: string; find: string; why: string; features: string[]; }

export interface ChannelResult {
    channel: string;
    state: "pass" | "fail" | "error";
    failing: FailingPatch[];
    error: string;
    checked: number;
    build: number | null;
}

export interface BranchResults { branch: string; sha: string; version?: string; results: ChannelResult[]; }
export interface Branch { name: string; sha: string; version?: string; }

export interface RelayResult {
    branch: string; channel: string; state: "pass" | "fail" | "error"; build: number | null; checked: number;
    failing: FailingPatch[]; more?: number;
}
export interface RelayPayload {
    v: 1; runId: number; attempt: number; event: string; dispatchId: string; finishedAt: string;
    branches: Array<{ name: string; sha: string; version?: string; }>;
    results: RelayResult[];
}

export function parseChannels(text: string): string[] | null;
export function readBranches(dir: string): Branch[];
export function liveLine(feedText: string, git: (args: string[]) => string): { line: string; why: string; };
export function channelResult(dir: string, channel: string): ChannelResult;
export function branchResults(dir: string, branches: Branch[], channels: string[]): BranchResults[];
export function renderReport(branches: BranchResults[], options?: { runUrl?: string; date?: string; seen?: string | null; }): { failed: boolean; state: "clean" | "known" | "new"; markdown: string; };
export function relayPayload(branches: BranchResults[], run: { runId: number; attempt: number; event: string; dispatchId: string; finishedAt: string; }): RelayPayload;
export function checkRelayAnswer(text: string): { ok: boolean; message: string; };
export function currentKeys(branches: BranchResults[]): Record<string, string[]>;
export function signatureOf(keys: Record<string, string[]>): string;
export function parseSignature(text: string | null | undefined): Record<string, string[]> | null;
export function verdict(branches: BranchResults[], seen: string | null | undefined): { state: "clean" | "known" | "new"; keys: Record<string, string[]>; prev: Record<string, string[]>; carried: string[]; };
export function newGroups(v: { keys: Record<string, string[]>; prev: Record<string, string[]> }): string[];
export function failingGroups(v: { keys: Record<string, string[]> }): string[];
