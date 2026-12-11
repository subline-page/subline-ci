import { describe, expect, it } from "vitest";

import { authUrl, CWS_ITEM, cwsSetup } from "../../scripts/cwsSetup.mjs";

const SECRET = "client-secret-xyz", REFRESH = "1//refresh-abc", ACCESS = "ya29.access";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function world(storeStatus = 200, exchange: unknown = { refresh_token: REFRESH, access_token: "first" }) {
    const set: [string, string][] = [];
    const lines: string[] = [];
    const calls: string[] = [];
    let opened = "";
    const answers = ["pub-123", "client.apps.googleusercontent.com", SECRET];
    const fetchFn = (async (url: string, init?: RequestInit) => {
        calls.push(url);
        if (url === "https://oauth2.googleapis.com/token") {
            const body = new URLSearchParams(String(init?.body));
            if (body.get("grant_type") === "authorization_code") {
                expect(body.get("code")).toBe("the-code");
                expect(body.get("redirect_uri")).toBe("http://127.0.0.1:5555");
                expect(body.get("code_verifier")).toBeTruthy();
                return json(200, exchange);
            }
            expect(body.get("refresh_token")).toBe(REFRESH);
            return json(200, { access_token: ACCESS });
        }
        expect(url).toBe(`https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/${CWS_ITEM}:fetchStatus`);
        expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${ACCESS}`);
        return json(storeStatus, storeStatus === 200 ? { itemId: CWS_ITEM } : { error: { message: "The caller does not have permission" } });
    }) as typeof fetch;
    const o = {
        ask: async () => answers.shift() ?? "",
        startCallback: async () => ({ redirect: "http://127.0.0.1:5555", code: Promise.resolve("the-code") }),
        openUrl: (u: string) => { opened = u; },
        setSecret: (n: string, v: string) => { set.push([n, v]); return null; },
        ghReady: () => null,
        log: (...l: string[]) => { lines.push(...l); },
        fetchFn
    };
    return { o, set, lines, calls, opened: () => opened };
}

describe("cwsSetup: the one-time Chrome Web Store keys", () => {
    it("proves the keys with the store, then sets exactly the four secrets, and never prints one", async () => {
        const w = world();
        expect(await cwsSetup(w.o)).toBe(0);
        expect(w.set).toEqual([["CWS_PUBLISHER_ID", "pub-123"], ["CWS_CLIENT_ID", "client.apps.googleusercontent.com"], ["CWS_CLIENT_SECRET", SECRET], ["CWS_REFRESH_TOKEN", REFRESH]]);
        const out = w.lines.join("\n");
        for (const s of [SECRET, REFRESH, ACCESS]) expect(out).not.toContain(s);
        expect(out).toContain("PASS");
        expect(w.opened()).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A5555");
    });

    it("sets nothing when the store refuses the keys", async () => {
        const w = world(403);
        expect(await cwsSetup(w.o)).toBe(1);
        expect(w.set).toEqual([]);
        expect(w.lines.join("\n")).toMatch(/FAIL: the store did not accept the keys \(store status: HTTP 403 The caller does not have permission\)/);
    });

    it("sets nothing when Google gives no refresh token", async () => {
        const w = world(200, { access_token: "only" });
        expect(await cwsSetup(w.o)).toBe(1);
        expect(w.set).toEqual([]);
        expect(w.calls.some(c => c.includes("chromewebstore"))).toBe(false);
    });

    it("stops before asking anything when gh cannot reach the repo", async () => {
        const w = world();
        let asked = false;
        expect(await cwsSetup({ ...w.o, ghReady: () => "gh cannot reach it", ask: async () => { asked = true; return "x"; } })).toBe(1);
        expect(asked).toBe(false);
        expect(w.set).toEqual([]);
    });

    it("asks Google for an offline token with the store scope only", () => {
        const u = new URL(authUrl("cid", "http://127.0.0.1:9", "st", "ch"));
        expect(u.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/chromewebstore");
        expect(u.searchParams.get("access_type")).toBe("offline");
        expect(u.searchParams.get("prompt")).toBe("consent");
        expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    });
});
