import { __resetSettings } from "./stubs/api-settings";
import { OptionType } from "@utils/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RELAY_ENGINE as INSTALLER_RELAY_ENGINE } from "../../../../installer/src/app/language";
import settings, { RELAY_ENGINE } from "../settings";
import { onSettingsChanged } from "../settingsBridge";
import { __resetEntitlement, setEntitlement } from "../entitlement";
import { registerUpgradeOpener } from "../upgradeBridge";
import { __resetClipboard } from "./stubs/utils-clipboard";
import { __resetWebpackCommon, __stubSetCurrentUser } from "./stubs/webpack-common";

/**
 * These guard the product's paywall against a self-inflicted loophole: if the
 * settings UI lets anyone pick a bring-your-own-key engine and paste a key,
 * they get ✦ AI without Subline. 0.2.9 is AI only (spec decision 1): the
 * relay is the one engine, so the UI must expose no other path. (The engine
 * implementations still exist in the code, unreachable: native.ts refuses
 * them. What matters is that a shipped build offers no way in.)
 */
describe("no bring-your-own-key loophole in the settings UI", () => {
    it("offers only the Subline relay as the engine (no Google)", () => {
        const values = settings.def.engine.options.map((o: { value: string }) => o.value);
        expect(values).toEqual(["relay"]);
        expect(values).not.toContain("google");
        // Explicitly: none of the API-key engines are selectable.
        expect(values).not.toContain("claude");
        expect(values).not.toContain("gemini");
        expect(values).not.toContain("groq");
    });

    it("keeps every API-key field permanently hidden, whatever the engine", () => {
        for (const field of ["anthropicApiKey", "geminiApiKey", "geminiModel", "groqApiKey", "groqModel"] as const) {
            // definePluginSettings merges the checks (second argument) into the
            // definition at runtime; its types do not show the merge.
            const hidden = (settings.def[field] as { hidden?: (this: unknown) => boolean; }).hidden!;
            expect(typeof hidden).toBe("function");
            // Hidden regardless of the (legacy) engine value — no context makes it appear.
            expect(hidden.call({ store: { engine: "claude" } })).toBe(true);
            expect(hidden.call({ store: { engine: "groq" } })).toBe(true);
            expect(hidden.call({ store: { engine: "relay" } })).toBe(true);
        }
    });

    it("still offers the Subline code field for the ✦ upgrade", () => {
        expect(settings.def.sublineCode).toBeDefined();
        expect(settings.def.sublineCode.type).toBeDefined();
    });
});

/**
 * 0.2.9: the engine is the relay whatever the code. A code changes which
 * credential the relay sees, never which engine runs; clearing it never
 * brings Google back.
 */
describe("the engine is always the relay", () => {
    beforeEach(() => __resetSettings());

    it("starts on the relay, and stays there when a code is pasted", () => {
        expect(settings.store.engine).toBe(RELAY_ENGINE);
        settings.store.sublineCode = "SUBLINE-TEST-CODE";
        expect(settings.store.engine).toBe(RELAY_ENGINE);
    });

    it("uses the same engine value the installer seeds", () => {
        expect(RELAY_ENGINE).toBe(INSTALLER_RELAY_ENGINE);
        expect(settings.def.engine.options.map((o: { value: string }) => o.value)).toContain(RELAY_ENGINE);
    });

    it("stays on the relay when the code is cleared (Google never comes back)", () => {
        settings.store.sublineCode = "SUBLINE-TEST-CODE";
        settings.store.sublineCode = "";
        expect(settings.store.engine).toBe(RELAY_ENGINE);
        settings.store.sublineCode = "   ";
        expect(settings.store.engine).toBe(RELAY_ENGINE);
    });

    it("moves an old Google or bring-your-own-key engine to the relay on any code change", () => {
        for (const old of ["google", "groq", "gemini", "claude"]) {
            settings.store.engine = old;
            settings.store.sublineCode = "";
            expect(settings.store.engine, old).toBe(RELAY_ENGINE);
        }
    });

    it("tells the plugin about the change", () => {
        let calls = 0;
        onSettingsChanged(() => { calls++; });
        try {
            settings.store.sublineCode = "SUBLINE-TEST-CODE";
            expect(calls).toBeGreaterThan(0);
        } finally {
            onSettingsChanged(null);
        }
    });
});

/**
 * The settings page as the reader sees it. Vencord titles a setting from its
 * `displayName`, falling back to a title built from the key ("Target Lang"),
 * so every visible setting carries its own sentence-case title.
 */
