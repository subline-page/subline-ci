/**
 * 0.2.15 (owner, 2026-12-09): Subline loads no Vencord themes, theme links or
 * QuickCSS, and ships no ClientTheme. A look left over from Vencord (his
 * ClientTheme #313338 turned light theme dark) changed Discord with no switch.
 */
import { describe, expect, it } from "vitest";

import { noUserStyles, THEMES_START_ANCHOR, THEMES_STORE_ANCHOR } from "../scripts/vencordRewrites.mjs";
import { KEPT_PLUGIN_DIRS } from "../scripts/vencordSource.mjs";

/** Vencord a846785 src/api/Themes.ts, the two places it starts themes and QuickCSS. */
const THEMES = [
    "document.addEventListener(\"DOMContentLoaded\", () => {",
    "    if (IS_USERSCRIPT) return;",
    "",
    "    initThemes();",
    "",
    "    toggle(Settings.useQuickCss);",
    "}, { once: true });",
    "",
    "export function initQuickCssThemeStore(themeStore: ThemeStore) {",
    "    if (IS_USERSCRIPT) return;",
    "",
    "    initThemes();",
    "}",
    ""
].join("\n");

/** Runs the two starts with stand-ins and says what was started. */
function run(source: string) {
    const started: string[] = [];
    let onLoad: (() => void) | undefined;
    const js = source
        .replace("export function", "function")
        .replace("(themeStore: ThemeStore)", "(themeStore)");
    const fn = new Function("document", "IS_USERSCRIPT", "initThemes", "toggle", "Settings",
        `${js}\nreturn initQuickCssThemeStore;`);
    const store = fn({ addEventListener: (_: string, f: () => void) => { onLoad = f; } }, false,
        () => started.push("themes"), () => started.push("quickcss"), { useQuickCss: true });
    onLoad!();
    store({});
    return started;
}

describe("no Vencord themes or QuickCSS in Subline", () => {
    it("upstream starts themes and QuickCSS (the stand-ins work)", () => {
        expect(run(THEMES)).toEqual(["themes", "quickcss", "themes"]);
    });

    it("rewritten: neither start runs anything", () => {
        expect(run(noUserStyles(THEMES))).toEqual([]);
    });

    it("anchored: a pin that moved either start stops the build", () => {
        expect(() => noUserStyles(THEMES.replace(THEMES_START_ANCHOR, ""))).toThrow(/themes start on DOMContentLoaded, found 0/);
        expect(() => noUserStyles(THEMES.replace(THEMES_STORE_ANCHOR, ""))).toThrow(/themes start with the theme store, found 0/);
    });

    it("ClientTheme is not shipped; only Vencord's APIs and core are", () => {
        expect(KEPT_PLUGIN_DIRS).toEqual(["_api", "_core"]);
    });
});
