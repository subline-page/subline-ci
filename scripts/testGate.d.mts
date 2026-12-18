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
