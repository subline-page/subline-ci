/** Types for compatRepair.mjs, so the installer's tests typecheck against it. */
export const REPAIR_TRIES: number;
export const PIN_FILE: string;
export const REPAIR_FILES: string[];
export function isRepairFile(file: string): boolean;
export function foreignFiles(files: string[]): string[];
export function decide(o: { ok: boolean; nothing?: string; kind?: string; why?: string; attempt?: number }): { outcome: "passed" | "nothing" | "retry" | "human" | "pipeline"; why: string };
export interface FailingPatch { channel: string; plugin: string; find: string; why: string }
export function patchVerdict(base: Record<string, any>, head: Record<string, any>): { own: FailingPatch[]; shared: FailingPatch[] };
export function repairBrief(o: { context: any; rows: any[]; refusal: string; trusted: string; bundles: string; attempt: number }): string;
export function repairRefusal(o?: Record<string, any>): string;
export function repairPatch(repo: string, base: string): string;
export function applyPatch(repo: string, patch: string): void;
export function mainAdaptation(repo: string, mainRef: string, commit: string): string;
