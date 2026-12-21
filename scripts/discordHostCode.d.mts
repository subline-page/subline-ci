/** Types for discordHostCode.mjs, so the installer's tests typecheck against it. */
export declare const PATH_IDS: string[];
export declare const ANSWER_SCHEMA: Record<string, any>;
export declare function tarReader(h: { onEntry: (name: string, size: number, type: string) => void; onData: (chunk: Buffer) => void; onEnd: () => void }): (chunk: Buffer) => void;
export declare function readAsar(buf: Buffer): Array<{ path: string; data: Buffer | null }>;
export declare function printableStrings(buf: Buffer, min?: number, max?: number): string[];
export declare function keepKind(name: string, size: number): "asar" | "native" | "text" | null;
export declare function fileChanges(oldText: string, newText: string): string[];
export declare function hostBrief(x: { channel: string; os: string; oldV: string; newV: string; code: string; cases: string[]; sizes: { host: number; core: number }; notes?: string[] }): string;
export declare function decideReading(raw: unknown): Record<string, any>;
