/** Loose types for siteAutodeploy.mjs, so the installer's tests typecheck against it. */
export class DeployHeld extends Error { [k: string]: any }
export const MAX_FILE_BYTES: number;
export function isPageSlug(slug: string): boolean;
export function sourceSlug(path: string): string | null;
export function branchMayTouch(path: string): boolean;
export function parseRawDiff(text: string): any[];
export function checkBranch(entries: any[]): any;
export function mainOutsiders(paths: string[]): string[];
export function pubOutsiders(paths: string[], isGenerated: (p: string) => boolean): string[];
export function sourceSlugs(root: string): string[];
export function privacyHeld(siteDir: string, pubDir: string): any;
export function deployPages(root: string, siteDir: string, pubDir: string): any;
