/**
 * The browser add-on's packages: what the two manifests ask the browser for,
 * and what the built zips hold.
 *
 * The manifest checks need no build. The zip checks read installer/build/web
 * and skip when `pnpm build:web` has not been run (a network build against
 * the pinned commit, as the desktop bundle tests do).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    ADDON_NAME,
    ADDON_VERSION,
    chromiumManifest,
    firefoxManifest,
    PACKAGED_FILES,
    type WebManifest
} from "../scripts/webManifest.mjs";

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
/** The product version: the patch-fix publish raises it on main (0.2.16 on 2026-12-18). */
const PRODUCT_VERSION: string = JSON.parse(readFileSync(join(INSTALLER_DIR, "package.json"), "utf8")).version;
const BROWSER_DIR = join(INSTALLER_DIR, "packaging", "browser");
const WEB_DIR = join(INSTALLER_DIR, "build", "web");

const RELAY = "https://relay.subline.page/*";
const DISCORD = "https://*.discord.com/*";

describe("the Chromium manifest (MV3)", () => {
    const m = chromiumManifest();

    it("is Subline, at the product's version (installer/package.json)", () => {
        expect(m.manifest_version).toBe(3);
        expect(m.name).toBe("Subline");
        expect(m.version).toBe(PRODUCT_VERSION);
        expect(ADDON_VERSION).toBe(PRODUCT_VERSION);
        expect(PRODUCT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
        expect(m.homepage_url).toBe("https://subline.page");
    });

    it("ships as the same version as the app and the installer", () => {
        // Set by hand in three places: a release bump that misses one fails here.
        const version = (path: string) => JSON.parse(readFileSync(path, "utf8")).version;
        expect(ADDON_VERSION).toBe(version(join(INSTALLER_DIR, "..", "package.json")));
        expect(ADDON_VERSION).toBe(version(join(INSTALLER_DIR, "package.json")));
    });

    it("is built by `pnpm build:web` (the script the docs and the release name)", () => {
        // Lost once in a merge that took the other side's package.json whole.
        const scripts = JSON.parse(readFileSync(join(INSTALLER_DIR, "package.json"), "utf8")).scripts;
        expect(scripts["build:web"]).toBe("node scripts/buildWeb.mjs");
    });

    it("asks for Discord and the relay, and nothing more (0.2.9: AI only, no Google host)", () => {
        expect(m.host_permissions).toEqual([DISCORD, RELAY]);
        // Only the header rule's own permission: no tabs, storage, scripting,
        // webRequest, cookies, <all_urls>.
        expect(m.permissions).toEqual(["declarativeNetRequestWithHostAccess"]);
        expect(m).not.toHaveProperty("optional_permissions");
        expect(m).not.toHaveProperty("commands");
        expect(m).not.toHaveProperty("externally_connectable");
    });

    it("loads the transport before Vencord in the page, the content script beside it", () => {
        const main = m.content_scripts.find(s => s.world === "MAIN")!;
        const isolated = m.content_scripts.find(s => s.world === "ISOLATED")!;
        expect(main.js).toEqual(["pageBridge.js", "dist/Vencord.js"]);
        expect(isolated.js).toEqual(["content.js"]);
        for (const s of m.content_scripts) {
            expect(s.matches).toEqual([DISCORD]);
            expect(s.run_at).toBe("document_start");
        }
    });

    it("exposes only Vencord's stylesheet to the page", () => {
        expect(m.web_accessible_resources).toEqual([{ resources: ["dist/Vencord.css"], matches: [DISCORD] }]);
    });

    it("has a background service worker and the one Discord header rule", () => {
        expect(m.background).toEqual({ service_worker: "background.js" });
        expect(m.declarative_net_request!.rule_resources).toEqual([{ id: "discordCsp", enabled: true, path: "rules.json" }]);
        const rules = JSON.parse(readFileSync(join(BROWSER_DIR, "rules.json"), "utf8"));
        expect(rules).toHaveLength(1);
        expect(rules[0].condition).toEqual({ resourceTypes: ["main_frame", "sub_frame"], urlFilter: "||discord.com^" });
        expect(rules[0].action.responseHeaders.map((h: { header: string }) => h.header))
            .toEqual(["content-security-policy", "content-security-policy-report-only"]);
    });
});

describe("the Firefox manifest (MV2)", () => {
    const m = firefoxManifest();

    it("is Subline at the product's version, with its own add-on id", () => {
        expect(m.manifest_version).toBe(2);
        expect(m.name).toBe(ADDON_NAME);
        expect(m.version).toBe(PRODUCT_VERSION);
        expect(m.browser_specific_settings!.gecko.id).toBe("addon@subline.page");
        expect(m.browser_specific_settings!.gecko.strict_min_version).toBe("128.0");
        // Everything that leaves the device is declared; technical data
        // (the patch health report) is optional only, as Firefox requires.
        expect(m.browser_specific_settings!.gecko.data_collection_permissions).toEqual({
            required: ["websiteContent", "authenticationInfo", "personallyIdentifyingInfo"],
            optional: ["technicalAndInteraction"]
        });
    });

    it("asks for the same two hosts, plus the webRequest pair that removes Discord's CSP", () => {
        expect(m.permissions).toEqual(["webRequest", "webRequestBlocking", DISCORD, RELAY]);
        expect(m.background).toEqual({ scripts: ["background.js"] });
        expect(m.web_accessible_resources).toEqual(["dist/Vencord.css"]);
        expect(m.content_scripts).toEqual(chromiumManifest().content_scripts);
    });
});

describe("the add-on's copy", () => {
    it("says nothing a reader should not see", () => {
        for (const m of [chromiumManifest(), firefoxManifest()]) {
            const text = `${m.name} ${m.description}`;
            expect(text).not.toMatch(/vencord|vctranslate|plugin|free|trial|—/i);
        }
    });
});

/* ------------------------------------------------------------------------- */
/* The built zips                                                            */
/* ------------------------------------------------------------------------- */

const ZIPS = {
    chromium: join(WEB_DIR, `subline-chromium-${ADDON_VERSION}.zip`),
    firefox: join(WEB_DIR, `subline-firefox-${ADDON_VERSION}.zip`)
};
const haveUnzip = spawnSync("unzip", ["-v"]).status === 0;
const built = haveUnzip && existsSync(ZIPS.chromium) && existsSync(ZIPS.firefox);

function unzipText(zip: string, file: string): string {
    const r = spawnSync("unzip", ["-p", zip, file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`unzip -p ${zip} ${file}: ${r.stderr}`);
    return r.stdout;
}

function listing(zip: string): string[] {
    const r = spawnSync("unzip", ["-Z1", zip], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`unzip -Z1 ${zip}: ${r.stderr}`);
    return r.stdout.split("\n").filter(l => l !== "" && !l.endsWith("/")).sort();
}

describe.skipIf(!built)("the built zips", () => {
    const targets: [keyof typeof ZIPS, WebManifest][] = [["chromium", chromiumManifest()], ["firefox", firefoxManifest()]];

    it.each(targets)("%s: its manifest is the one webManifest.mjs renders", (target, expected) => {
        expect(JSON.parse(unzipText(ZIPS[target], "manifest.json"))).toEqual(expected);
    });

    it.each(targets)("%s: holds exactly the add-on's files, nothing of upstream's packaging", target => {
        const expected = [
            "manifest.json", "LICENSE", "SUBLINE-SOURCE.txt",
            "dist/Vencord.js", "dist/Vencord.css", "dist/Vencord.js.LEGAL.txt",
            ...PACKAGED_FILES[target]
        ].sort();
        expect(listing(ZIPS[target])).toEqual(expected);
    });

    it.each(targets)("%s: Vencord's bundle has the plugin, enabled by default, and the Subline tab", target => {
        const vencord = unzipText(ZIPS[target], "dist/Vencord.js");
        // The plugin itself, and the build it was stamped with.
        expect(vencord).toContain('name:"VcTranslate"');
        const stamp = readFileSync(join(INSTALLER_DIR, "..", "src", "userplugins", "vcTranslate", "buildStamp.ts"), "utf8");
        const buildId = /BUILD_ID = "([0-9a-f]+)"/.exec(stamp)![1]!;
        expect(vencord).toContain(buildId);
        // On by default: the web settings store seeds plugins.VcTranslate.enabled.
        expect(vencord).toContain(".plugins.VcTranslate.enabled=!0");
        // The one Subline settings entry, and not Vencord's panes.
        expect(vencord).toContain('"subline_main"');
        for (const pane of ["vencord_plugins", "vencord_themes", "vencord_cloud", "vencord_updater", "vencord_backup_restore", "vencord_patch_helper"]) {
            expect(vencord).not.toContain(`"${pane}"`);
        }
        // Upstream's own Vencord settings read is still the thing seeded.
        expect(vencord).toContain("VencordSettings");
    });

    it.each(targets)("%s: the page-side files are the ones in packaging/browser", target => {
        for (const file of ["pageBridge.js", "content.js"]) {
            expect(unzipText(ZIPS[target], file)).toBe(readFileSync(join(BROWSER_DIR, file), "utf8"));
        }
    });

    it.each(targets)("%s: no remote code: no script is loaded from the network", target => {
        for (const file of ["background.js", "pageBridge.js", "content.js"]) {
            const source = unzipText(ZIPS[target], file);
            expect(source).not.toMatch(/importScripts\(|\beval\(|new Function\(|<script/);
        }
    });

    it("are a sensible size (Vencord and the plugin, not an empty shell or a stray dependency)", () => {
        for (const zip of Object.values(ZIPS)) {
            expect(statSync(zip).size).toBeGreaterThan(100_000);
            expect(statSync(zip).size).toBeLessThan(2_000_000);
        }
    });
});

describe("the two builds share the source preparation", () => {
    it("buildWeb.mjs and buildMod.mjs both prepare Vencord through vencordSource.mjs", () => {
        for (const script of ["buildWeb.mjs", "buildMod.mjs"]) {
            const source = readFileSync(join(INSTALLER_DIR, "scripts", script), "utf8");
            for (const step of ["prepareVencord", "installPlugin", "prunePlugins", "brandSettings"]) {
                expect(source, `${script} ${step}`).toContain(`${step}(`);
            }
            expect(source).toContain('from "./vencordSource.mjs"');
        }
    });
});