describe("the settings page copy", () => {
    const def = (settings as any).def;

    it("titles and describes every visible setting exactly", () => {
        const expected: Record<string, [string, string]> = {
            sublineCode: ["Subline code", "From your purchase email. Keeps everything automatic."],
            targetLang: ["Reading language", "Messages are translated into this language."],
            catchUpCount: ["Earlier messages", "How many recent messages to translate when you open a channel."],
            globalAuto: ["All servers", "Off: only channels you turn on with the globe button. DMs stay off unless you turn one on."],
            translateSurfaces: ["Profiles, embeds and more", "Also translate statuses, bios, embeds, polls, topics and titles."],
            translateNames: ["Names and pronouns", "Hover a name to see it in your language. Profiles show it under the name."],
            debugLogging: ["Debug log", "Writes details to Discord's console for troubleshooting. Stays on your computer."]
        };
        for (const [key, [title, description]] of Object.entries(expected)) {
            expect(def[key].displayName, key).toBe(title);
            expect(def[key].description, key).toBe(description);
        }
    });

    it("hides the engine, which follows the code by itself, but keeps it working", () => {
        __resetSettings();
        expect(def.engine.hidden()).toBe(true);
        settings.store.sublineCode = "SUBLINE-TEST-CODE";
        expect(def.engine.hidden()).toBe(true);
        expect(settings.store.engine).toBe(RELAY_ENGINE);
    });

    it("keeps the setting keys the installer writes, so no stored value is stranded", () => {
        for (const key of ["engine", "sublineCode", "targetLang"]) expect(def[key], key).toBeDefined();
    });

    it("says nothing with an em dash", () => {
        for (const d of Object.values(def) as any[]) {
            if (d.hidden?.() === true) continue;
            expect(String(d.displayName ?? "") + String(d.description ?? "")).not.toContain("—");
        }
    });
});

