/** Types for discordUpdateEndpoint.mjs, so the installer's tests typecheck against it. */
export declare function routeRequest(pathAndQuery: string, mode: string): "hold" | "proxy";
export declare function startEndpoint(x: { hold: unknown; upstream?: string; log?: (line: string) => void; fetchImpl?: typeof fetch }): Promise<{
    url: string; requests: Array<{ at: string; method?: string; path: string; route: string; status: number | null; error?: string }>; mode: () => string; release: () => void; close: () => Promise<void>;
}>;
