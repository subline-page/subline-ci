import { beforeEach, describe, expect, it, vi } from "vitest";

import { codeFromLocation, DISCORD_CLIENT_ID, LINK_REDIRECT_URI, openLinkWindow, silentLinkAttempt, SILENT_LINK_TIMEOUT_MS, trySilentLink } from "../link";
import ErrorBoundary from "./stubs/components-errorboundary";
import { __resetWebpackCommon, __stubRest, closedModals, OAuth2AuthorizeModal, openedModals, restCalls } from "./stubs/webpack-common";

beforeEach(() => __resetWebpackCommon());

/** Render the opened modal the way Discord would: the guard, and the Authorize window inside it. */
function rendered(onClose: () => void = () => { }): { guard: any; window: any; } {
    const guard = openedModals[openedModals.length - 1]!({ transitionState: 1, onClose });
    expect(guard.type).toBe(ErrorBoundary);
    const window = guard.children[0];
    expect(window.type).toBe(OAuth2AuthorizeModal);
    return { guard, window };
}

/** Render the Authorize window the way Discord would, and return its props. */
function windowProps(): any {
    return rendered().window.props;
}

describe("the Authorize window", () => {
    it("opens Discord's own window exactly as ReviewDB does: identify only, a code, the relay callback, no permissions", () => {
        expect(openLinkWindow({ onCode: () => { }, onNoCode: () => { } })).toBe(true);
        const p = windowProps();
        expect(p.scopes).toEqual(["identify"]);
        expect(p.responseType).toBe("code");
        expect(p.redirectUri).toBe("https://relay.subline.page/v1/link/callback");
        expect(p.redirectUri).toBe(LINK_REDIRECT_URI);
        expect(p.permissions).toBe(0n);
        expect(p.clientId).toBe("1559269900269260991");
        expect(p.clientId).toBe(DISCORD_CLIENT_ID);
        expect(p.cancelCompletesFlow).toBe(false);
        expect(typeof p.onClose).toBe("function");
    });

    it("hands the code from response.location to onCode", () => {
        const onCode = vi.fn();
        const onNoCode = vi.fn();
        openLinkWindow({ onCode, onNoCode });
        windowProps().callback({ location: `${LINK_REDIRECT_URI}?code=AbC123xyz&state=s` });
        expect(onCode).toHaveBeenCalledWith("AbC123xyz");
        expect(onNoCode).not.toHaveBeenCalled();
    });

    it("an answer with no usable code is onNoCode, never a request", () => {
        const onCode = vi.fn();
        const onNoCode = vi.fn();
        openLinkWindow({ onCode, onNoCode });
        const p = windowProps();
        p.callback(undefined);
        p.callback({ location: "not a url" });
        p.callback({ location: `${LINK_REDIRECT_URI}?error=server_error` });
        expect(onCode).not.toHaveBeenCalled();
        expect(onNoCode).toHaveBeenCalledTimes(3);
    });

    it("Cancel says nothing: Discord calls back with canceled, or with error=access_denied", () => {
        // Discord (2026-10) calls the callback on Cancel too, then closes the
        // window. The owner saw "Discord could not confirm your account" on Cancel.
        const onCode = vi.fn();
        const onNoCode = vi.fn();
        openLinkWindow({ onCode, onNoCode });
        const p = windowProps();
        p.callback({ canceled: true, location: `${LINK_REDIRECT_URI}?error=access_denied` });
        p.callback({ canceled: true });
        p.callback({ location: `${LINK_REDIRECT_URI}?error=access_denied&error_description=The+resource+owner+denied` });
        expect(onCode).not.toHaveBeenCalled();
        expect(onNoCode).not.toHaveBeenCalled();
    });

    it("never throws out of the callback, and says false when the window cannot open", async () => {
        openLinkWindow({ onCode: () => { throw new Error("boom"); }, onNoCode: () => { } });
        expect(() => windowProps().callback({ location: `${LINK_REDIRECT_URI}?code=x` })).not.toThrow();
        const common = await import("./stubs/webpack-common");
        const spy = vi.spyOn(common, "openModal").mockImplementation(() => { throw new Error("no modal"); });
        try {
            expect(openLinkWindow({ onCode: () => { }, onNoCode: () => { } })).toBe(false);
        } finally {
            spy.mockRestore();
        }
    });
});

describe("when Vencord cannot find Discord's Authorize window", () => {
    it("says false and opens nothing, instead of an empty window", async () => {
        const { __stubOAuthModalMissing } = await import("./stubs/webpack-common");
        __stubOAuthModalMissing();
        expect(openLinkWindow({ onCode: () => { }, onNoCode: () => { } })).toBe(false);
        expect(openedModals).toHaveLength(0);
    });

    it("opens as before when the window is found", () => {
        expect(openLinkWindow({ onCode: () => { }, onNoCode: () => { } })).toBe(true);
        expect(openedModals).toHaveLength(1);
    });
});

