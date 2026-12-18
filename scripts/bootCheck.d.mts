export declare const RELAY_HOST: string;
export interface StubOptions { canned: string; sourceLang: string; negative?: boolean; }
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
export declare function translateVerdict(boot: Verdict, t: { status?: string; why?: string } | null | undefined): Verdict;
export declare function translateOptions(negative: boolean, nonce: string): StubOptions & {
    negative: boolean;
    ids: { user: string; channel: string; guild: string; author: string; messageBase: string };
    startMs: number; statusMs: number; settleMs: number; attempts: number; requestMs: number; renderMs: number;
};
