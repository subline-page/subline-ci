/** Types for releasePublish.mjs, so the installer's tests typecheck against it. */
export const APP_INPUTS: string[];
export const NOT_APP_INPUTS: string[];
export const APP_PACKAGE_JSON: string;
export const APP_NOTICE: string;
export function isAppInput(path: string): boolean;
export function packageJsonDiffers(before: string | null, after: string | null): boolean;
export function readConst(source: string | null, name: string): string | null;
export function appInputsVerdict(o: { changed: string[]; pkg: { before: string | null; after: string | null }; notice: string | null; appVersion: string }): { ok: boolean; inputs: string[]; problems: string[] };
export function liveOf(feed: any): { version: string | null; build: string | null; appVersion: string | null };
export type Preflight = { kind: "go" | "already" | "stop"; why: string | null; version: string | null; build: string | null; base: string | null; appVersion: string | null };
export function preflightVerdict(o: {
    onMain: boolean; stamp: { version: string; buildId: string } | null; stampCurrent: boolean;
    feed: any; latest: string; wanted?: string | null; notes: boolean;
}): Preflight;
export function liveRecheck(o: { feed: any; latest: string; version: string; build: string; base: string }): { kind: "go" | "stop"; why: string | null };
