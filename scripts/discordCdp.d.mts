/** Types for discordCdp.mjs, so the installer's tests typecheck against it. */
export interface CdpTarget { type?: string; url?: string; webSocketDebuggerUrl?: string; }
export declare function cdpTargets(port: number): Promise<CdpTarget[]>;
export declare function pickMainWindow(targets: CdpTarget[] | null | undefined): CdpTarget | null;
export declare function cdpSend(wsUrl: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
export declare function cdpEvaluate(wsUrl: string, expression: string): Promise<any>;
export declare function cdpBrowserClose(port: number): Promise<boolean>;
