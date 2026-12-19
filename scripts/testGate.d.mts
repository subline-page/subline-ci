/** Types for testGate.mjs, so the installer's tests typecheck against it. */
export const RETRIES: number;
export const SUITES: Array<{ name: string; cwd: string; files: string[] }>;
export function testFile(name: string): string;
export function statuses(report: any): Map<string, string> | null;
export function failureMessages(report: any, names: string[]): string;
export function decideTests(r: { before: any; after: any; reruns?: any[] }): { ok: boolean; pipeline: boolean; why: string; newly: string[]; flaky: string[]; failingBefore: string[] };
export function filesOf(names: string[]): string[];
export function runGate(o: { oldDir: string; newDir: string; vitest: string; mainDir?: string | null; baseRef?: string | null; retries?: number; log?: (m: string) => void }): Promise<{
    ok: boolean; pipeline: boolean; why: string; blocking: string[]; flaky: string[]; excused: string[]; failingBefore: string[]; output: string;
}>;
export const RELEASE_INSTALLER_EXCLUDE: string[];
export const RELEASE_SUITES: Array<{ name: string; cwd: string; files: string[]; exclude: string[] }>;
export function decideRelease(r: { report: any; reruns?: any[] }): { ok: boolean; why: string; failing: string[]; flaky: string[] };
export function runReleaseGate(o: { dir: string; vitest: string; suites?: Array<{ name: string; cwd: string; files: string[]; exclude: string[] }>; retries?: number; log?: (m: string) => void }): Promise<{
    ok: boolean; why: string; failing: string[]; flaky: string[]; counts: Record<string, { tests: number; failed: number } | null>; output: string;
}>;
