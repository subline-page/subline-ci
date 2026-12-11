import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_VERSION_TTL_MS, cachedAppVersionReader, readAppVersionSync } from "../appSignals";
import {
    APP_HEADER, fetchRelayCheckout, fetchRelayLink, fetchRelayLinkPoll, fetchRelayMoveFinish, fetchRelayMoveStart, fetchRelayRedeem,
    fetchRelayStatus, postFeedback, postPatchHealth, relayAppHeaderValue, relayHeaders, setRelayAppSource, translateWithRelayDetailed
} from "../engines/relay";

/**
 * 0.2.8: every relay request names the app it runs in (`x-subline-app`), so
 * the owner page shows the app version beside the Subline version and counts
 * add-on computers (relay/src/versions.ts appVersionOf). The desktop sends the
 * version in app-version.json; the add-on sends `addon/<version>`. A value
 * the relay would not accept is never sent, and nothing here can make a relay
 * request fail.
 */

const INSTALL = "free_" + "e".repeat(32);
const ok = (body: any) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });

afterEach(() => setRelayAppSource(() => null));

describe("x-subline-app on relay requests", () => {
    it("is the relay's own header name", () => {
        expect(APP_HEADER).toBe("x-subline-app");
    });

    it("is absent until something names the app (tests, and any process that is neither the desktop app nor the add-on)", () => {
        expect(relayHeaders("slp_x", INSTALL)).not.toHaveProperty(APP_HEADER);
        expect(relayAppHeaderValue()).toBeNull();
    });

    it("carries the desktop app's version", () => {
        setRelayAppSource(() => "0.2.8");
        expect(relayHeaders("slp_x", INSTALL)[APP_HEADER]).toBe("0.2.8");
    });

    it("carries the add-on's addon/<version>", () => {
        setRelayAppSource(() => "addon/0.2.8");
        expect(relayHeaders("slp_x", INSTALL)[APP_HEADER]).toBe("addon/0.2.8");
    });

    it("asks the source on every request, so a newer app version is sent once it is known", () => {
        let v = "0.2.7";
        setRelayAppSource(() => v);
        expect(relayHeaders("slp_x", INSTALL)[APP_HEADER]).toBe("0.2.7");
        v = "0.2.8";
        expect(relayHeaders("slp_x", INSTALL)[APP_HEADER]).toBe("0.2.8");
    });

    it("never sends a value the relay would not accept (its APP_VERSION_RE)", () => {
        for (const bad of ["", " ", "1", "0.2.8 ", "v0.2.8", "0.2.8-beta", "0.2.8\r\nx-evil: 1", "addon/", "addon/1", "chrome/0.2.8",
            "12345.1", "1.2.3.4.5", "0".repeat(300), "addon/0.2.8/x"]) {
            setRelayAppSource(() => bad);
            expect(relayHeaders("slp_x", INSTALL), JSON.stringify(bad)).not.toHaveProperty(APP_HEADER);
        }
        for (const good of ["0.2", "0.2.8", "1.2.3.4", "addon/0.2.8", "9999.9999"]) {
            setRelayAppSource(() => good);
            expect(relayHeaders("slp_x", INSTALL)[APP_HEADER]).toBe(good);
        }
    });

    it("a source that throws, or returns something that is not a string, leaves the header out and the request intact", () => {
        setRelayAppSource(() => { throw new Error("EACCES"); });
        const h = relayHeaders("slp_x", INSTALL, true);
        expect(h).not.toHaveProperty(APP_HEADER);
        expect(h).toMatchObject({ authorization: "Bearer slp_x", "x-subline-api": "3", "x-subline-install": INSTALL, "content-type": "application/json" });
        for (const odd of [undefined, 3, {}, ["0.2.8"]]) {
            setRelayAppSource(() => odd as any);
            expect(relayHeaders("slp_x", INSTALL)).not.toHaveProperty(APP_HEADER);
        }
    });

    it("rides on every relay endpoint the plugin calls", async () => {
        setRelayAppSource(() => "0.2.8");
        const status = { ok: true, linked: true, automatic: true, ai: false, tokenExpiresAt: 5 };
        const calls: [string, ReturnType<typeof ok>][] = [];
        const run = async (name: string, body: any, call: (f: any) => Promise<unknown>) => {
            const f = ok(body);
            await call(f).catch(() => {});
            calls.push([name, f]);
        };
        await run("status", status, f => fetchRelayStatus("slp_c", f, INSTALL));
        await run("translate", { ok: true, results: [] }, f => translateWithRelayDetailed(
            { messages: [{ id: "1", text: "hola" }], targetLang: "en", context: [] } as any, "slp_c", f, INSTALL));
        await run("checkout", { ok: true, url: "https://checkout.dodopayments.com/session/x" }, f => fetchRelayCheckout("slp_c", "automatic", f, 10_000, INSTALL));
        await run("redeem", { ok: true, code: "slp_new" }, f => fetchRelayRedeem(INSTALL, "PROMO", f));
        await run("link", status, f => fetchRelayLink("slp_c", INSTALL, "dc", "111111111111111111", f));
        await run("link poll", status, f => fetchRelayLinkPoll("slp_c", INSTALL, { state: "s".repeat(43), expect: "111111111111111111" }, f));
        await run("move start", { ok: true, ticket: "t".repeat(43) }, f => fetchRelayMoveStart("slp_c", INSTALL, f));
        await run("move finish", status, f => fetchRelayMoveFinish("slp_c", INSTALL, "t".repeat(43), "dc", "111111111111111111", f));
        await run("patch health", { ok: true }, f => postPatchHealth(INSTALL, "{}", f));
        await run("feedback", { ok: true, id: "fb_1" }, f => postFeedback(INSTALL, "{}", f));
        for (const [name, f] of calls) {
            expect(f, name).toHaveBeenCalled();
            expect(f.mock.calls[0][1].headers[APP_HEADER], name).toBe("0.2.8");
        }
    });
});

