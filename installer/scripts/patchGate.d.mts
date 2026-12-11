/** Types for patchGate.mjs, which the release script runs as plain JavaScript. */
export declare const BOX_WIDTH: number;
export declare function patchGate(results: Array<{ channel: string; code: number | null; }>): { block: boolean; blockReason: string; warnings: string[]; };
export declare function warningBox(text: string): string[];
