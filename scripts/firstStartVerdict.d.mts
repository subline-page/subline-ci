/** Types for firstStartVerdict.mjs, so the installer's tests typecheck against it. */
export declare const RANK: string[];
export declare function systemResult(x: { asked: string[]; cases: Record<string, any>; reading: any }): { result: string; byCase: Record<string, string>; reading: string; uncovered: string[]; otherUpdate: boolean };
export declare function combine(x: { env: Record<string, string | undefined>; read: (name: string, file: string) => any }): Record<string, any>;
