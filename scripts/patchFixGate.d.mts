/** Types for patchFixGate.mjs, so the installer's tests typecheck against it. */

export interface LiteralChange { file: string; line: number; name: string; old: string; new: string }
export interface ChangedPatch {
    plugin: string; index: number; subline: boolean; base: any; head: any;
    find: { old: string; new: string } | null; matches: Array<{ j: number; old: string; new: string }>; other: boolean; features: string[];
}
export interface Shipped { plugins: Array<{ name: string; subline?: boolean; patches?: any[] }>; active: Set<string>; hashKey?: (k: string) => string }
export interface Refusal { gate: string; channel: string | null; detail: string }
export interface ChannelJudged {
    code: { ok: boolean; broken: string[]; allowed: number; differing: string[]; refused: Array<{ id: string; patches: string[]; at: number; base: string; head: string }> };
    parse: { ok: boolean; unparsable: string[] };
    problems: string[];
}

export const SUBLINE_DIR: string;
export const REWRITES_FILE: string;
export function fileRule(path: string): "plugin" | "rewrites" | "features" | null;
export function parseErrors(ts: any, text: string, fileName: string): number;
export function blankLiterals(ts: any, text: string, fileName: string): { printed: string; literals: Array<{ name: string; text: string; line: number }>; parseErrors: number };
export function judgeLiterals(ts: any, base: string, head: string, fileName: string): { ok: boolean; sameShape: boolean; problem: string | null; changes: LiteralChange[] };
export function upstreamArray(ts: any, sf: any): any;
export function diffGate(ts: any, repo: string, base: string, head: string): { ok: boolean; problems: string[]; changes: LiteralChange[]; files: string[]; refusal?: Refusal };
export function judgeFeatures(ts: any, base: string, head: string, finds: Array<{ old: string; new: string }>): string | null;
export function shape(v: unknown): unknown;
export function skeleton(patch: any): string;
export function judgeScope(base: Shipped, head: Shipped): { ok: boolean; problems: string[] };
export function pairPatches(basePlugins: any[], headPlugins: any[]): ChangedPatch[];
export function patchOutput(patch: any, modules: Map<string, string>, options?: { hashKey?: (k: string) => string; pluginPath?: string }): Map<string, string>;
export function patchAll(plugins: any[], active: Set<string>, modules: Map<string, string>, hashKey?: (k: string) => string): { code: Map<string, string>; touched: Map<string, Set<string>> };
export function brokenPatches(plugins: any[], active: Set<string>, modules: Map<string, string>, hashKey?: (k: string) => string): Set<string>;
export function parses(code: string): boolean;
export function firstDifference(a: string, b: string, context?: number): { at: number; base: string; head: string };
export function judgeChannel(options: { base: Shipped; head: Shipped; modules: Map<string, string>; channel: string }): ChannelJudged;
export function builtSourceDiff(baseVencord: string, headVencord: string, upstreamFiles?: string[]): { ok: boolean; differing: string[]; refused: string[]; problems: string[] };
export function upstreamTargets(vencordDir: string): Promise<string[]>;
export function bundleGate(options: { baseVencord: string; headVencord: string; bundles: Record<string, string>; ts: any; upstreamFiles?: string[] | null; log?: (m: string) => void }): Promise<{
    ok: boolean; problems: string[]; refusal: Refusal | null; scope: { ok: boolean; problems: string[] }; built: { ok: boolean; refused: string[] };
    changes: any[]; channels: Record<string, { build: number | null; modules: number; ok: boolean; failed: any[]; code: ChannelJudged["code"]; parse: ChannelJudged["parse"] }>;
}>;
export function refusalOf(r: { scope?: { ok: boolean; problems: string[] } | null; built?: { ok: boolean; problems: string[] } | null; channels?: Record<string, any>; problems?: string[] }): Refusal;
export function judgeSubline(base: Shipped, head: Shipped, baseSources?: Map<string, string> | null, headSources?: Map<string, string> | null): { ok: boolean; problems: string[] };
export function judgeCompatChannel(options: { base: Shipped; head: Shipped; modules: Map<string, string>; channel: string }): {
    subline: { ok: boolean; moved: Array<{ key: string; was: string; now: string; same: boolean }> };
    parse: { ok: boolean; unparsable: string[] };
    problems: string[];
};
export function compatGate(options: { baseVencord: string; headVencord: string; bundles: Record<string, string>; ts: any; log?: (m: string) => void }): Promise<{
    ok: boolean; problems: string[]; refusal: { gate: string; channel: string | null; detail: string } | null;
    subline: { ok: boolean; problems: string[] }; channels: Record<string, any>;
}>;
