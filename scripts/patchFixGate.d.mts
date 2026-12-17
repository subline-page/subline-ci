/** Types for patchFixGate.mjs, so the installer's tests typecheck against it. */

export interface LiteralChange { file: string; line: number; name: string; old: string; new: string; what?: string; target?: string }
export interface Judged { ok: boolean; problem: string | null; changes: LiteralChange[]; files?: string[] }
export interface ChangedPatch {
    plugin: string; index: number; subline?: boolean; base: any; head: any;
    find: { old: string; new: string } | null; matches: Array<{ j: number; old: string; new: string }>; features?: string[];
}

export function fileRule(path: string): "literals" | "rewrites" | "features" | null;
export function judgeFeatures(ts: any, base: string, head: string, changes: Array<{ file: string; name: string; old: string; new: string }>): string | null;
export function blankLiterals(ts: any, text: string, fileName: string): { printed: string; literals: Array<{ name: string; text: string; line: number }>; parseErrors: number };
export function upstreamArray(ts: any, sf: any): any;
export function judgeLiterals(ts: any, base: string, head: string, fileName: string): Judged;
export function judgeRewrites(ts: any, base: string, head: string): Judged;
export function constantText(ts: any, node: any): string | null;
export function diffGate(ts: any, repo: string, base: string, head: string): { ok: boolean; problems: string[]; changes: LiteralChange[]; upstreamFiles: string[] };
export function shape(v: unknown): unknown;
export function skeleton(patch: any): string;
export function comparePatches(basePlugins: any[], headPlugins: any[]): { ok: boolean; problems: string[]; changed: ChangedPatch[] };
export function patchOutput(patch: any, modules: Map<string, string>, options?: { hashKey?: (k: string) => string; pluginPath?: string }): Map<string, string>;
export function parses(code: string): boolean;
export function judgeStable(changed: any[], modules: Map<string, string>, hashKey: (k: string) => string): { ok: boolean; problems: string[]; results: Array<{ plugin: string; index: number; stable: "identical" | "differs" | "fixes-stable" | "broken" }> };
export function judgeParse(changed: any[], modules: Map<string, string>, hashKey: (k: string) => string, channel: string): { ok: boolean; problems: string[] };
export function bundleGate(options: { baseVencord: string; headVencord: string; bundles: Record<string, string>; upstreamFiles?: string[]; ts: any; log?: (m: string) => void }): Promise<{ ok: boolean; problems: string[]; changes: any[]; channels: Record<string, { build: number | null; modules: number; ok: boolean; failed: any[] }> }>;