describe("the desktop app's version, read for the header", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "subline-appver-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("is the version in app-version.json", () => {
        writeFileSync(join(dir, "app-version.json"), JSON.stringify({ appVersion: "0.2.8", writtenAt: "2026-10-14T00:00:00Z" }));
        expect(readAppVersionSync({ dir })).toBe("0.2.8");
    });

    it("is null with no file, a damaged file, a folder in its place, or an unsupported platform, and never throws", () => {
        expect(readAppVersionSync({ dir })).toBeNull();
        writeFileSync(join(dir, "app-version.json"), "{ not json");
        expect(readAppVersionSync({ dir })).toBeNull();
        writeFileSync(join(dir, "app-version.json"), JSON.stringify({ appVersion: "0.2.8; rm -rf" }));
        expect(readAppVersionSync({ dir })).toBeNull();
        rmSync(join(dir, "app-version.json"));
        const asFolder = mkdtempSync(join(dir, "x"));
        expect(() => readAppVersionSync({ dir: join(asFolder, "..", "nope", "\0bad") })).not.toThrow();
        expect(readAppVersionSync({ platform: "aix" as NodeJS.Platform, home: dir })).toBeNull();
    });

    it("is read once, then again only after APP_VERSION_TTL_MS (one small file read every 10 minutes at most)", () => {
        expect(APP_VERSION_TTL_MS).toBe(10 * 60_000);
        let t = 1_000_000;
        const read = vi.fn(() => "0.2.7");
        const source = cachedAppVersionReader(read, () => t);
        expect(source()).toBe("0.2.7");
        for (let i = 0; i < 50; i++) source();
        expect(read).toHaveBeenCalledTimes(1);
        t += APP_VERSION_TTL_MS - 1;
        source();
        expect(read).toHaveBeenCalledTimes(1);
        read.mockReturnValue("0.2.8");
        t += 1;
        expect(source()).toBe("0.2.8");
        expect(read).toHaveBeenCalledTimes(2);
    });

    it("a read that throws is null for that window, never an exception", () => {
        let t = 0;
        const read = vi.fn((): string | null => { throw new Error("EIO"); });
        const source = cachedAppVersionReader(read, () => t);
        expect(source()).toBeNull();
        expect(source()).toBeNull();
        expect(read).toHaveBeenCalledTimes(1);
        read.mockImplementation(() => "0.2.8");
        t += APP_VERSION_TTL_MS;
        expect(source()).toBe("0.2.8");
    });

    it("a clock that goes backwards reads again rather than keeping a stale value for ever", () => {
        let t = 10 * APP_VERSION_TTL_MS;
        const read = vi.fn(() => "0.2.7");
        const source = cachedAppVersionReader(read, () => t);
        source();
        t = 0;
        read.mockReturnValue("0.2.8");
        expect(source()).toBe("0.2.8");
    });
});

describe("native.ts names the desktop app only inside Discord's main process", () => {
    const native = readFileSync(join(__dirname, "..", "native.ts"), "utf8");

    it("sets the source from app-version.json behind the Electron main-process guard, and exports nothing new", () => {
        const call = native.indexOf("setRelayAppSource(cachedAppVersionReader(");
        expect(call).toBeGreaterThan(-1);
        const guard = native.lastIndexOf('(process as { type?: string }).type === "browser"', call);
        expect(guard).toBeGreaterThan(-1);
        // Inside that guarded block: no other top-level statement between them.
        expect(native.slice(guard, call)).not.toMatch(/\n}\n/);
        // Every export of native.ts becomes an IPC handler: these are not exports.
        expect(native).not.toMatch(/export (const|function|async function) (setRelayAppSource|cachedAppVersionReader|readAppVersionSync)/);
    });
});
