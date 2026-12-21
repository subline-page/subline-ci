export declare const RENDERER_WINDOW_MS: number;
export interface LaunchRecordStamps {
    startedAt?: string | null;
    rendererAt?: string | null;
    pid?: number | null;
    exe?: string | null;
}
export interface LaunchStamps extends LaunchRecordStamps {
    previous?: LaunchRecordStamps | null;
}
export declare function launchProof(
    b: LaunchStamps | null,
    startMs: number,
    pid?: number | null
): { main: boolean; renderer: boolean; startedAt: string | null; rendererAt: string | null; tie: "pid" | "time" | null; exe: string | null };
