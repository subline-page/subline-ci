/** Types for cwsPublish.mjs, so the installer's tests typecheck against it. */

export const CWS_SECRETS: string[];
export interface CwsResult { state: "waiting" | "submitted" | "failed"; why: string | null; itemState?: string | null; crxVersion?: string | null }
export function cwsPublish(o: {
    zip: string; version: string; item: string; env: Record<string, string | undefined>;
    fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void>; polls?: number;
}): Promise<CwsResult>;
export function cwsLine(r: CwsResult, version: string): string;
