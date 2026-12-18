export declare const RELAY_HOST: string;
export interface StubOptions { canned: string; sourceLang: string; negative?: boolean; real?: boolean; }
export declare const RELAY_TRANSLATE_URL: string;
export declare const RELAY_TIMEOUT_MS: number;
export type RelayProblem = "no-credential" | "unreachable" | "timeout" | "rate" | "cap" | "refused" | "relay" | "wrong" | "not-called";
export type RelayCall = { ok: true; status: number; body: any; ms: number } | { ok: false; kind: RelayProblem; status?: number; error?: string; ms: number };
export declare function realRelayTranslate(o: { reqJson: string; credential: string; install: string; clientVersion: string; fetchImpl?: typeof fetch | ((...a: any[]) => Promise<any>); timeoutMs?: number; url?: string }): Promise<RelayCall>;
export declare const MEANING_WORDS: Record<string, RegExp>;
export declare function judgeRelayAnswer(body: unknown, messageId: string, sourceText: string, targetLang?: string): { ok: true; text: string; lang: string | null } | { ok: false; kind: "wrong"; error: string };
/** The real relay's outcome for the test message, as main() keeps it. */
export interface RelayOutcome { ok: boolean; kind?: RelayProblem; required?: boolean; text?: string; error?: string | null; status?: number | null; ms?: number; lang?: string | null; }
export declare function relayDefect(r: RelayOutcome | null | undefined): string;
export interface StubCall { method: string; at: number; ids?: string[]; targetLang?: string | null; mode?: string | null; engine?: string; }
export interface StubTransport {
    [method: string]: (...args: any[]) => Promise<any>;
    translateBatch(engine: string, apiKey: string, reqJson: string, model?: string, debug?: boolean, install?: string): Promise<any>;
    relayStatus(code?: string, install?: string, options?: unknown): Promise<any>;
}
export declare function makeStubTransport(o: StubOptions): { transport: StubTransport; log: StubCall[] };
export declare function stubInstallSource(opts: StubOptions): string;
export interface Verdict { verdict: "pass" | "fail" | "inconclusive"; why: string; }
export interface RunState { rendered: boolean; vencord?: boolean; subline?: boolean; }
export declare function bootVerdict(control: RunState, withAddon: RunState): Verdict;
export declare function translateVerdict(boot: Verdict, t: { status?: string; why?: string } | null | undefined, relay?: RelayOutcome | null): Verdict;
export declare function translateOptions(negative: boolean, nonce: string, real?: boolean): StubOptions & {
    negative: boolean;
    real: boolean;
    ids: { user: string; channel: string; guild: string; author: string; messageBase: string };
    startMs: number; statusMs: number; settleMs: number; attempts: number; requestMs: number; renderMs: number;
};
