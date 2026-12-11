import { beforeEach, describe, expect, it } from "vitest";

import {
    __resetEntitlement, ENTITLEMENT_KEY, entitlementLevel, getEntitlement, linkState, loadEntitlement, mustLink, parseEntitlement, purchaseStartedHere,
    setCurrentHolder, setEntitlement, setEntitlementKey, subscribeEntitlement
} from "../entitlement";
import { connectInstallIdSetting, INSTALL_ID_KEY, installIdOnce, __resetTaste } from "../taste";
import * as DataStore from "./stubs/api-datastore";

const NOW = Date.UTC(2026, 8, 25, 12, 0, 0);
const HOUR = 3_600_000;

beforeEach(() => {
    DataStore.__reset();
    __resetEntitlement();
});

describe("what an install owns", () => {
    it("is nothing when nothing was ever stored", async () => {
        DataStore.clearEntitlementForTest();
        await loadEntitlement();
        expect(getEntitlement()).toBeNull();
        expect(entitlementLevel(NOW)).toBe("none");
    });

    it("reads Automatic, AI and nothing from the relay's answer", () => {
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(entitlementLevel(NOW)).toBe("automatic");
        setEntitlement({ automatic: true, ai: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(entitlementLevel(NOW)).toBe("ai");
        setEntitlement({ automatic: false, ai: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(entitlementLevel(NOW)).toBe("none");
        setEntitlement(null);
        expect(entitlementLevel(NOW)).toBe("none");
    });

    it("counts only until tokenExpiresAt: offline for up to that moment, and nothing after", () => {
        setEntitlement({ automatic: true, ai: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(entitlementLevel(NOW + HOUR - 1)).toBe("ai");
        expect(entitlementLevel(NOW + HOUR)).toBe("none");
    });

    it("drops AI at aiUntil and keeps Automatic", () => {
        setEntitlement({ automatic: true, ai: true, aiUntil: NOW + 1, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(entitlementLevel(NOW)).toBe("ai");
        expect(entitlementLevel(NOW + 1)).toBe("automatic");
    });

    it("is kept on disk and read back by the next session", async () => {
        setEntitlement({ automatic: true, ai: false, token: "p.s", tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        await Promise.resolve();
        __resetEntitlement();
        await loadEntitlement();
        expect(getEntitlement()).toEqual({ automatic: true, ai: false, token: "p.s", tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(DataStore.writes).toContain(ENTITLEMENT_KEY);
    });

    it("never trusts a malformed stored value", () => {
        expect(parseEntitlement({ automatic: "yes", ai: false, tokenExpiresAt: 5 })).toBeNull();
        expect(parseEntitlement({ automatic: true, ai: false })).toBeNull();
        expect(parseEntitlement({ automatic: true, ai: false, tokenExpiresAt: -1 })).toBeNull();
        expect(parseEntitlement("automatic")).toBeNull();
        expect(parseEntitlement({ automatic: true, ai: false, tokenExpiresAt: 5, aiUntil: "x", token: 7 }))
            .toEqual({ automatic: true, ai: false, tokenExpiresAt: 5, checkedAt: 0 });
    });

    it("tells listeners when it changes", () => {
        let n = 0;
        const off = subscribeEntitlement(() => n++);
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        off();
        setEntitlement(null);
        expect(n).toBe(1);
    });
});

describe("the installer's install id", () => {
    beforeEach(() => {
        __resetTaste();
        connectInstallIdSetting(null);
    });

    it("wins over the plugin's own id, and the DataStore copy follows it", async () => {
        await DataStore.set(INSTALL_ID_KEY, "a".repeat(32));
        let setting: unknown = "b".repeat(32);
        connectInstallIdSetting({ read: () => setting, write: id => { setting = id; } });
        expect(await installIdOnce()).toBe("b".repeat(32));
        expect(await DataStore.get(INSTALL_ID_KEY)).toBe("b".repeat(32));
    });

    it("is written back when the plugin has its own id and the setting is empty", async () => {
        await DataStore.set(INSTALL_ID_KEY, "a".repeat(32));
        let setting: unknown = "";
        connectInstallIdSetting({ read: () => setting, write: id => { setting = id; } });
        expect(await installIdOnce()).toBe("a".repeat(32));
        expect(setting).toBe("a".repeat(32));
    });

    it("is created, and written to both, for a brand new install", async () => {
        let setting: unknown = "";
        connectInstallIdSetting({ read: () => setting, write: id => { setting = id; } });
        const id = await installIdOnce();
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        expect(setting).toBe(id);
        expect(await DataStore.get(INSTALL_ID_KEY)).toBe(id);
    });

    it("ignores a malformed seeded value", async () => {
        let setting: unknown = "free_" + "b".repeat(32);
        connectInstallIdSetting({ read: () => setting, write: id => { setting = id; } });
        const id = await installIdOnce();
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        expect(setting).toBe(id);
    });
});

describe("linking and accounts (0.2.8)", () => {
    it("keeps the relay's linked answer, and reads it back", async () => {
        setEntitlement({ automatic: false, ai: false, linked: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(linkState()).toBe("unlinked");
        await Promise.resolve();
        __resetEntitlement();
        await loadEntitlement();
        expect(getEntitlement()?.linked).toBe(false);
        expect(linkState()).toBe("unlinked");
        setEntitlement({ automatic: true, ai: false, linked: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(linkState()).toBe("linked");
    });

    it("is unknown before any answer, for an answer from an older relay, and for an answer about someone else", () => {
        expect(linkState()).toBe("unknown");
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(linkState()).toBe("unknown");
        expect(parseEntitlement({ automatic: true, ai: false, tokenExpiresAt: 5, linked: "yes" })).toEqual({ automatic: true, ai: false, tokenExpiresAt: 5, checkedAt: 0 });
        setCurrentHolder("me");
        setEntitlement({ automatic: false, ai: false, linked: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW, holder: "someone else" });
        expect(linkState()).toBe("unknown");
    });

    it("reads and writes the store it is pointed at, so one account never reads another's answer", async () => {
        setEntitlement({ automatic: true, ai: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        await Promise.resolve();
        setEntitlementKey(`${ENTITLEMENT_KEY}:b`);
        await loadEntitlement();
        expect(getEntitlement()).toBeNull();
        expect(entitlementLevel(NOW)).toBe("none");
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        await Promise.resolve();
        expect(await DataStore.get(`${ENTITLEMENT_KEY}:b`)).toMatchObject({ automatic: true, ai: false });
        // The first account's answer is where it was.
        expect(await DataStore.get(ENTITLEMENT_KEY)).toMatchObject({ automatic: true, ai: true });
        setEntitlementKey(ENTITLEMENT_KEY);
        await loadEntitlement();
        expect(entitlementLevel(NOW)).toBe("ai");
    });

    it("a switch holds nobody's answer while the new store is read", async () => {
        let release!: () => void;
        DataStore.__holdGet(`${ENTITLEMENT_KEY}:c`, new Promise<void>(r => { release = r; }));
        setEntitlementKey(`${ENTITLEMENT_KEY}:c`);
        const loading = loadEntitlement();
        // The switch is still reading: what is in memory is nobody's answer.
        expect(getEntitlement()).toBeNull();
        release();
        await loading;
        expect(getEntitlement()).toBeNull();
    });

    it("a prior payer still to link (mustLink): the plan works, the link is asked, and it survives a restart", async () => {
        setEntitlement({ automatic: true, ai: false, linked: false, mustLink: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(entitlementLevel(NOW)).toBe("automatic");
        expect(linkState()).toBe("unlinked");
        expect(mustLink()).toBe(true);
        await Promise.resolve();
        __resetEntitlement();
        await loadEntitlement();
        expect(mustLink()).toBe(true);
        expect(entitlementLevel(NOW)).toBe("automatic");
    });

    it("a purchase started here before 0.2.8 (pendingPurchase): kept across a restart; false once linked, malformed, or about someone else", async () => {
        expect(purchaseStartedHere()).toBe(false);
        setEntitlement({ automatic: false, ai: false, linked: false, pendingPurchase: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(purchaseStartedHere()).toBe(true);
        expect(entitlementLevel(NOW)).toBe("none");
        await Promise.resolve();
        __resetEntitlement();
        await loadEntitlement();
        expect(purchaseStartedHere()).toBe(true);
        setEntitlement({ automatic: true, ai: false, linked: true, pendingPurchase: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(purchaseStartedHere()).toBe(false);
        expect(parseEntitlement({ automatic: false, ai: false, tokenExpiresAt: 5, linked: false, pendingPurchase: "yes" })?.pendingPurchase).toBeUndefined();
        setCurrentHolder("me");
        setEntitlement({ automatic: false, ai: false, linked: false, pendingPurchase: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW, holder: "someone else" });
        expect(purchaseStartedHere()).toBe(false);
    });

    it("mustLink is false without the relay's word, once linked, for a malformed value, and for an answer about someone else", () => {
        expect(mustLink()).toBe(false);
        setEntitlement({ automatic: true, ai: false, linked: false, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(mustLink()).toBe(false);
        setEntitlement({ automatic: true, ai: false, linked: true, mustLink: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW });
        expect(mustLink()).toBe(false);
        expect(parseEntitlement({ automatic: true, ai: false, tokenExpiresAt: 5, linked: false, mustLink: "yes" })?.mustLink).toBeUndefined();
        setCurrentHolder("me");
        setEntitlement({ automatic: true, ai: false, linked: false, mustLink: true, tokenExpiresAt: NOW + HOUR, checkedAt: NOW, holder: "someone else" });
        expect(mustLink()).toBe(false);
    });
});
