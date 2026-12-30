/**
 * WHAT THE BUILT VENCORD DOES FOR A SUBLINE USER, on the tree a build made
 * (shippedVencord.ts). Each test runs the shipped code, so a rewrite may be
 * worded any way, and may go when upstream does it itself. The compat track
 * runs these from main on a candidate's own tree: a repaired rewrite that
 * builds but does the wrong thing is refused here. Notices: noticesFix.test.ts.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { anything, loadModule, NAMED_TREE, TREE, treeFile } from "./shippedVencord";

it.runIf(NAMED_TREE)("the named tree is a Vencord build", () => {
    expect(treeFile("dist/renderer.js"), NAMED_TREE!).not.toBeNull();
    for (const f of ["src/plugins/_core/settings.tsx", "src/api/Themes.ts"]) expect(treeFile(f), `${f} (moved upstream? point this test at the new file)`).not.toBeNull();
});

const definePlugin = { default: (p: unknown) => p, OptionType: anything(), StartAt: anything() };

describe.runIf(TREE)("the Vencord Subline ships", () => {
    it("has Vencord's APIs and core and Subline, and no other plugin", () => {
        const names = (d: string) => readdirSync(join(TREE!, "src", d)).filter(n => !/^(index\.|\.)/.test(n)).sort();
        expect(names("plugins")).toEqual(["_api", "_core"]);
        expect(names("userplugins")).toEqual(["vcTranslate"]);
    });

    it("adds one section to Discord's settings, Subline, with Subline's own pane and nothing of Vencord's", () => {
        const Tab = () => null;
        const plugin = loadModule(treeFile("src/plugins/_core/settings.tsx")!, "settings.tsx", {
            "@utils/types": definePlugin,
            "@utils/guards": { isTruthy: Boolean },
            "@api/Settings": { definePluginSettings: () => ({ store: { settingsLocation: "aboveNitro" } }) },
            "@webpack": { waitFor: () => { } },
            "@components/settings/tabs/subline": { default: Tab }
        }).default;
        const discord = ["user_section", "billing_section", "games_and_apps_section"].map(key => ({ key, type: 1, useTitle: () => key, buildLayout: () => [] }));
        const out = plugin.buildLayout({ key: "$Root", buildLayout: () => [...discord] }) as any[];
        const added = out.filter(s => !discord.includes(s));
        expect(added.map(s => s.useTitle())).toEqual(["Subline"]);
        const entries = added[0].buildLayout();
        expect(entries.map((e: any) => e.useTitle())).toEqual(["Settings"]);
        const panel = entries[0].buildLayout()[0];
        expect(panel.useTitle()).toBe("Subline");
        expect(panel.buildLayout()[0].buildLayout()[0].Component).toBe(Tab);
    });

    it("loads no Vencord themes and no QuickCSS", async () => {
        const onLoad: Array<() => void> = [];
        const read: string[] = [];
        const element = () => ({ classList: { add() { } }, style: {}, append() { }, remove() { } });
        const themes = loadModule(treeFile("src/api/Themes.ts")!, "Themes.ts", {
            "./Settings": { Settings: { useQuickCss: true, themeLinks: ["https://example.com/a.css"], enabledThemes: ["a.css"] }, SettingsStore: { addChangeListener() { } } }
        }, {
            document: { addEventListener: (_: string, f: () => void) => onLoad.push(f), createElement: element, documentElement: element(), head: element(), body: element() },
            VencordNative: { quickCss: { get: async () => { read.push("quickcss"); return ""; }, addChangeListener: () => read.push("quickcss") }, themes: { getThemeData: async () => { read.push("theme"); return ""; }, getThemesList: async () => { read.push("theme"); return []; }, addThemeChangeListener() { } } }
        });
        for (const f of onLoad) f();
        themes.initQuickCssThemeStore?.({ theme: "dark", addChangeListener() { } });
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(read).toEqual([]);
    });

    const PHOENIX = "src/plugins/_core/blockPhoenix.discordDesktop.tsx";
    it.runIf(treeFile(PHOENIX))("keeps Discord from switching to Phoenix, and shows no Vencord window about it", async () => {
        const chosen: string[] = [];
        const asked: unknown[] = [];
        const plugin = loadModule(treeFile(PHOENIX)!, "blockPhoenix.tsx", {
            "@utils/types": definePlugin,
            "@api/Settings": { Settings: { blockPhoenix: true }, definePluginSettings: () => ({ withPrivateSettings: () => ({ store: {} }) }) },
            "@utils/discord": { confirmAction: async (o: unknown) => { asked.push(o); return false; } },
            "@webpack": {
                onceReady: Promise.resolve(), filters: anything(), waitFor: (_: unknown, cb: (f: unknown) => void) => cb(() => "phoenix"),
                findStoreLazy: () => ({ getConfigEvaluationAndAssignment: () => [null, { variantId: 1 }] })
            }
        }, { window: { DiscordNative: { app: { canInstallPhoenix: async () => true, selectLauncherDistribution: async (d: string) => { chosen.push(d); } } } } }).default;
        const [patch] = plugin.patches;
        expect(patch.predicate()).toBe(true);
        expect('{name:"2026-11-phoenix-install",variations:{1:{enabled:!0}}}'.replace(patch.replacement.match, patch.replacement.replace)).toContain("enabled:false");
        plugin.start();
        for (let i = 0; i < 40; i++) await Promise.resolve();
        expect(chosen).toEqual(["app"]);
        expect(asked).toEqual([]);
    });
});