describe("codeFromLocation", () => {
    it("takes the code only from the relay's own callback", () => {
        expect(codeFromLocation(`${LINK_REDIRECT_URI}?code=abc`)).toBe("abc");
        expect(codeFromLocation("https://evil.example/v1/link/callback?code=abc")).toBeNull();
        expect(codeFromLocation("https://relay.subline.page/other?code=abc")).toBeNull();
        expect(codeFromLocation(`${LINK_REDIRECT_URI}?code=`)).toBeNull();
        expect(codeFromLocation(`${LINK_REDIRECT_URI}?code=${"a".repeat(600)}`)).toBeNull();
        expect(codeFromLocation(`${LINK_REDIRECT_URI}?code=a%20b`)).toBeNull();
        expect(codeFromLocation(42)).toBeNull();
    });
});

describe("closing the Authorize window", () => {
    it("every close runs Discord's own onClose, then onClosed (Cancel, the X, Escape, after Authorize)", () => {
        const onClosed = vi.fn();
        openLinkWindow({ onCode: () => { }, onNoCode: () => { }, onClosed });
        const discordClose = vi.fn();
        rendered(discordClose).window.props.onClose();
        expect(discordClose).toHaveBeenCalledTimes(1);
        expect(onClosed).toHaveBeenCalledTimes(1);
    });

    it("an onClosed that throws never stops the window closing", () => {
        openLinkWindow({ onCode: () => { }, onNoCode: () => { }, onClosed: () => { throw new Error("boom"); } });
        const discordClose = vi.fn();
        expect(() => rendered(discordClose).window.props.onClose()).not.toThrow();
        expect(discordClose).toHaveBeenCalledTimes(1);
    });
});

describe("a crash inside the Authorize window", () => {
    it("is caught by an ErrorBoundary around it: the window closes and onCrash hears the error and where", () => {
        const onCrash = vi.fn();
        expect(openLinkWindow({ onCode: () => { }, onNoCode: () => { }, onCrash })).toBe(true);
        const { guard } = rendered();
        // Nothing is drawn in its place: the window is simply gone.
        expect(guard.props.noop).toBe(true);
        const error = new Error("Discord's window broke");
        expect(() => guard.props.onError({ error, errorInfo: { componentStack: "\n    at OAuth2Authorize" } })).not.toThrow();
        expect(closedModals).toEqual(["modal-1"]);
        expect(onCrash).toHaveBeenCalledWith(error, "\n    at OAuth2Authorize");
    });

    it("an onCrash that throws is swallowed: the guard never throws back into React", () => {
        openLinkWindow({ onCode: () => { }, onNoCode: () => { }, onCrash: () => { throw new Error("boom"); } });
        const { guard } = rendered();
        expect(() => guard.props.onError({ error: new Error("x"), errorInfo: {} })).not.toThrow();
        expect(closedModals).toEqual(["modal-1"]);
    });
});

describe("silent re-link (an account that already approved Subline)", () => {
    const QUERY = { client_id: DISCORD_CLIENT_ID, response_type: "code", redirect_uri: LINK_REDIRECT_URI, scope: "identify" };

    it("asks Discord first; only authorized === true sends the approval, and the code comes back", async () => {
        __stubRest(async call => call.method === "get"
            ? { body: { authorized: true } }
            : { body: { location: `${LINK_REDIRECT_URI}?code=silentcode42` } });
        expect(await trySilentLink()).toBe("silentcode42");
        expect(restCalls).toEqual([
            { method: "get", url: "/oauth2/authorize", query: QUERY },
            { method: "post", url: "/oauth2/authorize", query: QUERY, body: { authorize: true, permissions: "0" } }
        ]);
    });

    it("never approves for an account that has not: authorized false, missing, or not exactly true sends no POST", async () => {
        for (const body of [{ authorized: false }, {}, { authorized: "true" }, { authorized: 1 }, null]) {
            restCalls.length = 0;
            __stubRest(async call => call.method === "get" ? { body } : { body: { location: `${LINK_REDIRECT_URI}?code=x` } });
            expect(await trySilentLink(), JSON.stringify(body)).toBeNull();
            expect(restCalls.map(c => c.method)).toEqual(["get"]);
        }
    });

    it("a GET that fails is no link and no POST", async () => {
        __stubRest(async () => { throw new Error("offline"); });
        expect(await silentLinkAttempt()).toEqual({ code: null, reason: "Discord could not be asked" });
        expect(restCalls.map(c => c.method)).toEqual(["get"]);
    });

    it("a GET that never answers gives up after the time limit, with no POST", async () => {
        vi.useFakeTimers();
        try {
            __stubRest(() => new Promise(() => { }));
            const pending = trySilentLink();
            await vi.advanceTimersByTimeAsync(SILENT_LINK_TIMEOUT_MS);
            expect(await pending).toBeNull();
            expect(restCalls.map(c => c.method)).toEqual(["get"]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("an approval whose location is not the relay callback gives no code", async () => {
        for (const location of ["https://evil.example/v1/link/callback?code=abc", `${LINK_REDIRECT_URI}?error=access_denied`, undefined]) {
            __stubRest(async call => call.method === "get" ? { body: { authorized: true } } : { body: { location } });
            expect(await trySilentLink(), String(location)).toBeNull();
        }
    });

    it("a POST that fails gives no code and never throws", async () => {
        __stubRest(async call => { if (call.method === "get") return { body: { authorized: true } }; throw new Error("429"); });
        await expect(trySilentLink()).resolves.toBeNull();
    });
});
