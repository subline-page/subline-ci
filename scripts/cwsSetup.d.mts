export const CWS_REPO: string;
export const CWS_ITEM: string;
export const CWS_SCOPE: string;
export function authUrl(clientId: string, redirect: string, state: string, challenge: string): string;
export function proveKeys(o: { publisherId: string; clientId: string; clientSecret: string; refreshToken: string; fetchFn?: typeof fetch }): Promise<{ ok: boolean; why: string | null }>;
export function cwsSetup(o: {
    ask: (q: string, hidden: boolean) => Promise<string>;
    startCallback: (state: string) => Promise<{ redirect: string; code: Promise<string> }>;
    openUrl: (url: string) => void;
    setSecret: (name: string, value: string) => string | null;
    ghReady: () => string | null;
    log: (...lines: string[]) => void;
    fetchFn?: typeof fetch;
}): Promise<number>;
export function startCallback(state: string): Promise<{ redirect: string; code: Promise<string> }>;
