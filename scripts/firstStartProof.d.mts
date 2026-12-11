export declare const RENDERER_WINDOW_MS: number;
export interface LaunchStamps {
    startedAt?: string | null;
    rendererAt?: string | null;
    previous?: { startedAt?: string | null; rendererAt?: string | null } | null;
}
export declare function launchProof(
    b: LaunchStamps | null,
    startMs: number
): { main: boolean; renderer: boolean; startedAt: string | null; rendererAt: string | null };
