import { afterEach, describe, expect, it } from "vitest";

import { osLabel, OS_HEADER, relayHeaders, relayOsHeaderValue, setRelayOsSource } from "../engines/relay";

/**
 * 0.2.14: desktop relay requests name the OS (`x-subline-os`), one of four
 * words only, so the owner page counts computers by OS (relay/src/versions.ts
 * osOf). No version, no model, no other device detail. Nothing here can make
 * a relay request fail.
 */

const INSTALL = "free_" + "e".repeat(32);

afterEach(() => setRelayOsSource(() => null));

describe("x-subline-os on relay requests", () => {
    it("is the relay's own header name", () => {
        expect(OS_HEADER).toBe("x-subline-os");
    });

    it("maps process.platform to mac, win, linux or other", () => {
        expect(osLabel("darwin")).toBe("mac");
        expect(osLabel("win32")).toBe("win");
        expect(osLabel("linux")).toBe("linux");
        for (const p of ["freebsd", "openbsd", "sunos", "aix", "android", "", undefined, null, 42]) expect(osLabel(p)).toBe("other");
    });

    it("is absent until something names the OS (tests, the browser add-on)", () => {
        expect(relayHeaders("slp_x", INSTALL)).not.toHaveProperty(OS_HEADER);
        expect(relayOsHeaderValue()).toBeNull();
    });

    it("carries the OS word once set", () => {
        for (const w of ["mac", "win", "linux", "other"] as const) {
            setRelayOsSource(() => w);
            expect(relayHeaders("slp_x", INSTALL)[OS_HEADER]).toBe(w);
        }
    });

    it("never sends anything but the four words, and a throwing source never breaks a request", () => {
        for (const bad of ["", "darwin", "Mac", "macOS 14.5", "win32", "mac\r\nx-evil: 1", "unknown"]) {
            setRelayOsSource(() => bad as any);
            expect(relayHeaders("slp_x", INSTALL), bad).not.toHaveProperty(OS_HEADER);
        }
        setRelayOsSource(() => { throw new Error("boom"); });
        expect(relayHeaders("slp_x", INSTALL)).not.toHaveProperty(OS_HEADER);
        expect(relayHeaders("slp_x", INSTALL).authorization).toBe("Bearer slp_x");
    });
});