describe("the plan card", () => {
    const text = (node: any): string => {
        if (node === null || node === undefined || node === false) return "";
        if (typeof node === "string" || typeof node === "number") return String(node);
        if (Array.isArray(node)) return node.map(text).join("");
        return text(node.children);
    };
    function find(node: any, pred: (n: any) => boolean): any {
        if (node === null || typeof node !== "object") return null;
        if (Array.isArray(node)) { for (const c of node) { const f = find(c, pred); if (f) return f; } return null; }
        if (pred(node)) return node;
        return find(node.children, pred);
    }
    const card = () => {
        const el = (settings as any).def.plan.component();
        return el.type(el.props ?? {});
    };
    const future = () => Date.now() + 86_400_000;

    beforeEach(() => {
        __resetSettings();
        __resetEntitlement();
        __resetClipboard();
        __resetWebpackCommon();
    });
    afterEach(() => registerUpgradeOpener(null));

    it("is first on the page, and the code field itself is hidden (codes are entered and checked in the panel)", () => {
        const keys = Object.keys((settings as any).def);
        expect(keys.indexOf("plan")).toBeLessThan(keys.indexOf("sublineCode"));
        expect((settings as any).def.sublineCode.hidden()).toBe(true);
    });

    it("says the plan as the ✦ button does, and offers Subscribe and Enter a code, for an install that owns nothing", () => {
        const opened: string[] = [];
        registerUpgradeOpener(() => opened.push("panel"), () => opened.push("code"));
        const out = card();
        expect(text(out)).toContain("Translation is off · Subscribe to turn it on");
        find(out, n => text(n) === "Subscribe" && typeof n.props?.onClick === "function").props.onClick({ preventDefault() { } });
        find(out, n => text(n) === "Enter a code" && typeof n.props?.onClick === "function").props.onClick({ preventDefault() { } });
        expect(opened).toEqual(["panel", "code"]);
    });

    it("shows the code with no Copy button, and offers Subscribe once ✦ is off (5 ⚡ a day)", async () => {
        setEntitlement({
            automatic: false, ai: false, tokenExpiresAt: future(), checkedAt: 0,
            access: { state: "ended", kind: "new", periodDays: 3, startedAt: 1, endsAt: 2, boosts: { used: 0, cap: 5, left: 5 }, paused: false, paymentPending: false }
        });
        settings.store.sublineCode = "slp_share_me";
        const out = card();
        expect(text(out)).toContain("Translation is off · Subscribe to turn it on");
        expect(text(out)).toContain("Your code:");
        expect(text(out)).toContain("slp_share_me");
        expect(text(out)).toContain("Subscribe · Enter a code");
        // No Copy button: the code is selectable text only.
        expect(find(out, n => n?.type === "button")).toBeNull();
        expect(text(out)).not.toContain("Copy");
    });

    it("a running period: its days left, Subscribe and Enter a code", () => {
        const now = Date.now();
        setEntitlement({
            automatic: false, ai: true, aiUntil: now + 36 * 3_600_000, tokenExpiresAt: future(), checkedAt: 0,
            access: { state: "on", kind: "new", periodDays: 3, startedAt: now - 36 * 3_600_000, endsAt: now + 36 * 3_600_000, daysLeft: 2, boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false }
        });
        const out = card();
        expect(text(out)).toContain("AI translation on · 2 days left");
        expect(text(out)).toContain("Subscribe · Enter a code");
    });

    it("subscribed (or a buyer): AI translation on, nothing to buy, and no Enter a code (a code adds nothing to a paid plan)", () => {
        for (const state of ["subscribed", "buyer"] as const) {
            setEntitlement({
                automatic: state === "buyer", ai: true, tokenExpiresAt: future(), checkedAt: 0,
                access: { state, boosts: { used: 0, cap: 0, left: 0 }, paused: false, paymentPending: false }
            });
            const out = card();
            expect(text(out), state).toContain("AI translation on");
            expect(text(out), state).not.toContain("Subscribe");
            expect(text(out), state).not.toContain("Activate");
            expect(text(out), state).not.toContain("Enter a code");
        }
    });

    it("names the linked Discord account (read locally), then the plan and its actions", () => {
        __stubSetCurrentUser({ id: "111111111111111111", username: "ana" });
        setEntitlement({ automatic: true, ai: false, linked: true, tokenExpiresAt: future(), checkedAt: 0 });
        const out = card();
        expect(text(out)).toContain("Linked to @ana");
        expect(text(out).indexOf("Linked to @ana")).toBeLessThan(text(out).indexOf("Translation is off"));
        expect(text(out)).toContain("Subscribe");
        expect(text(out)).not.toContain("111111111111111111");
    });

    it("linked with nothing: Subscribe and Enter a code", () => {
        setEntitlement({ automatic: false, ai: false, linked: true, tokenExpiresAt: future(), checkedAt: 0 });
        const out = card();
        expect(text(out)).toContain("Linked to @me");
        expect(text(out)).toContain("Subscribe");
        expect(text(out)).toContain("Enter a code");
    });

    it("not linked: one line and Link, which opens Discord's Authorize window; no plan line, no Buy", () => {
        const opened: string[] = [];
        registerUpgradeOpener(() => opened.push("panel"), () => opened.push("code"), () => opened.push("link"));
        setEntitlement({ automatic: false, ai: false, linked: false, tokenExpiresAt: future(), checkedAt: 0 });
        const out = card();
        expect(text(out)).toContain("Link your Discord account to use Subline.");
        expect(text(out)).not.toContain("Linked to");
        expect(text(out)).not.toContain("Subscribe");
        find(out, n => text(n) === "Link" && typeof n.props?.onClick === "function").props.onClick({ preventDefault() { } });
        expect(opened).toEqual(["link"]);
    });

    it("says nothing about a Discord account before the relay has said whether it is linked", () => {
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: future(), checkedAt: 0 });
        expect(text(card())).not.toContain("Linked to");
    });

    it("hides the surfaces toggle only for an install that owns nothing", () => {
        expect((settings as any).def.translateSurfaces.hidden()).toBe(true);
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: future(), checkedAt: 0 });
        expect((settings as any).def.translateSurfaces.hidden()).toBe(false);
    });

    it("the names toggle: on by default, right after the surfaces toggle, hidden only for an install that owns nothing", () => {
        const def = (settings as any).def;
        const keys = Object.keys(def);
        expect(keys.indexOf("translateNames")).toBe(keys.indexOf("translateSurfaces") + 1);
        expect(def.translateNames.type).toBe(OptionType.BOOLEAN);
        expect(def.translateNames.default).toBe(true);
        expect(settings.store.translateNames).toBe(true);
        expect(def.translateNames.hidden()).toBe(true);
        setEntitlement({ automatic: true, ai: false, tokenExpiresAt: future(), checkedAt: 0 });
        expect(def.translateNames.hidden()).toBe(false);
        setEntitlement({ automatic: true, ai: true, tokenExpiresAt: future(), checkedAt: 0 });
        expect(def.translateNames.hidden()).toBe(false);
    });

    it("keeps the installer's install id as hidden bookkeeping", () => {
        expect((settings as any).def.installId.type).toBe(OptionType.CUSTOM);
        expect(settings.store.installId).toBe("");
    });
});
